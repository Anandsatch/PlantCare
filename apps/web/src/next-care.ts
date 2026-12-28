import type { WateringEngineWeather } from '../../mobile/src/watering/engine';
import { activeAdjustment, activeSoilCheck, localDay, nextChange, usesWeather, type Plant } from './garden';

/** One short line saying when this plant next needs attention. Empty when there is nothing to add. */
export function nextCare(p: Plant, weather: WateringEngineWeather | null, nowMs = Date.now()) {
  const next = nextChange(p, weather, nowMs);
  // All set only comes next when the phone clock was wrong, so there is nothing to announce.
  if (!next || next.state === 'skip') return '';
  const date = new Date(next.at);
  const today = new Date(nowMs);
  const tomorrow = new Date(today.getFullYear(), today.getMonth(), today.getDate() + 1, 12);
  // The forecast can move this date. One from a soil check or a health check stays put.
  const around = usesWeather(p) && !activeSoilCheck(p, nowMs) && !activeAdjustment(p, nowMs);
  const day = date.toLocaleDateString('en-US', { month: 'short', day: 'numeric' });
  const when =
    localDay(date) === localDay(today)
      ? 'later today'
      : around
        ? 'around ' + day
        : localDay(date) === localDay(tomorrow)
          ? 'tomorrow'
          : day;
  return (next.state === 'water' ? 'Water due ' : 'Check the soil ') + when;
}
