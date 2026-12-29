import { Hono } from 'hono';
import { expect, it } from 'vitest';
import type { HonoEnv } from '../src/env';
import { parseImageUpload } from '../src/routes/_imageUpload';

const app = new Hono<HonoEnv>();
app.post('/', async (c) => {
  const parsed = await parseImageUpload(c);
  return parsed.ok ? c.text(parsed.upload.imageDataUrl) : parsed.response;
});

// Lengths cover each base64 padding case, plus a photo larger than the app usually sends.
it.each([12, 13, 14, 32_769, 600_001])('passes on every byte of a %i-byte photo', async (length) => {
  const photo = Uint8Array.from({ length }, (_, i) => (i * 31 + (i >> 8)) & 0xff);
  photo.set([0xff, 0xd8, 0xff]);
  const body = new FormData();
  body.append('image', new File([photo], 'plant.jpg', { type: 'image/jpeg' }));
  const res = await app.request('/', { method: 'POST', headers: { 'X-Device-Id': 'upload-test' }, body });
  const [prefix, base64] = (await res.text()).split(',');
  expect(prefix).toBe('data:image/jpeg;base64');
  const sent = Uint8Array.from(atob(base64), (char) => char.charCodeAt(0));
  expect(sent.length).toBe(length);
  expect(sent.every((byte, i) => byte === photo[i])).toBe(true);
});
