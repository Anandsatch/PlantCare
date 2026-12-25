import { describe, expect, test } from 'bun:test';
import { identifyControl } from '../src/photos';

const idle = { photo: true, analyzed: false, pending: false, preparing: false, online: true };

describe('Identify plant button state', () => {
  test('is hidden until a photo is chosen', () => {
    expect(identifyControl({ ...idle, photo: false }).hidden).toBe(true);
  });

  test('is available for a photo that has no answer yet', () => {
    expect(identifyControl(idle)).toEqual({ hidden: false, disabled: false, label: 'Identify plant' });
  });

  test('is gone for a photo that already has an answer', () => {
    expect(identifyControl({ ...idle, analyzed: true }).hidden).toBe(true);
  });

  test('is busy and disabled while a request runs, so repeated taps send nothing', () => {
    expect(identifyControl({ ...idle, pending: true })).toEqual({
      hidden: false,
      disabled: true,
      label: 'Identifying…',
    });
  });

  test('is disabled while a photo is still being prepared', () => {
    expect(identifyControl({ ...idle, preparing: true }).disabled).toBe(true);
  });

  test('is disabled offline, as the species menu option is', () => {
    expect(identifyControl({ ...idle, online: false }).disabled).toBe(true);
  });
});
