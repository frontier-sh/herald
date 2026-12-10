/**
 * Tests for reading an image's type and pixel size from its header.
 *
 * Run with: npm test  (node --test, native TypeScript — no extra deps).
 *
 * The type check is what stops `POST /api/images` storing bytes that aren't
 * the image their Content-Type claims; the size is what lets pages set
 * width/height so nothing jumps while images load.
 */
import test from 'node:test';
import assert from 'node:assert/strict';
import { imageDimensions, sniffImageType } from '../src/services/image-dimensions.ts';
import {
  makeGif,
  makeJpegHeader,
  makePng,
  makeWebpExtended,
  makeWebpLossless,
  makeWebpLossy,
} from './support/fixtures.ts';

test('recognises PNG, JPEG, WebP and GIF by their bytes', () => {
  assert.equal(sniffImageType(makePng(1, 1)), 'image/png');
  assert.equal(sniffImageType(makeJpegHeader(1, 1)), 'image/jpeg');
  assert.equal(sniffImageType(makeWebpLossless(1, 1)), 'image/webp');
  assert.equal(sniffImageType(makeGif(1, 1)), 'image/gif');
  assert.equal(sniffImageType(new TextEncoder().encode('<svg xmlns="x"/>')), null);
  assert.equal(sniffImageType(new Uint8Array(0)), null);
});

test('reads PNG and GIF sizes', () => {
  assert.deepEqual(imageDimensions(makePng(1440, 900)), { width: 1440, height: 900 });
  assert.deepEqual(imageDimensions(makeGif(300, 200)), { width: 300, height: 200 });
});

test('reads JPEG size from the start-of-frame segment', () => {
  assert.deepEqual(imageDimensions(makeJpegHeader(1920, 1080)), { width: 1920, height: 1080 });
});

test('reads all three WebP variants', () => {
  assert.deepEqual(imageDimensions(makeWebpLossy(800, 600)), { width: 800, height: 600 });
  assert.deepEqual(imageDimensions(makeWebpLossless(1920, 1200)), { width: 1920, height: 1200 });
  assert.deepEqual(imageDimensions(makeWebpExtended(4000, 3000)), { width: 4000, height: 3000 });
});

test('returns null for truncated or unknown data instead of guessing', () => {
  assert.equal(imageDimensions(makePng(10, 10).slice(0, 20)), null);
  assert.equal(imageDimensions(makeJpegHeader(10, 10).slice(0, 12)), null);
  assert.equal(imageDimensions(new Uint8Array([1, 2, 3, 4])), null);
});
