import type { Plant } from './garden';

const label = (p: Plant, time: number) => {
  const day = p.dateOnly?.[time];
  return day
    ? new Date(day + 'T12:00:00').toLocaleDateString('en-US', { dateStyle: 'medium' })
    : new Date(time).toLocaleString('en-US', { dateStyle: 'medium', timeStyle: 'short' });
};

/** The All waterings list, where an entry logged by mistake can be removed. Returns its redraw. */
export function mountHistory(
  list: HTMLElement,
  options: {
    feedback: HTMLElement;
    /** Takes focus when no entries are left. */
    empty: HTMLElement;
    remove: (time: number) => Promise<{ plant: Plant; removed: boolean }>;
    saved: (plant: Plant) => void;
  },
) {
  let plant: Plant;
  // The time of the entry being asked about. A position could come to mean another entry.
  let asking: number | null = null;
  let busy = false;
  let quietUntil = 0;
  let shown = '';
  const times = () => [...plant.waterings].reverse();
  const buttons = () => list.querySelectorAll<HTMLButtonElement>('[data-act="ask"]');

  function draw(next = plant) {
    plant = next;
    if (asking !== null && !plant.waterings.includes(asking)) asking = null;
    const open = asking === null ? -1 : times().indexOf(asking);
    const html = times()
      .map((time, i) => {
        const date = label(plant, time);
        const name = ' aria-label="Remove watering from ' + date + '"';
        return i === open
          ? '<li><div role="group" aria-labelledby="removeAsk"><p id="removeAsk">Remove the watering from ' +
              date +
              '?</p><button type="button" class="primary" data-act="remove"' +
              name +
              '>Remove</button><button type="button" class="plain" data-act="keep" aria-describedby="removeAsk">Keep</button>' +
              '<p class="error" role="alert"></p></div></li>'
          : '<li><span>' +
              date +
              '</span><button type="button" class="plain" data-act="ask" data-time="' +
              time +
              '"' +
              name +
              '>Remove</button></li>';
      })
      .join('');
    // A refresh runs every minute. Leave an unchanged list alone to keep an open question and focus.
    if (html !== shown) list.innerHTML = shown = html;
  }

  list.onclick = async (event) => {
    const button = (event.target as Element).closest('button');
    // Entries move after a tap. Ignore a double tap, so it can't answer or land on another entry.
    if (!button || busy || Date.now() < quietUntil) return;
    quietUntil = Date.now() + 500;
    const { act, time } = button.dataset;
    if (act === 'ask') {
      asking = Number(time);
      options.feedback.textContent = '';
      draw();
      list.querySelector<HTMLElement>('[data-act="keep"]')!.focus();
      return;
    }
    if (asking === null) return;
    const index = times().indexOf(asking);
    if (act === 'keep') {
      asking = null;
      draw();
      buttons()[index].focus();
      return;
    }
    const date = label(plant, asking);
    const error = list.querySelector('.error')!;
    error.textContent = '';
    busy = true;
    try {
      const { plant: saved, removed } = await options.remove(asking);
      if (!list.isConnected) return;
      asking = null;
      options.saved(saved);
      options.feedback.textContent = removed
        ? 'Removed the watering from ' + date + '.'
        : 'That watering was already removed.';
      const left = buttons();
      (left[Math.min(index, left.length - 1)] ?? options.empty).focus();
      quietUntil = Date.now() + 500;
    } catch {
      error.textContent = 'Couldn’t remove this watering. Check storage and try again.';
    } finally {
      busy = false;
    }
  };
  return draw;
}
