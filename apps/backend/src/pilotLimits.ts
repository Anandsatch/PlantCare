// One persistent counter per service for this single-user app. Neither the
// caller's X-Device-Id nor the serving point of presence selects the quota.
const LIMITS = {
  vision: { minute: 4, day: 40 },
  weather: { minute: 12, day: 240 },
  // A first connection sends every plant and photo, one request each.
  garden: { minute: 600, day: 10_000 },
};
type Counters = { minute: number; day: number; minuteUsed: number; dayUsed: number };

export class PilotLimits {
  constructor(private readonly state: DurableObjectState) {}

  async fetch(request: Request): Promise<Response> {
    const key = new URL(request.url).pathname.slice(1);
    if (key !== 'vision' && key !== 'weather' && key !== 'garden') return new Response(null, { status: 404 });
    const limits = LIMITS[key];
    const retry = await this.state.storage.transaction(async (tx) => {
      const now = Math.floor(Date.now() / 1000);
      const day = Math.floor(now / 86400);
      const minute = Math.floor(now / 60);
      const last = await tx.get<Counters>(key);
      const minuteUsed = last?.minute === minute ? last.minuteUsed : 0;
      const dayUsed = last?.day === day ? last.dayUsed : 0;
      if (dayUsed >= limits.day) return 86400 - (now % 86400);
      if (minuteUsed >= limits.minute) return 60 - (now % 60);
      await tx.put<Counters>(key, { day, minute, minuteUsed: minuteUsed + 1, dayUsed: dayUsed + 1 });
      return 0;
    });
    return retry === 0
      ? new Response(null, { status: 204 })
      : new Response(null, { status: 429, headers: { 'Retry-After': String(retry) } });
  }
}
