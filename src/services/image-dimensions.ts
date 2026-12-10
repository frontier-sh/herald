// Read an image's real type and pixel size from its header bytes.
//
// Kept free of runtime imports so it runs under `node --test`. Used to check
// that uploaded bytes are what their Content-Type claims, and to record
// width/height so pages can reserve space before an image loads.

export type SniffedImageType = 'image/png' | 'image/jpeg' | 'image/webp' | 'image/gif';

export interface ImageDimensions {
  width: number;
  height: number;
}

function ascii(bytes: Uint8Array, start: number, length: number): string {
  if (bytes.length < start + length) return '';
  return String.fromCharCode(...bytes.subarray(start, start + length));
}

/** The image format the bytes actually are, or null when unrecognised. */
export function sniffImageType(bytes: Uint8Array): SniffedImageType | null {
  if (
    bytes.length >= 8 &&
    bytes[0] === 0x89 &&
    ascii(bytes, 1, 3) === 'PNG' &&
    bytes[4] === 0x0d &&
    bytes[5] === 0x0a
  ) {
    return 'image/png';
  }
  if (bytes.length >= 3 && bytes[0] === 0xff && bytes[1] === 0xd8 && bytes[2] === 0xff) {
    return 'image/jpeg';
  }
  if (ascii(bytes, 0, 4) === 'RIFF' && ascii(bytes, 8, 4) === 'WEBP') return 'image/webp';
  if (ascii(bytes, 0, 6) === 'GIF87a' || ascii(bytes, 0, 6) === 'GIF89a') return 'image/gif';
  return null;
}

function pngDimensions(b: Uint8Array): ImageDimensions | null {
  // Signature (8) + IHDR length (4) + "IHDR" (4), then width and height (BE u32).
  if (b.length < 24 || ascii(b, 12, 4) !== 'IHDR') return null;
  const view = new DataView(b.buffer, b.byteOffset, b.byteLength);
  return { width: view.getUint32(16), height: view.getUint32(20) };
}

function gifDimensions(b: Uint8Array): ImageDimensions | null {
  if (b.length < 10) return null;
  return { width: b[6] | (b[7] << 8), height: b[8] | (b[9] << 8) };
}

function webpDimensions(b: Uint8Array): ImageDimensions | null {
  const chunk = ascii(b, 12, 4);
  if (chunk === 'VP8 ') {
    // Lossy: frame tag (3) + start code (3) after the 8-byte chunk header,
    // then 14-bit width and height.
    if (b.length < 30) return null;
    return {
      width: (b[26] | (b[27] << 8)) & 0x3fff,
      height: (b[28] | (b[29] << 8)) & 0x3fff,
    };
  }
  if (chunk === 'VP8L') {
    // Lossless: signature byte 0x2f, then 14-bit (width-1) and (height-1).
    if (b.length < 25 || b[20] !== 0x2f) return null;
    const bits = b[21] | (b[22] << 8) | (b[23] << 16) | (b[24] << 24);
    return { width: (bits & 0x3fff) + 1, height: ((bits >>> 14) & 0x3fff) + 1 };
  }
  if (chunk === 'VP8X') {
    // Extended: 24-bit (canvas width-1) and (canvas height-1).
    if (b.length < 30) return null;
    return {
      width: (b[24] | (b[25] << 8) | (b[26] << 16)) + 1,
      height: (b[27] | (b[28] << 8) | (b[29] << 16)) + 1,
    };
  }
  return null;
}

function jpegDimensions(b: Uint8Array): ImageDimensions | null {
  // Walk the marker segments until a start-of-frame, which holds the size.
  let i = 2;
  while (i + 9 < b.length) {
    if (b[i] !== 0xff) return null;
    const marker = b[i + 1];
    // Fill bytes and standalone markers carry no length.
    if (marker === 0xff) {
      i += 1;
      continue;
    }
    if (marker === 0xd8 || marker === 0x01 || (marker >= 0xd0 && marker <= 0xd7)) {
      i += 2;
      continue;
    }
    const length = (b[i + 2] << 8) | b[i + 3];
    const isFrame =
      marker >= 0xc0 && marker <= 0xcf && marker !== 0xc4 && marker !== 0xc8 && marker !== 0xcc;
    if (isFrame) {
      return { height: (b[i + 5] << 8) | b[i + 6], width: (b[i + 7] << 8) | b[i + 8] };
    }
    if (length < 2) return null;
    i += 2 + length;
  }
  return null;
}

/** Pixel size read from the header, or null when the bytes can't be parsed. */
export function imageDimensions(bytes: Uint8Array): ImageDimensions | null {
  let dims: ImageDimensions | null = null;
  switch (sniffImageType(bytes)) {
    case 'image/png':
      dims = pngDimensions(bytes);
      break;
    case 'image/jpeg':
      dims = jpegDimensions(bytes);
      break;
    case 'image/webp':
      dims = webpDimensions(bytes);
      break;
    case 'image/gif':
      dims = gifDimensions(bytes);
      break;
  }
  if (!dims || dims.width <= 0 || dims.height <= 0) return null;
  return dims;
}
