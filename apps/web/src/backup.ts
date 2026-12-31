import { MAX_PHOTO, must, readPlant, record } from '@plantcare/api-types/plant';
import { localDay, onOtherTab, readGarden, restorePlants, type Plant } from './garden';

const FORMAT = 'plantcare-backup';
const VERSION = 1;
const MAX_FILE = 300 * 1024 * 1024;
const MAX_PLANTS = 1000;

const damaged = 'This backup is damaged and can’t be used. Nothing was changed.';
const unrelated = 'This file is damaged or isn’t a PlantCare backup. Nothing was changed.';
const newer =
  'This backup is from a newer version of PlantCare. Close PlantCare, reopen it online to update, then try again.';
const tooLarge = 'This file is too large to be restored. Nothing was changed.';

class BackupError extends Error {}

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
  if (!Number.isInteger(version) || (version as number) < 1) throw new BackupError(damaged);
  if ((version as number) > VERSION) throw new BackupError(newer);
  if (!Array.isArray(plants)) throw new BackupError(damaged);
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
        // It was about a file without these plants.
        saveStatus.textContent = '';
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
  const ignoreOthers = onOtherTab(reopened);
  void prepare();
  return () => {
    preparing++;
    reading++;
    document.removeEventListener('visibilitychange', reopened);
    ignoreOthers();
  };
}
