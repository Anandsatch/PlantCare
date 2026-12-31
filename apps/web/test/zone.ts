import { expect } from 'bun:test';

/** The time zone the tests started in, to go back to. */
export const startZone = process.env.TZ || Intl.DateTimeFormat().resolvedOptions().timeZone;

/**
 * Change the time zone. Never delete `process.env.TZ`: in Bun 1.3.12, later changes to it then do
 * nothing, in every test file that runs afterwards.
 */
export function useZone(zone: string) {
  process.env.TZ = zone;
  for (const month of [0, 6]) {
    const date = new Date(Date.UTC(2026, month, 1, 12));
    expect(date.toLocaleString('en-US')).toBe(date.toLocaleString('en-US', { timeZone: zone }));
  }
}
