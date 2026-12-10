// Image upload, optimization, and storage service using R2 + Cloudflare Images binding

import { imageDimensions, type ImageDimensions } from './image-dimensions';

const ALLOWED_TYPES: Record<string, string> = {
  'image/jpeg': 'jpg',
  'image/png': 'png',
  'image/gif': 'gif',
  'image/webp': 'webp',
  'image/svg+xml': 'svg',
  'image/x-icon': 'ico',
  'image/vnd.microsoft.icon': 'ico',
};

const RASTER_TYPES = new Set(['image/jpeg', 'image/png', 'image/gif', 'image/webp']);

/**
 * Types accepted by `POST /api/images`. Narrower than the admin uploader: API
 * images are entry screenshots, so vector and icon formats are left out.
 */
export const API_IMAGE_TYPES = ['image/png', 'image/jpeg', 'image/webp'] as const;

const MAX_SIZES: Record<string, number> = {
  content: 5 * 1024 * 1024,  // 5 MB
  logo: 2 * 1024 * 1024,     // 2 MB
  favicon: 1 * 1024 * 1024,  // 1 MB
};

/** Upper bound for content (changelog) images, shared by admin and API uploads. */
export const CONTENT_IMAGE_MAX_BYTES = MAX_SIZES.content;

export interface UploadResult {
  key: string;
  url: string;
  /** Pixel size of the stored image, when it could be read. */
  width?: number;
  height?: number;
}

export interface UploadError {
  error: string;
}

type Purpose = 'content' | 'logo' | 'favicon';

function validateImage(
  file: File,
  purpose: Purpose,
): UploadError | null {
  const ext = ALLOWED_TYPES[file.type];
  if (!ext) {
    return { error: `Unsupported image type: ${file.type}. Allowed: JPEG, PNG, GIF, WebP, SVG, ICO.` };
  }

  const maxSize = MAX_SIZES[purpose];
  if (file.size > maxSize) {
    const mb = (maxSize / (1024 * 1024)).toFixed(0);
    return { error: `File too large (${(file.size / (1024 * 1024)).toFixed(1)}MB). Maximum: ${mb}MB.` };
  }

  return null;
}

async function generateContentKey(buffer: ArrayBuffer, contentType: string): Promise<string> {
  const hashBuffer = await crypto.subtle.digest('SHA-256', buffer);
  const hashArray = new Uint8Array(hashBuffer);
  const hex = Array.from(hashArray.slice(0, 8))
    .map((b) => b.toString(16).padStart(2, '0'))
    .join('');
  const ext = RASTER_TYPES.has(contentType) ? 'webp' : ALLOWED_TYPES[contentType];
  return `${hex}.${ext}`;
}

/**
 * Brand images are one-per-app-per-purpose rather than content-addressed, so the
 * key carries the app id: without it two apps' logos would overwrite each other
 * in the shared bucket. The leading `_` is what marks a key as mutable — the
 * image route serves `_`-prefixed keys with a short cache lifetime instead of
 * the immutable one used for hash-based content images.
 */
export function generateBrandKey(
  appId: number,
  contentType: string,
  purpose: 'logo' | 'favicon',
): string {
  const ext = RASTER_TYPES.has(contentType) ? 'webp' : ALLOWED_TYPES[contentType];
  return `_app${appId}_${purpose}.${ext}`;
}

function arrayBufferToStream(buffer: ArrayBuffer): ReadableStream<Uint8Array> {
  return new ReadableStream({
    start(controller) {
      controller.enqueue(new Uint8Array(buffer));
      controller.close();
    },
  });
}

/** R2 custom metadata carrying the stored image's pixel size. */
function dimensionMetadata(body: ArrayBuffer): Record<string, string> | undefined {
  const dims = imageDimensions(new Uint8Array(body));
  return dims ? { width: String(dims.width), height: String(dims.height) } : undefined;
}

/** Read the pixel size stored by optimizeAndStore, if any. */
function dimensionsFromMetadata(meta: Record<string, string> | undefined): ImageDimensions | null {
  const width = Number(meta?.width);
  const height = Number(meta?.height);
  if (!Number.isInteger(width) || !Number.isInteger(height) || width <= 0 || height <= 0) {
    return null;
  }
  return { width, height };
}

async function optimizeAndStore(
  images: ImagesBinding,
  bucket: R2Bucket,
  buffer: ArrayBuffer,
  contentType: string,
  key: string,
  maxWidth: number = 1920,
): Promise<ImageDimensions | null> {
  let body = buffer;
  let storedType = contentType;
  if (RASTER_TYPES.has(contentType)) {
    try {
      const stream = arrayBufferToStream(buffer);
      const result = await images
        .input(stream)
        .transform({ width: maxWidth, fit: 'scale-down' })
        .output({ format: 'image/webp' });
      body = await result.response().arrayBuffer();
      storedType = 'image/webp';
    } catch {
      // Cloudflare Images binding unavailable (e.g. local dev) — store unoptimized
    }
  }
  // The size is read from what is actually stored (after any downscale), so
  // it matches the bytes the image route serves.
  const customMetadata = dimensionMetadata(body);
  await bucket.put(key, body, {
    httpMetadata: { contentType: storedType },
    customMetadata,
  });
  return dimensionsFromMetadata(customMetadata);
}

export async function uploadContentImage(
  images: ImagesBinding,
  bucket: R2Bucket,
  file: File,
): Promise<UploadResult | UploadError> {
  const validation = validateImage(file, 'content');
  if (validation) return validation;

  const buffer = await file.arrayBuffer();
  const key = await generateContentKey(buffer, file.type);

  // Content keys are derived from the SHA-256 of the uploaded bytes, so the
  // same bytes always land on the same key — and the same URL.
  const existing = await bucket.head(key);
  if (existing) {
    const dims = dimensionsFromMetadata(existing.customMetadata);
    return { key, url: `/images/${key}`, ...(dims ?? {}) };
  }

  const dims = await optimizeAndStore(images, bucket, buffer, file.type, key);
  return { key, url: `/images/${key}`, ...(dims ?? {}) };
}

/**
 * Content images are content-addressed (`<16 hex>.<ext>`); brand images start
 * with `_` and are mutable. Only the former can be attached to entries.
 */
export function isContentImageKey(key: string): boolean {
  return /^[0-9a-f]{16}\.[a-z]{2,4}$/.test(key);
}

/**
 * Whether a stored image exists, and its pixel size when recorded. Images
 * stored before sizes were recorded report null dimensions.
 */
export async function getImageInfo(
  bucket: R2Bucket,
  key: string,
): Promise<{ width: number | null; height: number | null } | null> {
  const object = await bucket.head(key);
  if (!object) return null;
  const dims = dimensionsFromMetadata(object.customMetadata);
  return { width: dims?.width ?? null, height: dims?.height ?? null };
}

export async function uploadBrandImage(
  images: ImagesBinding,
  bucket: R2Bucket,
  appId: number,
  file: File,
  purpose: 'logo' | 'favicon',
  existingKey?: string | null,
): Promise<UploadResult | UploadError> {
  const validation = validateImage(file, purpose);
  if (validation) return validation;

  const buffer = await file.arrayBuffer();
  const key = generateBrandKey(appId, file.type, purpose);

  // Delete the old brand image whenever the key differs — which also cleans up
  // the pre-multi-app `_logo.png`-style keys still referenced by the first app.
  if (existingKey && existingKey !== key) {
    await bucket.delete(existingKey);
  }

  const maxWidth = purpose === 'logo' ? 400 : 64;

  if (purpose === 'favicon' && !RASTER_TYPES.has(file.type)) {
    // Favicons that are ICO/SVG — store as-is
    await bucket.put(key, buffer, {
      httpMetadata: { contentType: file.type },
    });
  } else {
    await optimizeAndStore(images, bucket, buffer, file.type, key, maxWidth);
  }

  return { key, url: `/images/${key}` };
}

export async function deleteImage(
  bucket: R2Bucket,
  key: string,
): Promise<void> {
  await bucket.delete(key);
}
