import { localDay, readGarden, restorePlants, type Plant } from './garden';

const FORMAT = 'plantcare-backup';
const VERSION = 1;
const MAX_FILE = 300 * 1024 * 1024;
const MAX_PLANTS = 1000;
const MAX_PHOTO = 3 * 1024 * 1024;
// The app saves photos up to 1024 pixels wide or tall.
const MAX_PIXELS = 2048;
const MAX_WATERINGS = 50_000;
const MAX_CHECKS = 10_000;

const damaged = 'This backup is damaged and can’t be used. Nothing was changed.';
const unrelated = 'This file is damaged or isn’t a PlantCare backup. Nothing was changed.';
const newer =
  'This backup is from a newer version of PlantCare. Close PlantCare, reopen it online to update, then try again.';
const tooLarge = 'This file is too large to be restored. Nothing was changed.';

class BackupError extends Error {}

function must(valid: boolean): asserts valid {
  if (!valid) throw new BackupError(damaged);
}
function text(value: unknown, limit: number) {
  must(typeof value === 'string' && !!value.trim() && value.length <= limit);
  return value;
}
/** Years 0 to 9999, the range a date field can produce. */
function time(value: unknown) {
  must(Number.isInteger(value));
  const ms = value as number;
  must(ms > -62_200_000_000_000 && ms < 253_402_300_800_000);
  return ms;
}
function record(value: unknown) {
  must(typeof value === 'object' && value !== null && !Array.isArray(value));
  return value as Record<string, unknown>;
}
const optional =
  <T>(read: (value: unknown) => T) =>
  (value: unknown) =>
    value === undefined ? undefined : read(value);

/** Reads the size from the header. A small file can claim huge dimensions that crash the page. */
function isPhoto(buffer: ArrayBuffer) {
  const bytes = new Uint8Array(buffer);
  if (bytes.length > MAX_PHOTO || bytes[0] !== 0xff || bytes[1] !== 0xd8) return false;
  let at = 2;
  while (at + 8 < bytes.length && bytes[at] === 0xff) {
    const marker = bytes[at + 1];
    if (marker >= 0xc0 && marker <= 0xcf && ![0xc4, 0xc8, 0xcc].includes(marker)) {
      const height = bytes[at + 5] * 256 + bytes[at + 6];
      const width = bytes[at + 7] * 256 + bytes[at + 8];
      return width > 0 && height > 0 && width <= MAX_PIXELS && height <= MAX_PIXELS;
    }
    at += 2 + bytes[at + 2] * 256 + bytes[at + 3];
  }
  return false;
}

/**
 * One check for each field of a plant. The type makes a new field on `Plant` a build error until it is
 * added here. Wrap a field that older plants don't have in `optional`.
 */
const fields: { [K in keyof Required<Plant>]: (value: unknown) => Plant[K] } = {
  // Ids go into links as they are.
  id(value) {
    must(typeof value === 'string' && /^[0-9a-f]{8}(-[0-9a-f]{4}){3}-[0-9a-f]{12}$/.test(value));
    return value;
  },
  name(value) {
    // Browsers differ on whether the name field's limit counts an emoji as one character.
    const name = text(value, 2000);
    must(name.length <= 64 || [...new Intl.Segmenter().segment(name)].length <= 64);
    return name;
  },
  species(value) {
    must(typeof value === 'string' && /^[a-z0-9][a-z0-9_]{0,79}$/.test(value));
    return value;
  },
  label: (value) => text(value, 100),
  indoor(value) {
    must(typeof value === 'boolean');
    return value;
  },
  interval(value) {
    if (value === null) return null;
    must(Number.isInteger(value));
    const days = value as number;
    must(days >= 1 && days <= 90);
    return days;
  },
  waterings(value) {
    must(Array.isArray(value) && value.length <= MAX_WATERINGS);
    const times = value.map(time);
    must(times.every((t, i) => !i || times[i - 1] <= t));
    return times;
  },
  dateOnly: optional((value) => {
    const entries = Object.entries(record(value));
    must(entries.length <= MAX_WATERINGS);
    const days: Record<number, string> = {};
    for (const [key, day] of entries) {
      const at = time(Number(key));
      must(String(at) === key && typeof day === 'string' && /^\d{4}-\d{2}-\d{2}$/.test(day));
      const date = new Date(day + 'T00:00:00Z');
      must(!Number.isNaN(+date) && date.toISOString().startsWith(day));
      days[at] = day;
    }
    return days;
  }),
  photo(value) {
    if (value === null) return null;
    must(value instanceof ArrayBuffer && isPhoto(value));
    return value;
  },
  soilCheck: optional((value) => {
    const { feel, at, recheck } = record(value);
    must(feel === 'dry' || feel === 'damp' || feel === 'wet');
    return { feel, at: time(at), ...(recheck === undefined ? {} : { recheck: time(recheck) }) };
  }),
  adjustment: optional((value) => {
    const { cause, at, until } = record(value);
    must(cause === 'overwatering' || cause === 'underwatering');
    const moved = { cause, at: time(at), until: time(until) } as const;
    must(moved.at <= moved.until);
    return moved;
  }),
  checks: optional((value) => {
    must(Array.isArray(value) && value.length <= MAX_CHECKS);
    const checks = value.map((item) => {
      const { at, heading, detail, steps } = record(item);
      must(steps === undefined || (Array.isArray(steps) && steps.length <= 8));
      return {
        at: time(at),
        heading: text(heading, 200),
        detail: text(detail, 500),
        ...(steps && { steps: (steps as unknown[]).map((step) => text(step, 500)) }),
      };
    });
    // The time tells checks apart.
    must(new Set(checks.map(({ at }) => at)).size === checks.length);
    return checks;
  }),
};

/** A new plant with known fields only. */
function readPlant(value: unknown) {
  const source = record(value);
  const plant: Record<string, unknown> = {};
  for (const [field, read] of Object.entries(fields)) {
    const checked = read(source[field]);
    if (checked !== undefined) plant[field] = checked;
  }
  return plant as Plant;
}

function encode(buffer: ArrayBuffer) {
  const bytes = new Uint8Array(buffer);
  let binary = '';
  for (let i = 0; i < bytes.length; i += 8192) binary += String.fromCharCode(...bytes.subarray(i, i + 8192));
  return btoa(binary);
}
function decode(value: unknown) {
  if (value === null) return null;
  must(typeof value === 'string' && value.length <= MAX_PHOTO * 1.4);
  const binary = atob(value);
  const bytes = new Uint8Array(binary.length);
  for (let i = 0; i < binary.length; i++) bytes[i] = binary.charCodeAt(i);
  return bytes.buffer;
}

export const backupName = (date: Date) => 'PlantCare backup ' + localDay(date) + '.json';

/** Uses the same checks as a restore, so it never makes a file that would be refused later. */
export function createBackup(plants: Plant[]) {
  // Joined by the browser, so the whole garden never has to fit in one string here.
  const parts: string[] = ['{"format":"' + FORMAT + '","version":' + VERSION + ',"plants":['];
  plants.forEach((saved, i) => {
    let plant: Plant;
    try {
      plant = readPlant(saved);
    } catch {
      throw new BackupError('Couldn’t back up ' + saved.name + ', so no file was made.');
    }
    const photo = plant.photo && encode(plant.photo);
    parts.push((i ? ',' : '') + JSON.stringify({ ...plant, photo }));
  });
  parts.push(']}');
  const file = new File(parts, backupName(new Date()), { type: 'application/json' });
  if (file.size > MAX_FILE || plants.length > MAX_PLANTS)
    throw new BackupError('Your garden is too large to back up in one file.');
  return file;
}

/** Every plant in the file, or an error that says why the file can’t be used. */
export async function parseBackup(file: Blob): Promise<Plant[]> {
  if (file.size > MAX_FILE) throw new BackupError(tooLarge);
  let data: unknown;
  const contents = await file.text();
  try {
    data = JSON.parse(contents);
  } catch {
    throw new BackupError(unrelated);
  }
  const { format, version, plants } = (data ?? {}) as Record<string, unknown>;
  if (format !== FORMAT) throw new BackupError(unrelated);
  must(Number.isInteger(version) && (version as number) >= 1);
  if ((version as number) > VERSION) throw new BackupError(newer);
  must(Array.isArray(plants));
  if (plants.length > MAX_PLANTS) throw new BackupError(tooLarge);
  try {
    const restored = plants.map((item) => readPlant({ ...record(item), photo: decode(item.photo) }));
    must(new Set(restored.map((p) => p.id)).size === restored.length);
    return restored;
  } catch {
    throw new BackupError(damaged);
  }
}

const count = (n: number) => n + (n === 1 ? ' plant' : ' plants');
const list = (items: Plant[], label: (p: Plant) => string) => {
  const ul = document.createElement('ul');
  for (const p of items) {
    const li = document.createElement('li');
    li.textContent = label(p);
    ul.append(li);
  }
  return ul;
};

/** `installed` is false in a browser tab, whose plants don't move to the Home Screen app. */
export function mountBackup(host: HTMLElement, installed: boolean) {
  host.className = 'backup-page';
  host.innerHTML =
    '<section><h2>Back up</h2>' +
    '<p>Your plants are saved only on this device. A backup file lets you bring them back if you lose it or change phones.</p>' +
    '<p>The file holds your plant photos, names and history. It is not protected by a password, so anyone who has the file can see them. Your garden location and forecast settings are not included.</p>' +
    '<button type="button" class="primary" data-save disabled>Preparing…</button><p role="status"></p></section>' +
    '<section><h2>Restore</h2>' +
    (installed
      ? ''
      : '<p>Add PlantCare to your Home Screen before you restore. Plants in a browser tab don’t move to the installed app.</p>') +
    '<p>Choose a backup file. You’ll see what’s in it before anything is saved.</p>' +
    '<button type="button" class="answer" data-choose>Choose a backup file</button>' +
    '<input type="file" accept=".json,application/json" aria-label="Backup file" hidden>' +
    '<p role="status"></p><div class="backup-preview" hidden></div></section>';
  const save = host.querySelector<HTMLButtonElement>('[data-save]')!;
  const choose = host.querySelector<HTMLButtonElement>('[data-choose]')!;
  const input = host.querySelector('input')!;
  const preview = host.querySelector<HTMLElement>('.backup-preview')!;
  const [saveStatus, restoreStatus] = host.querySelectorAll('[role="status"]');
  let file: File | null = null;
  let preparing = 0;
  let explained = false;
  let sharing = false;
  let reading = 0;
  let restoring = false;

  // Safari shares only straight from a tap, so the file has to be ready before it.
  async function prepare() {
    const current = ++preparing;
    file = null;
    save.disabled = true;
    save.textContent = 'Preparing…';
    try {
      const plants = await readGarden();
      if (current !== preparing) return;
      if (plants.length) file = createBackup(plants);
      else saveStatus.textContent = 'Your garden is empty, so there’s nothing to back up yet.';
      if (explained && file) saveStatus.textContent = '';
      explained = save.hidden = !file;
      save.textContent = 'Back up ' + count(plants.length);
      save.disabled = false;
    } catch (error) {
      if (current !== preparing) return;
      explained = true;
      save.hidden = false;
      save.textContent = 'Back up';
      saveStatus.textContent =
        error instanceof BackupError
          ? error.message
          : 'Couldn’t prepare the backup. Close PlantCare, open it again and retry.';
    }
  }
  save.onclick = async () => {
    if (!file || sharing) return;
    sharing = true;
    saveStatus.textContent = '';
    try {
      if (navigator.canShare?.({ files: [file] })) {
        await navigator.share({ files: [file] });
        saveStatus.textContent = 'Backup file sent. Keep a copy somewhere other than this phone.';
      } else download(file);
    } catch (error) {
      // Closing the share sheet is a choice, not a problem. Some browsers offer to share files, then refuse this type.
      if ((error as Error)?.name !== 'AbortError') download(file);
    } finally {
      sharing = false;
    }
  };
  function download(backup: File) {
    const link = document.createElement('a');
    const url = URL.createObjectURL(backup);
    link.href = url;
    link.download = backup.name;
    link.click();
    setTimeout(() => URL.revokeObjectURL(url), 60_000);
    saveStatus.textContent = 'Backup file downloaded. Keep a copy somewhere other than this device.';
  }

  function close() {
    preview.hidden = true;
    preview.replaceChildren();
  }
  choose.onclick = () => {
    if (!restoring) input.click();
  };
  input.onchange = async () => {
    const chosen = input.files?.[0];
    input.value = '';
    if (!chosen || restoring) return;
    const current = ++reading;
    close();
    restoreStatus.textContent = 'Reading the file…';
    try {
      const incoming = await parseBackup(chosen);
      const saved = await readGarden();
      if (current !== reading) return;
      restoreStatus.textContent = '';
      show(incoming, new Map(saved.map((p) => [p.id, p])));
    } catch (error) {
      if (current !== reading) return;
      restoreStatus.textContent =
        error instanceof BackupError ? error.message : 'Couldn’t open this file. Nothing was changed. Try again.';
    }
  };

  function show(incoming: Plant[], saved: Map<string, Plant>) {
    const added = incoming.filter((p) => !saved.has(p.id));
    const existing = incoming.filter((p) => saved.has(p.id));
    preview.hidden = false;
    preview.innerHTML =
      '<h3 tabindex="-1"></h3>' +
      '<div data-new><p>New, will be added</p></div>' +
      '<div data-existing><p>Already in your garden</p></div>' +
      '<label class="backup-replace"><input type="checkbox"><span>Replace the plants already in your garden' +
      '<small>This replaces their current name, photo, settings and history with the ones in the file. You can’t undo it.</small></span></label>' +
      '<button type="button" class="primary" data-confirm></button><button type="button" class="plain" data-cancel>Cancel</button>' +
      '<p class="error" role="alert"></p>';
    const find = <T extends HTMLElement>(selector: string) => preview.querySelector<T>(selector)!;
    const heading = find('h3');
    const replace = find<HTMLInputElement>('input');
    const confirm = find<HTMLButtonElement>('[data-confirm]');
    const cancel = find<HTMLButtonElement>('[data-cancel]');
    heading.textContent = !incoming.length
      ? 'This backup has no plants'
      : [
          added.length ? count(added.length).replace(' ', ' new ') : 'No new plants',
          ...(existing.length ? [existing.length + ' already in your garden'] : []),
        ].join(', ');
    find('[data-new]').append(list(added, (p) => p.name));
    find('[data-new]').hidden = !added.length;
    find('[data-existing]').append(
      list(existing, (p) => {
        const name = saved.get(p.id)!.name;
        return name === p.name ? name : name + ' (“' + p.name + '” in the file)';
      }),
    );
    find('[data-existing]').hidden = find('.backup-replace').hidden = !existing.length;
    const label = () => {
      const steps = [
        ...(added.length ? ['add ' + count(added.length)] : []),
        ...(replace.checked ? ['replace ' + count(existing.length)] : []),
      ].join(' and ');
      confirm.textContent = steps ? steps[0].toUpperCase() + steps.slice(1) : 'No new plants to add';
      confirm.disabled = !steps;
    };
    label();
    replace.onchange = label;
    cancel.onclick = () => {
      close();
      choose.focus();
    };
    confirm.onclick = async () => {
      if (restoring) return;
      restoring = confirm.disabled = replace.disabled = cancel.disabled = choose.disabled = true;
      find('.error').textContent = '';
      try {
        const result = await restorePlants(incoming, replace.checked);
        // Best effort, as when a plant is added.
        void navigator.storage?.persist?.().catch(() => false);
        if (!host.isConnected) return;
        preview.innerHTML = '<h3 tabindex="-1"></h3><p></p><a class="primary" href="#/">Open my garden</a>';
        find('h3').textContent =
          count(result.added) + ' added' + (result.replaced ? ', ' + result.replaced + ' replaced' : '');
        find('p').textContent = result.kept
          ? count(result.kept) + ' already in your garden stayed as ' + (result.kept === 1 ? 'it was.' : 'they were.')
          : '';
        find('h3').focus();
        void prepare();
      } catch {
        if (!host.isConnected) return;
        find('.error').textContent =
          'Couldn’t save on this device. Nothing was changed. Check storage space and try again.';
        replace.disabled = cancel.disabled = false;
        label();
      } finally {
        restoring = choose.disabled = false;
      }
    };
    heading.focus();
  }

  // Keep the file and its date current when the app is reopened on this page.
  const reopened = () => {
    if (!document.hidden && !sharing) void prepare();
  };
  document.addEventListener('visibilitychange', reopened);
  void prepare();
  return () => {
    preparing++;
    reading++;
    document.removeEventListener('visibilitychange', reopened);
  };
}
