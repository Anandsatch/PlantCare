import { mountBackup } from './backup';
import { clearDraft, dateAnswer, readAnswer, readDraft, saveDraft, type Draft, type Slot } from './draft';
import {
  activeAdjustment,
  activeSoilCheck,
  baseDays,
  byUrgency,
  canonical,
  careDetails,
  catalog,
  checkSoil,
  daysLate,
  deleteCheck,
  dueAt,
  EARLIEST_DAY,
  editPlant,
  lastWatering,
  localDay,
  nextCareAt,
  onOtherTab,
  pastTime,
  PlantGone,
  readGarden,
  removeSavedWatering,
  restoreSoilCheck,
  samePhoto,
  saveCheck,
  savePlant,
  saveSoilAnswer,
  saveWaterProblem,
  soilDisagrees,
  status,
  switchBack,
  undo,
  usesWeather,
  water,
  waterAll,
  wateringDay,
  week,
  withLastWatering,
  writeCount,
  yesterday,
  type Adjustment,
  type Change,
  type Edit,
  type HealthCheck,
  type Plant,
  type SoilFeel,
  type WaterProblem,
} from './garden';
import { mountHistory } from './history';
import { nextCare } from './next-care';
import { mountPhotos } from './photos';
import { removePlant, share, shareChanges, sharing } from './sync';
import { gardenLabel, getWeather, mountWeather, refreshWeather, weatherNote } from './weather';

const el = <T extends HTMLElement = HTMLElement>(id: string) => document.getElementById(id) as T;
const app = el('app');
const settings = el<HTMLDialogElement>('settings');
const weatherButton = el('weather');
const drop = 'M12 2C10 6 5 10 5 15a7 7 0 0 0 14 0C19 10 14 6 12 2Z';
const signs = {
  water: [drop, 'Water today'],
  skip: ['M4 20L15 9M6 17C2 7 9 5 21 3 20 13 16 22 6 17Z', 'All set'],
  check_soil: [
    'M3 17h18M4 20h16M8 13V7a2 2 0 0 1 4 0v3-6a2 2 0 0 1 4 0v7l2-2c2-1 4 1 2 3l-2 2H8Z',
    'Check soil',
  ],
};
const camera =
  '<svg viewBox="0 0 24 24" aria-hidden="true"><path d="M2 8Q2 6 4 6H7L9 3H15L17 6H20Q22 6 22 8V18Q22 20 20 20H4Q2 20 2 18Z"/><circle cx="12" cy="13" r="4"/></svg>';
const dropIcon = '<svg aria-hidden="true" viewBox="0 0 24 24"><path d="' + drop + '"/></svg>';
/** Names the year once the date is far enough away to be mistaken for a recent one. */
const dateLabel = (date: Date) =>
  date.toLocaleDateString('en-US', {
    month: 'short',
    day: 'numeric',
    ...(Math.abs(Date.now() - +date) > 180 * 86_400_000 && { year: 'numeric' }),
  });
/** What a plant is called when its name is left empty. */
const unnamed = (species: string, label: string) => (species === 'species_unknown' ? 'My plant' : label);
const failure = (error: unknown, message: string) =>
  error instanceof PlantGone ? 'This plant is no longer in your garden.' : message;
/** Clears a message after ten minutes, so it isn't read as news the next day. Call it on every redraw. */
function expiring(host: HTMLElement) {
  let text = '';
  let since = 0;
  return () => {
    if (host.textContent !== text) {
      text = host.textContent ?? '';
      since = Date.now();
    } else if (text && Date.now() - since > 600_000) host.replaceChildren();
  };
}
const back = (path = '/', label = 'My garden') =>
  '<a class="back" href="#' + path + '">← ' + label + '</a>';
const checkLink = '<a class="check" href="#/check">' + camera + ' Quick plant check <span>›</span></a>';
const backupLink = '<a class="plain backup" href="#/backup">Back up or restore</a>';
const escaped = (value: string) =>
  value
    .replaceAll('&', '&amp;')
    .replaceAll('<', '&lt;')
    .replaceAll('>', '&gt;')
    .replaceAll('"', '&quot;');
let plants: Plant[] = [];
let cleanup = () => {};
let cleanupWeather = () => {};
let downloads: string[] = [];
let renderCare = () => {};
/** Shows plants changed in another tab. Each page that lists or details plants sets its own. */
let showSaved: (saved: Plant[]) => void = () => {};
/** Where the garden was scrolled to when a plant was opened. */
let gardenScroll = 0;
/** Keeps what was entered on this page while the person signs in again. */
let keepPage: ((stillHere: () => boolean) => Promise<boolean>) | undefined;
let atHome = false;
let loadId = 0;
let offlineError = false;
let started = false;
/** Shown once, the next time the garden opens. */
let message = '';
/** The kept draft this page belongs to. Leaving the page drops the draft. */
let held: Pick<Draft, 'id' | 'page'> | null = null;
const FINISHED: Record<Slot, string> = {
  current: 'plantcare.finished-draft',
  unfinished: 'plantcare.finished-plant',
};
/** Remembers the draft as finished first. If removing it fails, the next launch skips it and tries again. */
function markFinished(id: string, slot: Slot) {
  try {
    localStorage.setItem(FINISHED[slot], id);
  } catch {
    // Removing it is enough.
  }
}
async function discard(id: string, slot: Slot = 'current') {
  markFinished(id, slot);
  await clearDraft(id, slot).catch(() => {});
}
function isFinished(id: string, slot: Slot = 'current') {
  try {
    return localStorage.getItem(FINISHED[slot]) === id;
  } catch {
    return false;
  }
}
/** A plant that was being added when the person left. Offered the next time they open Add a plant. */
let unfinished: Draft | undefined;
let storing: Promise<unknown> = Promise.resolve();
/** The latest copy is only in memory: still being stored, or it couldn't be. */
let unstored: false | 'storing' | 'failed' = false;
function keepUnfinished(draft: Draft) {
  unfinished = draft;
  unstored = 'storing';
  // One at a time and only the latest, so an older copy never lands last.
  storing = storing.then(async () => {
    if (unfinished !== draft) return;
    const stored = await saveDraft(draft, 'unfinished').then(() => true, () => false);
    if (unfinished !== draft) return;
    unstored = stored ? false : 'failed';
    // Add a plant may have opened again meanwhile.
    const line = document.getElementById('kept');
    if (line && (!stored || line.textContent === notStored)) line.textContent = stored ? keptText : notStored;
  });
}
const keptText = 'We kept what you entered last time.';
const notStored =
  'We kept what you entered, but couldn’t store it on this device. Save the plant before you close PlantCare.';
/** The photo of a form that was left, while it is still being read. */
let photoReading: Promise<void> | undefined;
/** Another tab may have a newer copy, or have finished it. */
async function latestUnfinished() {
  await photoReading;
  if (!unstored) unfinished = await readDraft('unfinished', 1000).catch(() => unfinished);
  if (unfinished && isFinished(unfinished.id, 'unfinished')) dropUnfinished(unfinished.id);
}
/** `finished` is false when the form was only emptied. The same entry can still go on. */
function dropUnfinished(id: string, finished = true) {
  // Now, not after a write that is still waiting. The page may open again before that.
  if (finished) markFinished(id, 'unfinished');
  if (unfinished?.id === id) {
    unfinished = undefined;
    unstored = 'storing';
  }
  storing = storing.then(async () => {
    await clearDraft(id, 'unfinished').catch(() => {});
    if (!unfinished) unstored = false;
  });
}
const newer = (a: Draft, b: Draft) => (a.at ?? 0) > (b.at ?? 0);
/** False if the person left while it was being saved. Nothing is kept then. */
async function keepDraft(entry: Omit<Draft, 'id'>, stillHere: () => boolean) {
  const draft = { ...entry, id: crypto.randomUUID() };
  await saveDraft(draft);
  if (stillHere()) {
    held = draft;
    return true;
  }
  await discard(draft.id);
  return false;
}
async function dropDraft() {
  const id = held?.id;
  held = null;
  if (id) await discard(id);
}
const jpeg = (photo: ArrayBuffer | null | undefined) => (photo ? new Blob([photo], { type: 'image/jpeg' }) : null);

function notice() {
  el('notice').textContent = !navigator.onLine
    ? 'Offline. You can still add plants and log watering. Photo checks and forecasts need a connection.'
    : offlineError
      ? 'Offline launch unavailable. Reopen while online to try again.'
      : '';
}
function displayWeather() {
  weatherButton.querySelector('span')!.textContent = gardenLabel() || 'Garden weather';
  renderCare();
}
let reading = false;
let again = false;
/** One read at a time, and another if something changed meanwhile, so the newest garden is shown last. */
async function reread() {
  again = true;
  if (reading) return;
  reading = true;
  while (again) {
    again = false;
    const page = showSaved;
    const known = writeCount();
    const saved = await readGarden().catch(() => null);
    if (page !== showSaved || known !== writeCount()) again = true;
    else if (saved) page(saved);
  }
  reading = false;
}
const releasePhoto = (host: Element) => {
  const src = host.querySelector('img')?.src;
  if (src?.startsWith('blob:')) URL.revokeObjectURL(src);
};
/** One quiet line in the garden that says whether everything is shared. */
function drawSharing() {
  const host = document.getElementById('shared');
  if (!host) return;
  const { state, waiting, failed } = sharing();
  const waits = waiting ? ' ' + (waiting === 1 ? '1 plant has' : waiting + ' plants have') + ' changes waiting.' : '';
  const names = failed.slice(0, 3).join(', ') + (failed.length > 3 ? ' and ' + (failed.length - 3) + ' more' : '');
  const text = {
    starting: plants.length ? '' : 'Looking for your shared garden…',
    sending: navigator.onLine ? 'Saving to your shared garden…' : 'Changes are saved here and wait for a connection.',
    saved: 'Saved to your shared garden',
    // The notice at the top already says the phone is offline.
    offline: navigator.onLine ? 'Couldn’t reach your shared garden.' + waits : waits.trim(),
    signin: 'Sign in to update your shared garden.' + waits,
    limited: 'Sharing continues in a few minutes.' + waits,
    update: 'Close PlantCare and reopen it online to keep sharing your garden.' + waits,
    failed: names ? 'Couldn’t share ' + names + '. Still saved on this device.' : 'Couldn’t update your shared garden.' + waits,
  }[state];
  const html = escaped(text) + (state === 'signin' ? ' <a class="plain" href="/signin">Sign in</a>' : '');
  if (host.dataset.html !== html) host.innerHTML = host.dataset.html = html;
}
function shared() {
  drawSharing();
  void reread();
}
async function refresh() {
  notice();
  void reread();
  void share(shared);
  const task = refreshWeather();
  displayWeather();
  await task;
  displayWeather();
}
function openWeather() {
  cleanupWeather();
  cleanupWeather = mountWeather(el('weatherBody'), displayWeather, () => settings.close(), keepPage);
  settings.showModal();
}
weatherButton.onclick = openWeather;
el('close').onclick = () => settings.close();
settings.onclose = () => {
  cleanupWeather();
  displayWeather();
};
function photo(plant: Plant) {
  if (!plant.photo) return '<img class="specimen" alt="" src="/garden.svg">';
  const url = URL.createObjectURL(new Blob([plant.photo], { type: 'image/jpeg' }));
  downloads.push(url);
  return '<img alt="" src="' + url + '">';
}
/** The photo on the plant page is cropped. It opens in full. */
const portrait = (plant: Plant) =>
  plant.photo
    ? '<button type="button" id="openPhoto" aria-haspopup="dialog" aria-label="View full photo of ' +
      escaped(plant.name) +
      '">' +
      photo(plant) +
      '</button>'
    : photo(plant);
const lateLabel = (days: number) => days + (days === 1 ? ' day late' : ' days late');
/** `buttons` lists the states whose label can be tapped. */
function care(plant: Plant, buttons: (keyof typeof signs)[] = []) {
  const state = status(plant, getWeather());
  const late = daysLate(plant, getWeather());
  const [path, sign] = signs[state];
  const label = late ? 'Water · ' + lateLabel(late) : sign;
  const button = buttons.includes(state);
  return (
    (button ? '<button type="button"' : '<span') +
    ' class="chip ' +
    state +
    (late ? ' late' : '') +
    '"><svg aria-hidden="true" viewBox="0 0 24 24"><path d="' +
    path +
    '"/></svg>' +
    label +
    (button ? '<svg class="more" aria-hidden="true" viewBox="0 0 24 24"><path d="M9 5l7 7-7 7"/></svg></button>' : '</span>')
  );
}
const dayName = (time: number) => {
  const date = new Date(time);
  return localDay(date) === localDay(new Date()) ? 'later today' : 'on ' + dateLabel(date);
};
const recheckDay = (p: Plant) => dayName(activeSoilCheck(p)?.until ?? Date.now());
function soilAdvice({ feel, at, until }: NonNullable<ReturnType<typeof activeSoilCheck>>) {
  const found = 'You found ' + feel + ' soil on ' + dateLabel(new Date(at)) + '. ';
  if (until === null) return found + 'Water it, then mark it watered.';
  const drain = feel === 'wet' ? ' If it’s still wet then, make sure the pot drains.' : '';
  if (Date.now() >= until)
    return found + 'Check it again.' + drain.replace(' then', '');
  return found + 'Don’t water yet. Check again ' + dayName(until) + '.' + drain;
}
function adjustmentAdvice(p: Plant, { cause, at, until }: Adjustment) {
  const found = 'Signs of ' + cause + ' on ' + dateLabel(new Date(at)) + '. ';
  if (Date.now() >= until) return found + 'Check the soil before you water.';
  const wait = cause === 'overwatering' ? 'Don’t water yet. ' : '';
  return found + wait + 'Check the soil ' + dayName(until) + '.' + (p.interval ? ' Your own schedule is on hold until you check the soil or water.' : '');
}
const soilQuestion =
  '<h2 tabindex="-1">How does the soil feel?</h2>' +
  '<p>Push a finger in up to the first knuckle, about an inch.</p>' +
  [
    ['dry', 'Dry', 'Crumbly, nothing sticks to your finger'],
    ['damp', 'Damp', 'Cool, and a little sticks'],
    ['wet', 'Wet', 'Muddy, or water comes up'],
  ]
    .map(
      ([feel, title, hint]) =>
        '<button type="button" class="answer" data-feel="' +
        feel +
        '"><strong>' +
        title +
        '</strong><small>' +
        hint +
        '</small></button>',
    )
    .join('') +
  '<details><summary>I’m not sure</summary><p>Push a dry wooden stick to the bottom of the pot and wait a minute. If it comes out clean, the soil is dry. If soil sticks to it, wait and check again later.</p></details>' +
  '<p class="error" role="alert"></p>';
const soilDry =
  '<h2 tabindex="-1">Time to water</h2><p>Water until it drains, then tap below.</p>' +
  '<button type="button" class="primary" data-act="watered">I watered it</button>' +
  '<button type="button" class="answer" data-act="later">I’ll do it later</button>' +
  '<p class="error" role="alert"></p>';
function last(plant: Plant) {
  const time = lastWatering(plant);
  if (time == null) return 'No watering recorded';
  const day = wateringDay(time, plant.dateOnly);
  return (
    'Last watered ' + (day === localDay(new Date()) ? 'today' : dateLabel(new Date(day + 'T12:00:00')))
  );
}
function dueCard(plant: Plant) {
  const late = daysLate(plant, getWeather());
  return (
    '<div class="due-card">' +
    dropIcon +
    '<div><h2>' +
    (late ? 'Needs water, ' + lateLabel(late) : 'Water today') +
    '</h2><p>' +
    dueText(plant) +
    '</p></div><button type="button" class="primary" data-act="watered">I watered it</button></div>'
  );
}
function dueText(plant: Plant) {
  const due = dueAt(plant, getWeather());
  return (
    (daysLate(plant, getWeather()) && due !== null ? 'Due ' + dateLabel(new Date(due)) + '. ' : '') +
    last(plant) +
    '.'
  );
}
function home() {
  document.title = 'My garden · PlantCare';
  const news = message;
  message = '';
  const heading =
    '<div class="bar"><h1>My garden</h1>' +
    (plants.length ? '<a class="primary" href="#/add">＋ Add plant</a>' : '') +
    '</div><small id="shared"></small>';
  if (!plants.length) {
    app.innerHTML =
      heading +
      (news ? '<p role="status">' + escaped(news) + '</p>' : '') +
      '<div class="welcome"><img src="/garden.svg" alt=""><div><h2>Start with one plant</h2>' +
      '<p>Give it a name, record a watering and see when to check the soil.</p>' +
      '<a class="primary" href="#/add">＋ Add a plant</a></div></div>' +
      checkLink +
      backupLink;
    drawSharing();
    showSaved = (saved) => {
      if (!saved.length) return;
      plants = saved;
      home();
    };
    return;
  }
  app.innerHTML =
    heading +
    '<section id="watering"><div id="due" role="status"></div><div class="plants"></div></section>' +
    '<section id="checking"><h2>Check the soil</h2><div class="plants"></div></section>' +
    '<section id="settled"><h2>All set</h2><div class="plants"></div></section>' +
    checkLink +
    backupLink +
    '<div id="undo" role="status"></div><dialog id="sheet" aria-labelledby="sheetTitle"></dialog>';
  drawSharing();
  const sections = { water: el('watering'), check_soil: el('checking'), skip: el('settled') };
  const toast = el('undo');
  const sheet = el<HTMLDialogElement>('sheet');
  const drawn = new Map<string, Plant>();
  function drawRow(p: Plant) {
    const row = document.createElement('div');
    row.className = 'row';
    row.dataset.id = p.id;
    drawn.set(p.id, p);
    row.innerHTML =
      photo(p) +
      '<div><h3><a href="#/plant/' +
      p.id +
      '">' +
      escaped(p.name) +
      '</a></h3>' +
      (p.name === p.label ? '' : '<span class="species">' + escaped(p.label) + '</span>') +
      '<small></small><small class="next"></small></div><div class="state"></div>';
    return row;
  }
  const rows = new Map(plants.map((p) => [p.id, drawRow(p)]));
  let order = '';
  let busy = false;
  let quietUntil = 0;
  let undoable: Change[] = [];
  let chosen = '';
  const expire = expiring(toast);
  const due = () => byUrgency(plants, getWeather()).filter((p) => daysLate(p, getWeather()) !== null);

  function say(message: string, changes: Change[] = []) {
    undoable = changes;
    toast.innerHTML = '<span></span>' + (changes.length ? '<button type="button" class="plain">Undo</button>' : '');
    toast.firstElementChild!.textContent = message;
  }
  if (news) say(news);
  /** Choices slide up from the bottom, within reach of a thumb. */
  function show(p: Plant, step: 'water' | 'soil' | 'dry') {
    chosen = p.id;
    const late = daysLate(p, getWeather());
    const watered = '<button type="button" class="primary" data-act="water">I watered it</button>';
    const error = '<p class="error" role="alert"></p>';
    sheet.innerHTML =
      '<div class="bar"><h2 id="sheetTitle" tabindex="-1">' +
      escaped(p.name) +
      '</h2><button type="button" class="plain" data-act="close">Close</button></div><div class="soil">' +
      (step === 'soil'
        ? soilQuestion + '<button type="button" class="plain" data-act="water">I already watered it</button>'
        : step === 'dry'
          ? '<h3>Time to water</h3><p>Water until it drains, then tap below.</p>' + watered + error
          : '<p>' +
            (late ? '<strong>' + lateLabel(late) + '.</strong> ' : '') +
            escaped(dueText(p)) +
            '</p>' +
            watered +
            (activeSoilCheck(p)
              ? ''
              : '<button type="button" class="answer" data-act="soil">Check the soil first</button>') +
            error) +
      '</div>';
    if (!sheet.open) sheet.showModal();
    sheet.querySelector('h2')!.focus({ preventScroll: true });
  }
  async function change(task: () => Promise<Change[]>, done: (changes: Change[]) => void) {
    if (busy || Date.now() < quietUntil) return;
    busy = true;
    try {
      const changes = await task();
      if (!sheet.isConnected) return;
      const saved = new Map(changes.map(({ after }) => [after.id, after]));
      plants = plants.map((p) => saved.get(p.id) ?? p);
      quietUntil = Date.now() + 500;
      done(changes);
      renderCare();
    } catch (error) {
      if (!sheet.isConnected) return;
      const message = failure(error, 'Couldn’t save this change. Check storage and try again.');
      if (sheet.open) sheet.querySelector('.error')!.textContent = message;
      else say(message);
    } finally {
      busy = false;
      // Another tab's change may have been skipped meanwhile.
      void reread();
    }
  }
  const markWatered = (ids: string[]) =>
    change(
      () => waterAll(ids),
      (changes) => {
        sheet.close();
        const name = changes[0].after.name;
        const added = changes.filter(({ before, after }) => after.waterings.length > before.waterings.length);
        if (!added.length) say(name + ' was already logged just now.');
        else say((changes.length > 1 ? changes.length + ' plants' : name) + ' marked watered.', changes);
      },
    );
  toast.onclick = (event) => {
    const changes = undoable;
    if (changes.length && (event.target as Element).closest('button'))
      void change(
        () => undo(changes),
        (undone) =>
          say(undone.length > 1 ? 'Undone for ' + undone.length + ' plants.' : undone[0].after.name + ' is back as it was.'),
      );
  };
  sheet.onclick = (event) => {
    const target = (event.target as Element).closest('button');
    const { act, feel } = target?.dataset ?? {};
    const p = plants.find((item) => item.id === chosen);
    if (act === 'close') return sheet.close();
    // A tap outside the sheet lands on the dialog itself. So can a double tap, when the next step is shorter.
    if (event.target === sheet && Date.now() >= quietUntil) return sheet.close();
    if (!p || busy || Date.now() < quietUntil) return;
    if (act === 'water') void markWatered([p.id]);
    else if (act === 'soil') {
      show(p, 'soil');
      // The answers replace the buttons that were tapped.
      quietUntil = Date.now() + 500;
    } else if (feel)
      void change(
        () => checkSoil(p.id, feel as SoilFeel),
        (changes) => {
          const saved = changes[0].after;
          if (feel === 'dry') show(saved, 'dry');
          else sheet.close();
          say(p.name + ': ' + feel + ' soil.' + (feel === 'dry' ? '' : ' Check again ' + recheckDay(saved) + '.'), changes);
        },
      );
  };
  app.onclick = (event) => {
    const target = event.target as Element;
    // Rows move after a change. Ignore a double tap, so it can't land on another plant.
    if (busy || Date.now() < quietUntil) {
      if (target.closest('.row')) event.preventDefault();
      return;
    }
    if (target.closest('[data-all]')) return void markWatered(due().map((p) => p.id));
    const id = target.closest('.chip') && target.closest<HTMLElement>('.row')?.dataset.id;
    const p = plants.find((item) => item.id === id);
    if (p) show(p, status(p, getWeather()) === 'water' ? 'water' : 'soil');
  };
  cleanup = () => {
    app.onclick = null;
  };
  showSaved = (saved) => {
    if (busy) return;
    plants = saved;
    if (!saved.length) {
      rows.forEach(releasePhoto);
      cleanup();
      showSaved = renderCare = () => {};
      return home();
    }
    const ids = new Set(saved.map(({ id }) => id));
    for (const [id, row] of rows)
      if (!ids.has(id)) {
        releasePhoto(row);
        row.remove();
        rows.delete(id);
      }
    for (const p of saved) {
      const row = rows.get(p.id);
      const old = drawn.get(p.id);
      if (row && old && old.name === p.name && samePhoto(old.photo, p.photo)) continue;
      if (row) releasePhoto(row);
      row?.remove();
      rows.set(p.id, drawRow(p));
      order = '';
    }
    if (sheet.open && !ids.has(chosen)) {
      sheet.close();
      say('This plant is no longer in your garden.');
    }
    renderCare();
  };
  renderCare = () => {
    expire();
    const weather = getWeather();
    const sorted = byUrgency(plants, weather).map((p) => ({ p, state: status(p, weather), row: rows.get(p.id)! }));
    for (const { p, state, row } of sorted) {
      const label = row.querySelector<HTMLElement>('.state')!;
      // The All set heading says enough for its plants.
      const chip = state === 'skip' ? '' : care(p, ['water', 'check_soil']);
      // A refresh runs every minute. Leave unchanged parts alone to keep focus in place.
      if (label.dataset.html !== chip) {
        label.innerHTML = label.dataset.html = chip;
        const button = label.querySelector('button');
        button?.setAttribute('aria-haspopup', 'dialog');
        button?.setAttribute('aria-label', button.textContent + ', ' + p.name);
      }
      row.querySelector('small')!.textContent = last(p);
      row.querySelector('.next')!.textContent = nextCare(p, weather);
    }
    const next = sorted.map(({ p, state }) => state + p.id).join();
    if (next !== order) {
      order = next;
      const focused = document.activeElement;
      for (const [state, section] of Object.entries(sections)) {
        const members = sorted.filter((item) => item.state === state);
        section.hidden = !members.length;
        section.querySelector('.plants')!.append(...members.map(({ row }) => row));
      }
      if (focused instanceof HTMLElement && focused.closest('.row')) focused.focus({ preventScroll: true });
    }
    const thirsty = due();
    const line = (p: Plant) => {
      const late = daysLate(p, weather);
      return p.name + (late ? ' is ' + lateLabel(late) : ' is due today') + '.';
    };
    const banner = !thirsty.length
      ? ''
      : dropIcon +
        '<div><h2>' +
        (thirsty.length === 1 ? '1 plant needs water' : thirsty.length + ' plants need water') +
        '</h2><p>' +
        escaped(thirsty.length < 3 ? thirsty.map(line).join(' ') : daysLate(thirsty[0], weather) ? line(thirsty[0]) : 'All due today.') +
        '</p></div>' +
        (thirsty.length > 1
          ? '<button type="button" class="primary" data-all>I watered all ' + thirsty.length + '</button>'
          : '');
    if (el('due').dataset.html !== banner) el('due').innerHTML = el('due').dataset.html = banner;
  };
  renderCare();
}
// Only a Home Screen app is exempt from Safari's storage clean-up.
const installed = () =>
  matchMedia('(display-mode: standalone)').matches ||
  (navigator as Navigator & { standalone?: boolean }).standalone === true;
const lastWateredQuestion =
  '<fieldset><legend>When did you last water it?</legend>' +
  [
    ['today', 'Today'],
    ['yesterday', 'Yesterday'],
    ['other', 'Another day'],
    ['unknown', 'Not sure'],
  ]
    .map(([value, text]) => '<label><input type="radio" name="watered" value="' + value + '"> ' + text + '</label>')
    .join('') +
  '</fieldset><label id="otherDay" hidden>Watering date<input type="date" id="lastDay" min="' +
  EARLIEST_DAY +
  '" required disabled></label>';
/** Show the date field for Another day. Returns a reader for the current answer. */
function mountLastWatered(form: HTMLFormElement, saved?: { answer: string; day: string }) {
  const day = el<HTMLInputElement>('lastDay');
  // Kept current, so a page left open past midnight accepts the new yesterday.
  const limit = () => (day.max = yesterday());
  form.addEventListener('input', (event) => {
    const { name, id } = event.target as HTMLInputElement;
    if (name !== 'watered' && id !== 'lastDay') return;
    const other = new FormData(form).get('watered') === 'other';
    el('otherDay').hidden = day.disabled = !other;
    el('saveError').textContent = '';
    limit();
  });
  const choice = form.querySelector<HTMLInputElement>('input[name=watered][value="' + (saved?.answer || 'none') + '"]');
  if (saved && choice) {
    choice.checked = true;
    day.value = saved.day;
    choice.dispatchEvent(new Event('input', { bubbles: true }));
  }
  day.onfocus = limit;
  // A click comes before the browser checks the fields.
  el('save').addEventListener('click', limit);
  return () => ({ answer: String(new FormData(form).get('watered') ?? ''), day: day.value });
}
/** `returned` is set after signing in again. Otherwise the draft is one they left unfinished. */
function add(draft?: Draft, returned = false) {
  document.title = 'Add a plant · PlantCare';
  app.innerHTML =
    back() +
    '<h1>Add a plant</h1>' +
    (draft
      ? '<p id="kept" role="status">' +
        (returned
          ? 'Welcome back. We kept what you entered.'
          : unstored === 'failed'
            ? notStored
            : keptText) +
        '</p><button type="button" class="plain" id="startOver">Start over</button>'
      : '') +
    (installed()
      ? ''
      : '<p id="install">Add PlantCare to your Home Screen to open it like an app. Your plants show there too.</p>') +
    '<div id="photos"></div>' +
    '<form id="create" class="plant-form"><label>Plant name (optional)<input id="name" maxlength="64" autocomplete="off"></label>' +
    '<label>Species<select id="species" required><option value="">Choose a species</option><option value="@photo">Identify from photo</option></select></label><div id="match"></div>' +
    '<fieldset><legend>Where does it grow?</legend><label><input type="radio" name="place" value="inside" checked> Indoors</label>' +
    '<label><input type="radio" name="place" id="outside" value="outside"> Outdoors</label></fieldset>' +
    '<small id="hint" role="status"></small><button id="area" type="button" class="plain" hidden>Set garden location</button>' +
    lastWateredQuestion +
    '<p id="saveError" role="alert"></p><button class="primary" id="save">Save plant</button>' +
    '<small>Saved on this device and in your shared garden.</small></form>';
  const species = el<HTMLSelectElement>('species');
  const name = el<HTMLInputElement>('name');
  const outside = el<HTMLInputElement>('outside');
  const form = el<HTMLFormElement>('create');
  const save = el<HTMLButtonElement>('save');
  let selectedPhoto = jpeg(draft?.photo);
  // Ready before leaving, when there is no time to wait for them.
  let photoBytes = draft?.photo ?? null;
  // Also the plant's id, so saving it in two tabs still makes one plant.
  const unfinishedId = draft?.plant?.id ?? crypto.randomUUID();
  let over = false;
  /** Something changed since it was last kept. */
  let touched = false;
  let changedAt = draft?.at ?? 0;
  let lastKept: Draft | undefined;
  // The day they meant when they answered. Today is another day after midnight.
  let watered = draft?.plant?.watered ?? { answer: '', day: '' };
  let timer: ReturnType<typeof setTimeout>;
  let selection = '';
  let autoFilled = false;
  let saving = false;
  let preparing = false;
  for (const item of catalog) species.add(new Option(item.label, item.slug));
  const kept = draft?.plant;
  if (kept) {
    name.value = kept.name;
    outside.checked = kept.outdoors;
    // A match from a photo may not be in the menu yet.
    if (kept.species && !Array.from(species.options).some((o) => o.value === kept.species))
      species.add(new Option(kept.label, kept.species));
    species.value = selection = kept.species;
    autoFilled = kept.fromPhoto;
  }
  const record = (): Plant => ({
    id: '',
    name: name.value.trim() || unnamed(species.value, species.selectedOptions[0].text),
    species: species.value,
    label: species.selectedOptions[0].text,
    indoor: !outside.checked,
    interval: null,
    photo: null,
    waterings: [],
  });
  renderCare = () => {
    const draft = record();
    const days = baseDays(draft);
    // Shows the name the plant gets if this stays empty.
    name.placeholder = draft.species ? unnamed(draft.species, draft.label) : 'e.g. Fernanda';
    el('area').hidden = !usesWeather(draft);
    el('area').textContent = gardenLabel() ? 'Change garden location' : 'Set garden location';
    el('hint').textContent =
      !draft.species
        ? 'PlantCare suggests when to water based on the species.'
        : !days
          ? 'No schedule for this species yet. Check the soil before watering.'
          : 'Usually every ' + days + ' days. ' +
            (usesWeather(draft) ? weatherNote() : 'Check the soil before watering.');
  };
  el('area').onclick = openWeather;
  const lastWatered = mountLastWatered(form, kept && readAnswer(kept.watered));
  form.oninput = (event) => {
    if (event.target !== species) renderCare();
  };
  renderCare();
  const entered = () => {
    const { species: slug, label, indoor } = record();
    return {
      id: unfinishedId,
      name: name.value,
      species: slug,
      label,
      fromPhoto: autoFilled,
      outdoors: !indoor,
      watered,
    };
  };
  keepPage = async (stillHere) =>
    keepDraft(
      { page: '/add', photo: selectedPhoto && (await selectedPhoto.arrayBuffer()), at: changedAt, plant: entered() },
      stillHere,
    );
  const keepNow = () => {
    clearTimeout(timer);
    // Without a change here, another tab may hold something newer.
    if (over || !touched) return;
    touched = false;
    const plant = entered();
    if (plant.name.trim() || plant.species || plant.outdoors || plant.watered.answer || selectedPhoto)
      keepUnfinished((lastKept = { id: unfinishedId, page: '/add', photo: photoBytes, at: changedAt, plant }));
    else {
      if (unfinished?.id === unfinishedId) dropUnfinished(unfinishedId, false);
      // The copy kept for signing in would bring it back.
      void dropDraft();
    }
  };
  const keepSoon = (at = Date.now()) => {
    touched = true;
    changedAt = at;
    clearTimeout(timer);
    timer = setTimeout(keepNow, 400);
  };
  const finish = () => {
    over = true;
    clearTimeout(timer);
    dropUnfinished(unfinishedId);
    void dropDraft();
  };
  form.addEventListener('input', (event) => {
    const { name, id } = event.target as HTMLInputElement;
    if (name === 'watered' || id === 'lastDay') watered = dateAnswer(lastWatered());
    keepSoon();
  });
  // An iPhone can close a hidden app without another word.
  const hidden = () => {
    if (document.hidden) keepNow();
  };
  document.addEventListener('visibilitychange', hidden);
  window.addEventListener('pagehide', keepNow);
  // Unless another tab kept something newer meanwhile.
  if (draft && returned && draft !== unfinished && !(unfinished && newer(unfinished, draft))) keepSoon(draft.at);
  if (draft)
    el('startOver').onclick = () => {
      finish();
      void route();
    };
  const photos = mountPhotos(el('photos'), {
    mode: 'identify',
    initial: selectedPhoto,
    results: el('match'),
    onSignIn: keepPage,
    onClose: () => {
      location.hash = '/';
    },
    onPreparing: (busy) => {
      preparing = busy;
      save.disabled = busy || saving;
    },
    onPhoto: (blob) => {
      selectedPhoto = blob;
      photoBytes = null;
      const reading = blob?.arrayBuffer().then((bytes) => {
        if (selectedPhoto !== blob) return;
        photoBytes = bytes;
        if (!over) keepSoon();
        // They left before the photo was ready.
        else if (lastKept && unfinished === lastKept) keepUnfinished((lastKept = { ...lastKept, photo: bytes }));
      });
      photoReading = reading?.catch(() => {});
      keepSoon();
      if (autoFilled) {
        species.value = selection = '';
        autoFilled = false;
        renderCare();
      }
    },
    onSpecies: (slug, label) => {
      if (saving) return;
      const match =
        catalog.find((item) => item.slug === slug) ||
        catalog.find((item) => canonical(item.slug) === canonical(slug));
      if (!match && !Array.from(species.options).some((o) => o.value === slug))
        species.add(new Option(label, slug));
      species.value = selection = match?.slug ?? slug;
      autoFilled = true;
      renderCare();
      keepSoon();
    },
  });
  cleanup = () => {
    keepNow();
    over = true;
    document.removeEventListener('visibilitychange', hidden);
    window.removeEventListener('pagehide', keepNow);
    photos.dispose();
  };
  species.onchange = () => {
    if (species.value === '@photo') {
      species.value = selection;
      photos.autodetect();
      return;
    }
    selection = species.value;
    autoFilled = false;
    photos.keepManualSelection();
    renderCare();
  };
  form.onsubmit = async (e) => {
    e.preventDefault();
    if (saving || preparing || !species.value || species.value === '@photo') return;
    const p = record();
    const { answer, day } = lastWatered();
    if (answer === 'other' && pastTime(day) === null) {
      el('saveError').textContent = 'Choose a date before today.';
      return;
    }
    el('saveError').textContent = '';
    saving = save.disabled = true;
    const startOver = document.querySelector<HTMLButtonElement>('#startOver');
    if (startOver) startOver.disabled = true;
    try {
      p.id = unfinishedId;
      // WebKit can reject Blob values in private IndexedDB. Store only the sanitized bytes.
      p.photo = selectedPhoto ? await selectedPhoto.arrayBuffer() : null;
      await savePlant(withLastWatering(p, answer, day));
      finish();
      // Best effort. The browser may decline, and the plant is already saved.
      void navigator.storage?.persist?.().catch(() => false);
      if (form.isConnected) location.replace('#/plant/' + p.id);
    } catch {
      if (!form.isConnected) return;
      el('saveError').textContent = 'Couldn’t save on this device. Check storage space and try again.';
      saving = false;
      save.disabled = preparing;
      if (startOver) startOver.disabled = false;
    }
  };
}
function edit(p: Plant, draft?: Draft) {
  document.title = 'Edit ' + p.name + ' · PlantCare';
  const path = '/plant/' + p.id;
  app.innerHTML =
    back(path, 'Plant details') +
    '<h1>Edit plant</h1>' +
    (draft ? '<p id="kept" role="status">Welcome back. We kept what you entered.</p>' : '') +
    '<div id="photos"></div>' +
    '<form id="edit" class="plant-form"><label>Plant name (optional)<input id="name" maxlength="64" autocomplete="off"></label>' +
    '<fieldset><legend>Watering schedule</legend><label><input type="radio" name="schedule" id="automatic" checked> Automatic</label>' +
    '<label><input type="radio" name="schedule" id="own"> My own</label></fieldset>' +
    '<label id="days">Days between waterings<input id="interval" type="number" inputmode="numeric" min="1" max="90" step="1" required></label>' +
    '<small id="hint" role="status"></small>' +
    '<p id="saveError" role="alert"></p><button class="primary" id="save">Save changes</button>' +
    '<a class="plain cancel" href="#' +
    path +
    '">Cancel</a></form>';
  const name = el<HTMLInputElement>('name');
  const own = el<HTMLInputElement>('own');
  const interval = el<HTMLInputElement>('interval');
  const form = el<HTMLFormElement>('edit');
  const save = el<HTMLButtonElement>('save');
  const automatic = { ...p, interval: null };
  const base = baseDays(p);
  // Undefined until the photo changes, so an edit to the name leaves the saved photo alone.
  let changedPhoto: Blob | null | undefined = draft?.edit?.newPhoto ? jpeg(draft.photo) : undefined;
  let saving = false;
  let preparing = false;
  name.value = p.name;
  name.placeholder = unnamed(p.species, p.label);
  own.checked = p.interval !== null;
  interval.value = String(p.interval ?? base ?? '');
  if (draft?.edit) {
    const { name: typed, schedule } = draft.edit;
    if (typed !== undefined) name.value = typed;
    if (schedule) {
      own.checked = schedule.own;
      if (!schedule.own) el<HTMLInputElement>('automatic').checked = true;
      interval.value = schedule.days;
    }
  }
  keepPage = async (stillHere) => {
    // Only what changed here, so a change made in another tab stays.
    const edit = {
      ...(name.value !== p.name && { name: name.value }),
      ...((own.checked ? interval.valueAsNumber : null) !== p.interval && {
        schedule: { own: own.checked, days: interval.value },
      }),
      newPhoto: changedPhoto !== undefined,
    };
    return keepDraft({ page: '/edit/' + p.id, photo: changedPhoto ? await changedPhoto.arrayBuffer() : null, edit }, stillHere);
  };
  form.oninput = () => {
    el('days').hidden = interval.disabled = !own.checked;
    el('hint').textContent = own.checked
      ? (usesWeather(automatic) ? 'Rain and heat won’t change it. ' : '') +
        (p.waterings.length ? 'Counts from the last watering.' : 'Starts when you log a watering.')
      : base
        ? 'Every ' + base + ' days for ' + p.label + (usesWeather(automatic) ? ', adjusted for rain and heat.' : '.')
        : 'No schedule for this species yet. PlantCare asks you to check the soil instead.';
  };
  form.dispatchEvent(new Event('input'));
  cleanup = mountPhotos(el('photos'), {
    mode: 'choose',
    initial: changedPhoto === undefined ? jpeg(p.photo) : changedPhoto,
    onClose: () => {},
    onPreparing: (busy) => {
      preparing = busy;
      save.disabled = busy || saving;
    },
    onPhoto: (blob) => {
      changedPhoto = blob;
    },
  }).dispose;
  form.onsubmit = async (e) => {
    e.preventDefault();
    if (saving || preparing) return;
    saving = save.disabled = true;
    el('saveError').textContent = '';
    try {
      const days = own.checked ? interval.valueAsNumber : null;
      const changes: Edit = {
        // Only what changed here, so a change made in another tab stays.
        ...(name.value !== p.name && { name: name.value.trim() || unnamed(p.species, p.label) }),
        ...(days !== p.interval && { interval: days }),
        photo: changedPhoto && (await changedPhoto.arrayBuffer()),
      };
      await editPlant(p.id, changes);
      void dropDraft();
      if (!form.isConnected) return;
      // Going back leaves one entry for the plant, so Back then opens the garden.
      if (history.state?.fromPlant) history.back();
      else location.replace('#' + path);
    } catch (error) {
      if (!form.isConnected) return;
      el('saveError').textContent = failure(error, 'Couldn’t save on this device. Check storage space and try again.');
      saving = false;
      save.disabled = preparing;
    }
  };
}
function detail(initial: Plant) {
  let p = initial;
  document.title = p.name + ' · PlantCare';
  app.innerHTML =
    back() +
    '<section class="detail"><div class="portrait">' +
    portrait(p) +
    '</div><div><div class="bar"><h1>' +
    escaped(p.name) +
    '</h1><a class="plain" href="#/edit/' +
    p.id +
    '" aria-label="Edit ' +
    escaped(p.name) +
    '">Edit</a></div><p class="species">' +
    (p.name === p.label ? '' : escaped(p.label) + ' · ') +
    (p.indoor ? 'Indoors' : 'Outdoors') +
    '</p>' +
    '<div id="verdict" tabindex="-1"></div><div id="soil" class="soil" hidden></div><p id="next"></p><p id="advice" role="status"></p>' +
    '<button id="soilFirst" class="plain" hidden>Check the soil first</button>' +
    '<button id="undoSoil" class="plain" hidden>Undo soil check</button>' +
    '<button id="switchBack" class="plain" hidden></button>' +
    '<button id="location" class="plain" hidden>Garden weather</button></div></section>' +
    '<section class="ledger"><h2>Watering history</h2><p id="last" tabindex="-1"></p><div id="week"></div>' +
    '<button class="primary" id="water">Mark watered</button>' +
    '<details id="past"><summary>Log a past watering</summary>' +
    '<form id="backdate"><label>Watering date<input type="date" id="day" min="' +
    EARLIEST_DAY +
    '" required></label>' +
    '<button class="primary" id="saveDay">Save watering</button></form></details>' +
    '<div id="feedback" role="status"></div>' +
    '<details id="events"><summary>All waterings</summary><ul id="history"></ul></details></section><div id="checks"></div>' +
    '<a class="check" href="#/check/' +
    p.id +
    '">' +
    camera +
    ' Check plant health <span>›</span></a><div id="remove" class="remove"></div>' +
    '<dialog id="fullPhoto" aria-label="Photo of ' +
    escaped(p.name) +
    '"><button type="button" class="plain">Close</button><img alt=""></dialog>';
  mountRemove(el('remove'), () => p);
  const frame = app.querySelector<HTMLElement>('.portrait')!;
  const viewer = el<HTMLDialogElement>('fullPhoto');
  const full = viewer.querySelector('img')!;
  frame.onclick = (event) => {
    const small = (event.target as Element).closest('button')?.querySelector('img');
    if (!small) return;
    full.src = small.src;
    viewer.showModal();
  };
  // A tap on the photo itself keeps it open, so pinching to zoom can't close it.
  viewer.onclick = (event) => {
    if (event.target !== full) viewer.close();
  };
  app.querySelector<HTMLElement>('.detail .bar a')!.onclick = (event) => {
    if (event.metaKey || event.ctrlKey || event.shiftKey) return;
    event.preventDefault();
    history.pushState({ fromPlant: true }, '', '#/edit/' + p.id);
    void route();
  };
  el('location').onclick = openWeather;
  const button = el<HTMLButtonElement>('water');
  const past = el<HTMLDetailsElement>('past');
  const day = el<HTMLInputElement>('day');
  const saveDay = el<HTMLButtonElement>('saveDay');
  // Kept current, so a page left open past midnight accepts the new yesterday.
  const limit = () => (day.max = yesterday());
  past.ontoggle = () => {
    if (!past.open) return;
    day.value = limit();
    el('feedback').textContent = '';
  };
  day.onfocus = limit;
  // A click comes before the browser checks the field.
  saveDay.addEventListener('click', limit);
  const expire = expiring(el('feedback'));
  const verdict = el('verdict');
  const soil = el('soil');
  const drawHistory = mountHistory(el('history'), {
    feedback: el('feedback'),
    empty: el('last'),
    remove: (time) => removeSavedWatering(p.id, time),
    saved: (plant) => {
      p = plant;
      renderCare();
    },
  });
  let panel: 'closed' | 'question' | 'dry' = 'closed';
  let savingSoil = false;
  let previousCheck: Plant['soilCheck'];
  /** The soil check made on this page. Only then is the one before it known. */
  let ownCheck: number | undefined;
  let shown = '';
  function showSoil(next: typeof panel) {
    if (next === panel) return;
    panel = next;
    soil.hidden = next === 'closed';
    soil.innerHTML = next === 'question' ? soilQuestion : next === 'dry' ? soilDry : '';
    verdict.querySelector('button.chip')?.setAttribute('aria-expanded', String(next !== 'closed'));
    if (next === 'closed') verdict.focus({ preventScroll: true });
    else soil.querySelector('h2')!.focus({ preventScroll: true });
    if (next !== 'dry') return;
    // These buttons replace the answers. Keep a double tap on Dry from logging a watering.
    const buttons = soil.querySelectorAll('button');
    buttons.forEach((b) => (b.disabled = true));
    setTimeout(() => buttons.forEach((b) => (b.disabled = false)), 500);
  }
  async function changeSoil(save: () => Promise<Plant>) {
    if (savingSoil) return;
    savingSoil = true;
    try {
      const saved = await save();
      if (!soil.isConnected) return;
      p = saved;
      showSoil(p.soilCheck?.feel === 'dry' && panel !== 'closed' ? 'dry' : 'closed');
      renderCare();
    } catch (error) {
      if (!soil.isConnected) return;
      const message = failure(error, 'Couldn’t save this change. Check storage and try again.');
      const line = soil.querySelector('.error');
      if (line) line.textContent = message;
      else el('advice').textContent = message;
    } finally {
      savingSoil = false;
      void reread();
    }
  }
  verdict.onclick = async (event) => {
    const button = (event.target as Element).closest('button');
    if (button?.dataset.act === 'watered') {
      if (!(await logWatering())) el('advice').textContent = 'Couldn’t log this watering. Check storage and try again.';
      else if (verdict.isConnected) verdict.focus({ preventScroll: true });
    } else if (button) showSoil(panel === 'closed' ? 'question' : 'closed');
  };
  el('soilFirst').onclick = () => {
    showSoil(panel === 'closed' ? 'question' : 'closed');
    renderCare();
  };
  el('undoSoil').onclick = async () => {
    const undone = p.soilCheck;
    if (!undone) return;
    showSoil('closed');
    await changeSoil(() => restoreSoilCheck(p.id, undone.at, undone.at === ownCheck ? previousCheck : undefined));
    if (p.soilCheck !== undone) previousCheck = ownCheck = undefined;
  };
  el('switchBack').onclick = async () => {
    const moved = activeAdjustment(p);
    if (!moved) return;
    await changeSoil(async () => (await switchBack(p.id, moved.at)).plant);
    if (verdict.isConnected && !activeAdjustment(p)) verdict.focus({ preventScroll: true });
  };
  soil.onclick = async (event) => {
    const { feel, act } = (event.target as Element).closest<HTMLElement>('button')?.dataset ?? {};
    if (feel) {
      await changeSoil(async () => {
        const { plant, replaced } = await saveSoilAnswer(p.id, feel as SoilFeel);
        previousCheck = replaced;
        ownCheck = plant.soilCheck?.at;
        return plant;
      });
    } else if (act === 'later') {
      showSoil('closed');
      renderCare();
    }
    else if (act === 'watered' && !(await logWatering())) {
      const error = soil.querySelector('.error');
      if (error) error.textContent = 'Couldn’t log this watering. Check storage and try again.';
    }
  };
  function showName() {
    document.title = p.name + ' · PlantCare';
    app.querySelector('.detail h1')!.textContent = p.name;
    app.querySelector('.detail .bar a')!.setAttribute('aria-label', 'Edit ' + p.name);
    frame.querySelector('button')?.setAttribute('aria-label', 'View full photo of ' + p.name);
    viewer.setAttribute('aria-label', 'Photo of ' + p.name);
    app.querySelector('.detail .species')!.textContent =
      (p.name === p.label ? '' : p.label + ' · ') + (p.indoor ? 'Indoors' : 'Outdoors');
  }
  let drawn = p;
  /** A save here can also bring in another tab's changes. Update in place, so an open form keeps what was entered. */
  function drawPlant() {
    const before = drawn;
    drawn = p;
    if (p.name !== before.name) showName();
    if (!samePhoto(p.photo, before.photo)) {
      releasePhoto(frame);
      frame.innerHTML = portrait(p);
      if (!p.photo) viewer.close();
      else if (viewer.open) full.src = frame.querySelector('img')!.src;
    }
    if (JSON.stringify(p.checks) !== JSON.stringify(before.checks)) drawChecks();
  }
  const drawChecks = () =>
    showChecks(el('checks'), p, (saved) => {
      p = saved;
      renderCare();
    });
  showSaved = (saved) => {
    const next = saved.find(({ id }) => id === p.id);
    if (!next) {
      message = p.name + ' is no longer in your garden.';
      return location.replace('#/');
    }
    if (savingSoil || button.disabled) return;
    const text = (plant: Plant) => JSON.stringify({ ...plant, photo: null });
    if (text(next) === text(p) && samePhoto(next.photo, p.photo)) return;
    const before = p;
    p = next;
    if (next.soilCheck?.at !== before.soilCheck?.at) showSoil('closed');
    renderCare();
  };
  renderCare = () => {
    expire();
    if (drawn !== p) drawPlant();
    const state = status(p, getWeather());
    const check = activeSoilCheck(p);
    const moved = activeAdjustment(p);
    // A refresh runs every minute. Leave unchanged parts alone to keep focus in place.
    const chip = state === 'water' && panel !== 'dry' ? dueCard(p) : care(p, ['check_soil']);
    if (chip !== shown) {
      verdict.innerHTML = shown = chip;
      verdict.querySelector('button.chip')?.setAttribute('aria-expanded', String(panel !== 'closed'));
    }
    // Outside Check soil the label is not a button, so this one opens and closes the question.
    const asking = panel === 'question';
    el('soilFirst').hidden = asking ? state === 'check_soil' : state !== 'water' || !!check;
    el('soilFirst').textContent = asking ? 'Close soil check' : 'Check the soil first';
    el('undoSoil').hidden = !check || state === 'check_soil';
    // Without the check before it, there is nothing to go back to.
    el('undoSoil').textContent = p.soilCheck?.at === ownCheck ? 'Undo soil check' : 'Remove soil check';
    el('switchBack').hidden = !moved;
    el('switchBack').textContent = p.interval ? 'Switch back to my schedule' : 'Switch back to the usual dates';
    el('location').hidden = !usesWeather(p);
    const advice = moved
      ? adjustmentAdvice(p, moved)
      : check
      ? soilAdvice(check)
      : p.interval
      ? 'Your schedule: every ' + (p.interval === 1 ? 'day.' : p.interval + ' days.')
      : baseDays(p)
        ? 'Base interval of ' +
          baseDays(p) +
          ' days. ' +
          (usesWeather(p) ? weatherNote() : 'Check the soil before watering.')
        : 'No preset schedule for this species. Check the soil ' +
          (state === 'skip' ? 'again ' + dayName(dueAt(p, getWeather()) ?? Date.now()) : 'before watering') +
          '.';
    if (el('advice').textContent !== advice) el('advice').textContent = advice;
    // After a health check or soil check, or with no schedule, the advice already says when to check.
    const coming = moved || check || !(p.interval ?? baseDays(p)) ? '' : nextCare(p, getWeather());
    el('next').textContent = coming && coming + '.';
    el('last').textContent = last(p);
    el('week').innerHTML = week(p.waterings, new Date(), p.dateOnly)
      .map(
        (d) =>
          '<div class="' +
          (d.today ? 'today' : '') +
          '"><span>' +
          d.date.toLocaleDateString('en-US', { weekday: 'short' }) +
          '</span><svg viewBox="0 0 24 24" role="img" aria-label="' +
          dateLabel(d.date) +
          (d.watered ? ', watered' : ', no entry') +
          '"><path d="' +
          drop +
          '" fill="' +
          (d.watered ? 'var(--water)' : 'none') +
          '"/></svg></div>',
      )
      .join('');
    el('events').hidden = !p.waterings.length;
    drawHistory(p);
  };
  renderCare();
  drawChecks();
  button.onclick = () => logWatering();
  el<HTMLFormElement>('backdate').onsubmit = (event) => {
    event.preventDefault();
    void logWatering(day.value);
  };
  async function logWatering(date?: string) {
    if (button.disabled) return true;
    if (date !== undefined && pastTime(date) === null) {
      el('feedback').textContent = 'Choose a date before today.';
      return false;
    }
    button.disabled = saveDay.disabled = day.disabled = true;
    try {
      const { plant, added } = await water(p.id, date);
      if (!button.isConnected) return true;
      el('feedback').textContent = date
        ? (added ? 'Watering saved for ' : 'Already logged for ') + dateLabel(new Date(date + 'T12:00:00')) + '.'
        : added ? 'Watering saved.' : 'Already logged just now.';
      if (added && date) {
        past.open = false;
        el<HTMLDetailsElement>('events').open = true;
      }
      p = plant;
      showSoil('closed');
      renderCare();
      return true;
    } catch (error) {
      if (button.isConnected)
        el('feedback').textContent = failure(error, 'Couldn’t log this watering. Check storage and try again.');
      return false;
    } finally {
      button.disabled = saveDay.disabled = day.disabled = false;
      void reread();
    }
  }
}
/** `current` gives the plant as it is now, because waterings may be added while the page is open. */
function mountRemove(host: HTMLElement, current: () => Plant) {
  const ask = '<button type="button" class="plain" data-act="ask">Remove plant</button>';
  let busy = false;
  host.innerHTML = ask;
  host.onclick = async (event) => {
    const act = (event.target as Element).closest('button')?.dataset.act;
    if (!act || busy) return;
    const p = current();
    if (act === 'ask') {
      const count = (n: number, one: string, many: string) => (n ? [n + ' ' + (n === 1 ? one : many)] : []);
      const parts = [
        ...(p.photo ? ['its photo'] : []),
        ...count(p.waterings.length, 'watering', 'waterings'),
        ...count(p.checks?.length ?? 0, 'health check', 'health checks'),
      ];
      const list = [parts.slice(0, -1).join(', '), parts.at(-1)].filter(Boolean).join(' and ');
      const one = parts.length === 1 && (!!p.photo || p.waterings.length + (p.checks?.length ?? 0) === 1);
      host.innerHTML =
        '<div role="group" aria-labelledby="removePlant"><p id="removePlant" tabindex="-1"><strong>Remove ' +
        escaped(p.name) +
        '?</strong></p><p>' +
        (list ? list[0].toUpperCase() + list.slice(1) + (one ? ' goes' : ' go') + ' too.' : 'Nothing has been recorded for it yet.') +
        ' It leaves your shared garden too, on every device. Only a backup file can bring it back.</p>' +
        '<button type="button" class="primary" data-act="remove">Remove plant</button>' +
        '<button type="button" class="plain" data-act="keep">Keep it</button><p class="error" role="alert"></p></div>';
      host.querySelector('p')!.focus({ preventScroll: true });
      host.scrollIntoView({ block: 'nearest' });
      // These buttons replace the one that was tapped. Keep a double tap from removing the plant.
      const buttons = host.querySelectorAll('button');
      buttons.forEach((b) => (b.disabled = true));
      setTimeout(() => buttons.forEach((b) => (b.disabled = false)), 500);
    } else if (act === 'keep') {
      host.innerHTML = ask;
      host.querySelector('button')!.focus({ preventScroll: true });
    } else {
      busy = true;
      try {
        await removePlant(p.id);
        if (!host.isConnected) return;
        message = p.name + ' was removed.';
        location.replace('#/');
      } catch {
        busy = false;
        const error = host.querySelector('.error');
        if (error) error.textContent = 'Couldn’t remove this plant. Try again.';
      }
    }
  };
}
/** Saved health checks, newest first. Old advice may no longer apply, so each one leads with its date. */
function showChecks(host: HTMLElement, plant: Plant, onDelete: (saved: Plant) => void) {
  const checks = [...(plant.checks ?? [])].sort((a, b) => b.at - a.at);
  const date = (at: number) =>
    new Date(at).toLocaleString('en-US', { dateStyle: 'medium', timeStyle: 'short' });
  const remove = (at: number) =>
    '<button type="button" class="plain" data-act="ask" aria-label="Delete health check from ' +
    date(at) +
    '">Delete</button>';
  const [newest, ...older] = checks.map(
    ({ at, heading, detail, steps }, i) =>
      '<article class="pc-finding" data-index="' +
      i +
      '"><h3>' +
      date(at) +
      '</h3><strong>' +
      escaped(heading) +
      '</strong><p>' +
      escaped(detail) +
      '</p>' +
      (steps?.length ? '<ol>' + steps.map((step) => '<li>' + escaped(step) + '</li>').join('') + '</ol>' : '') +
      '<div class="remove">' +
      remove(at) +
      '</div></article>',
  );
  const wasOpen = !!host.querySelector('details')?.open;
  host.innerHTML = !newest
    ? ''
    : '<section class="ledger"><h2 tabindex="-1">Health checks</h2>' +
      newest +
      (older.length
        ? '<details' + (wasOpen ? ' open' : '') + '><summary>Older checks</summary>' + older.join('') + '</details>'
        : '') +
      '</section>';
  let busy = false;
  host.onclick = async (event) => {
    const act = (event.target as Element).closest('button')?.dataset.act;
    const entry = (event.target as Element).closest('article');
    if (!act || !entry || busy) return;
    const { at } = checks[Number(entry.dataset.index)];
    const box = entry.querySelector('.remove')!;
    if (act === 'ask') {
      box.innerHTML =
        '<p tabindex="-1">Delete the health check from <strong>' +
        date(at) +
        '</strong>? You can’t undo this.</p>' +
        '<button type="button" class="primary" data-act="delete">Delete check</button>' +
        '<button type="button" class="plain" data-act="keep">Keep it</button><p class="error" role="alert"></p>';
      box.querySelector('p')!.focus({ preventScroll: true });
      // These buttons replace the one that was tapped. Keep a double tap from deleting.
      const buttons = box.querySelectorAll('button');
      buttons.forEach((b) => (b.disabled = true));
      setTimeout(() => buttons.forEach((b) => (b.disabled = false)), 500);
    } else if (act === 'keep') {
      box.innerHTML = remove(at);
      box.querySelector('button')!.focus({ preventScroll: true });
    } else {
      busy = true;
      try {
        const saved = await deleteCheck(plant.id, at);
        if (!host.isConnected) return;
        onDelete(saved);
        showChecks(host, saved, onDelete);
        (host.querySelector('h2') ?? document.querySelector<HTMLElement>('a.check'))?.focus({ preventScroll: true });
      } catch {
        box.querySelector('.error')!.textContent = 'Couldn’t delete this health check. Try again.';
      } finally {
        busy = false;
      }
    }
  };
}
/** Save a watering problem, then say what changed and offer the way back. */
async function saveProblem(id: string, result: HealthCheck, problem: WaterProblem, host: HTMLElement) {
  const on = (at: number | null) =>
    at === null || localDay(new Date(at)) === localDay(new Date()) ? 'today' : dateLabel(new Date(at));
  const line = (text: string) => {
    const p = document.createElement('p');
    p.textContent = text;
    host.append(p);
    return p;
  };
  const action = (label: string, run: () => Promise<void>) => {
    const button = document.createElement('button');
    button.type = 'button';
    button.textContent = label;
    button.onclick = async () => {
      if (button.disabled) return;
      button.disabled = true;
      await run();
      button.disabled = false;
    };
    host.append(button);
  };
  host.replaceChildren();
  let saved: Awaited<ReturnType<typeof saveWaterProblem>>;
  const weather = getWeather();
  try {
    saved = await saveWaterProblem(id, result, problem, weather);
  } catch (error) {
    if (error instanceof PlantGone) return void line('This plant is no longer in your garden, so the result can’t be saved.');
    line('Couldn’t save this result, so your dates haven’t changed. Check storage space and try again.');
    action('Try again', () => saveProblem(id, result, problem, host));
    return;
  }
  void dropDraft();
  const { before, after } = saved;
  const kept = ' The result is saved to this plant’s page, without the photo.';
  const moved = after.adjustment?.at === result.at ? after.adjustment : null;
  const doubt = soilDisagrees(before, problem.cause, result.at);
  if (moved) {
    const from = nextCareAt(before, weather, result.at);
    line(
      'Next soil check moved ' +
        (from === null ? '' : 'from ' + on(from) + ' ') +
        'to ' + on(moved.until) + ' after signs of ' + problem.cause + '.' +
        (after.interval ? ' This replaces your own schedule until you check the soil or water.' : ''),
    ).className = 'moved';
    line(kept.trim());
    action('Switch back', async () => {
      try {
        const { switched } = await switchBack(id, result.at, before.adjustment);
        host.replaceChildren();
        const done = line(
          switched
            ? 'Switched back. Your dates are as they were before this check.'
            : 'This plant has changed since this check, so there was nothing to switch back.',
        );
        done.tabIndex = -1;
        done.focus();
      } catch {
        host.querySelector('.error')?.remove();
        const error = line('');
        error.className = 'error';
        error.setAttribute('role', 'alert');
        error.textContent = 'Couldn’t switch back. Try again.';
      }
    });
  } else if (doubt) {
    line(
      'You found ' + doubt.feel + ' soil on ' + dateLabel(new Date(doubt.at)) +
        ', which doesn’t fit this result. Your dates haven’t changed. Check the soil again to be sure.',
    ).className = 'moved';
    line(kept.trim());
    const question = document.createElement('div');
    question.className = 'soil';
    question.innerHTML = soilQuestion;
    host.append(question);
    let busy = false;
    question.onclick = async (event) => {
      const feel = (event.target as Element).closest<HTMLElement>('button')?.dataset.feel as SoilFeel | undefined;
      if (!feel || busy) return;
      busy = true;
      try {
        const { plant: p } = await saveSoilAnswer(id, feel);
        const check = activeSoilCheck(p);
        // The answer replaces the older one.
        host.querySelector('.moved')?.remove();
        question.innerHTML = '<p tabindex="-1"></p>';
        const done = question.querySelector('p')!;
        done.textContent = check ? soilAdvice(check) : 'Soil check saved.';
        done.focus();
      } catch (error) {
        const line = question.querySelector('.error');
        if (line) line.textContent = failure(error, 'Couldn’t save this answer. Check storage and try again.');
      }
      busy = false;
    };
  } else {
    const state = status(after, weather);
    const next = nextCareAt(after, weather);
    line(
      (state === 'water'
        ? 'This plant already needs water today, so your dates haven’t changed.'
        : problem.days === undefined || next === null
          ? 'Your dates haven’t changed.'
          : 'This plant is already due for a look ' + (on(next) === 'today' ? 'today' : 'on ' + on(next)) + ', so your dates haven’t changed.') +
        kept,
    );
  }
}
function diagnose(p?: Plant, draft?: Draft) {
  const path = p ? '/plant/' + p.id : '/';
  document.title = 'Plant check · PlantCare';
  app.innerHTML =
    back(path, p ? 'Plant details' : 'My garden') +
    '<h1>Check plant health</h1>' +
    (p ? '<p>Checking ' + escaped(p.name) + '</p>' : '') +
    '<div id="photos"></div>';
  let chosen = jpeg(draft?.photo);
  keepPage = async (stillHere) =>
    keepDraft({ page: p ? '/check/' + p.id : '/check', photo: chosen && (await chosen.arrayBuffer()) }, stillHere);
  cleanup = mountPhotos(el('photos'), {
    mode: 'diagnose',
    initial: chosen,
    onPhoto: (blob) => {
      chosen = blob;
    },
    onSignIn: keepPage,
    care: p && (() => careDetails(p, getWeather())),
    onWaterProblem: p && ((result, problem, host) => saveProblem(p.id, result, problem, host)),
    onSave:
      p &&
      (async (result) => {
        try {
          await saveCheck(p.id, result);
          void dropDraft();
        } catch (error) {
          return error instanceof PlantGone
            ? 'This plant is no longer in your garden, so the result can’t be saved.'
            : 'Couldn’t save this result. Check storage space and try again.';
        }
      }),
    onClose: () => {
      location.hash = path;
    },
  }).dispose;
}
function backup() {
  document.title = 'Back up or restore · PlantCare';
  app.innerHTML = back() + '<h1>Back up or restore</h1><div id="backup"></div>';
  cleanup = mountBackup(el('backup'));
}
async function route() {
  const seq = ++loadId;
  if (atHome) gardenScroll = scrollY;
  atHome = false;
  keepPage = undefined;
  if (settings.open) settings.close();
  cleanup();
  cleanup = renderCare = showSaved = () => {};
  downloads.forEach((url) => URL.revokeObjectURL(url));
  downloads = [];
  app.replaceChildren();
  const here = () => location.hash.slice(1) || '/';
  let draft: Draft | undefined;
  if (!started) {
    const read = (slot: Slot) => readDraft(slot).catch(() => undefined);
    const [current, left] = await Promise.all([read('current'), read('unfinished')]);
    if (seq !== loadId) return;
    started = true;
    draft = current;
    unfinished = left;
    if (draft && isFinished(draft.id)) {
      void discard(draft.id);
      draft = undefined;
    }
    // Signing in always returns to the garden. Go back to where they were.
    if (draft && here() === '/') history.replaceState(null, '', '#' + draft.page);
    if (draft?.page !== here()) draft = undefined;
    else held = draft;
  } else if (held && held.page !== here()) void dropDraft();
  const [, page, id] = location.hash.split('/');
  try {
    if (page === 'add') {
      const returned = !!draft;
      if (!draft) await latestUnfinished();
      else if (unfinished && isFinished(unfinished.id, 'unfinished')) dropUnfinished(unfinished.id);
      if (seq !== loadId) return;
      // The same plant may have been changed in another tab while signing in.
      if (!draft || (unfinished && unfinished.id === draft.plant?.id && newer(unfinished, draft))) draft = unfinished;
      add(draft, returned);
    }
    else if (page === 'backup') backup();
    else if (page === 'check' && !id) diagnose(undefined, draft);
    else {
      const data = await readGarden();
      if (seq !== loadId) return;
      plants = data;
      const p = data.find((item) => item.id === id);
      if (p && page === 'plant') detail(p);
      else if (p && page === 'check') diagnose(p, draft);
      else if (p && page === 'edit') edit(p, draft);
      else if (page === 'check' && draft) {
        // The plant was removed meanwhile. The photo can still be checked on its own.
        history.replaceState(null, '', '#/check');
        held = { id: draft.id, page: '/check' };
        diagnose(undefined, draft);
      }
      else {
        // An old link or a page that doesn't exist. Show the garden at its own address.
        if (page) {
          if (id && ['plant', 'edit', 'check'].includes(page)) message ||= 'That plant is no longer in your garden.';
          history.replaceState(null, '', '#/');
        }
        home();
        atHome = true;
      }
    }
  } catch {
    if (seq !== loadId) return;
    app.innerHTML =
      '<h1>Garden unavailable</h1><p>Check that site storage is enabled, then try again.</p><button class="primary" id="retry">Try again</button>';
    el('retry').onclick = route;
  }
  app.focus({ preventScroll: true });
  window.scrollTo(0, atHome ? gardenScroll : 0);
}
// Each page sets its own scroll position.
history.scrollRestoration = 'manual';
window.addEventListener('hashchange', route);
onOtherTab(() => void reread());
shareChanges(drawSharing, shared);
for (const event of ['online', 'offline', 'focus', 'storage']) window.addEventListener(event, refresh);
document.addEventListener('visibilitychange', () => {
  if (!document.hidden) void refresh();
});
setInterval(() => {
  if (!document.hidden) void refresh();
}, 60_000);
void route();
void refresh();
if ('serviceWorker' in navigator) {
  navigator.serviceWorker
    .register('/sw.js')
    .then((registration) => {
      const worker = registration.installing;
      if (worker && !registration.active)
        worker.addEventListener('statechange', () => {
          if (worker.state === 'redundant' && !registration.active) {
            offlineError = true;
            notice();
          }
        });
    })
    .catch(() => {
      offlineError = true;
      notice();
    });
} else {
  offlineError = true;
  notice();
}
