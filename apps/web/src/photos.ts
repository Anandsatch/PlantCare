import type { ApiResult, DiagnoseCare, DiagnoseResponse, IdentifyResponse } from '@plantcare/api-types';
import type { WaterProblem } from './garden';

type Mode = 'identify' | 'diagnose';
type Result = { at: number; heading: string; detail: string; steps?: string[] };
type Options = {
  /** `choose` only picks a photo. It never sends one. */
  mode: Mode | 'choose';
  /** A saved photo to start with. `onPhoto` reports changes only. */
  initial?: Blob | null;
  onPreparing?: (busy: boolean) => void;
  onPhoto?: (blob: Blob | null) => void;
  onSpecies?: (slug: string, label: string) => void;
  /** Where to show the identify result. Defaults to the photo area. */
  results?: HTMLElement;
  /** Keeps a clear health result. Resolves to a problem to show, or to nothing once it is saved. */
  onSave?: (result: Result) => Promise<string | void>;
  /** Watering details to send with the photo. */
  care?: () => DiagnoseCare;
  /** Keeps a clear watering problem right away and shows what changed in `host`. */
  onWaterProblem?: (result: Result, problem: WaterProblem, host: HTMLElement) => Promise<void>;
  /** Keeps what was entered, because signing in reloads the app. False if the person left meanwhile. */
  onSignIn?: (stillHere: () => boolean) => Promise<boolean>;
  onClose: () => void;
};

type Finding = {
  heading: string;
  detail: string;
  species?: { slug: string; label: string };
  tentative?: boolean;
  steps?: string[];
  /** A health result clear enough to keep. */
  conclusive?: boolean;
  /** Set when a clear result is about watering. */
  water?: WaterProblem;
};

const unreadable = 'Couldn’t open this photo. Try another photo or choose a JPEG.';
const unavailable = 'Photo analysis is unavailable. Try again later.';
const busy = 'The photo service is busy. Try again in a few minutes.';
const plantsOnly =
  'PlantCare can only check plants. Retake the photo with the plant in focus';
const unclear = 'Try a closer photo in even light, with the plant in focus.';

class PhotoError extends Error {
  constructor(message: string, readonly signIn = false) {
    super(message);
  }
}

/** Preserve aspect ratio. Reject empty or unusually large decodes before drawing. */
export function photoSize(width: number, height: number) {
  if (!(width > 0 && height > 0 && width * height <= 60_000_000)) {
    throw new PhotoError(unreadable);
  }
  const scale = Math.min(1, 1024 / Math.max(width, height));
  return {
    width: Math.max(1, Math.round(width * scale)),
    height: Math.max(1, Math.round(height * scale)),
  };
}

/** The Identify plant button: gone once a photo has an answer, busy while a request runs. */
export function identifyControl(state: {
  photo: boolean;
  analyzed: boolean;
  pending: boolean;
  preparing: boolean;
  online: boolean;
}) {
  return {
    hidden: !state.photo || state.analyzed,
    disabled: state.preparing || state.pending || !state.online,
    label: state.pending ? 'Identifying…' : 'Identify plant',
  };
}

/** Only new pixels enter the preview, storage, and network. No original EXIF or filename. */
export async function preparePhoto(file: Blob): Promise<Blob> {
  if (!/^image\/(jpeg|jpg|png|webp|heic|heif|avif)$/i.test(file.type) || !file.size) {
    throw new PhotoError(unreadable);
  }
  if (file.size > 24 * 1024 * 1024) throw new PhotoError('Choose a photo smaller than 24 MB.');
  const image = new Image();
  const url = URL.createObjectURL(file);
  const canvas = document.createElement('canvas');
  try {
    image.src = url;
    await image.decode();
    const size = photoSize(image.naturalWidth, image.naturalHeight);
    canvas.width = size.width;
    canvas.height = size.height;
    const ctx = canvas.getContext('2d');
    if (!ctx) throw new PhotoError(unreadable);
    ctx.fillStyle = '#fff';
    ctx.fillRect(0, 0, size.width, size.height);
    ctx.drawImage(image, 0, 0, size.width, size.height);
    const result = await new Promise<Blob | null>((resolve) =>
      canvas.toBlob(resolve, 'image/jpeg', 0.78),
    );
    if (!result?.size || result.type !== 'image/jpeg') throw new PhotoError(unreadable);
    return result;
  } finally {
    URL.revokeObjectURL(url);
    canvas.width = canvas.height = 0;
  }
}

function validText(value: unknown, limit: number): value is string {
  return (
    typeof value === 'string' &&
    !!value.trim() &&
    value.length <= limit &&
    !/[<>\u0000-\u001f\u202a-\u202e\u2066-\u2069]/.test(value)
  );
}

// Free models drift from strict snake_case: "Monstera deliciosa", "monstera-deliciosa".
function normalizeSlug(value: unknown) {
  return typeof value === 'string'
    ? value
        .trim()
        .toLowerCase()
        .replace(/[\s\-.,'’"()×]+/g, '_')
        .replace(/_+$/, '')
    : '';
}
const HEALTHY =
  /^(healthy(_(plant|leaf|leaves))?|no_(visible_|apparent_|obvious_)?(disease|issue|problem)s?(_detected|_found)?|none)$/;

// Steps render as text, so symbols such as ">50%" are safe. Drop only unusable entries.
function readSteps(value: unknown): string[] {
  if (!Array.isArray(value) || value.length > 8) throw new PhotoError(unavailable);
  const steps = value
    .filter((step): step is string => typeof step === 'string')
    .map((step) => step.replace(/\s+/g, ' ').trim())
    .filter(
      (step) => step && step.length <= 500 && !/[\u0000-\u001f\u202a-\u202e\u2066-\u2069]/.test(step),
    );
  if (value.length && !steps.length) throw new PhotoError(unavailable);
  return steps;
}

// Validate the specific fields we consume before showing any model output.
export function interpretPhoto(mode: Mode, wire: unknown): Finding {
  const response = wire as ApiResult<IdentifyResponse | DiagnoseResponse>;
  if (response?.kind === 'rejected_off_topic') {
    return {
      heading: 'I couldn’t find a plant',
      detail: plantsOnly + (mode === 'identify' ? ', or choose the species yourself.' : '.'),
    };
  }
  if (!response?.ok || response.kind !== 'success' || !response.data) throw new PhotoError(unavailable);
  const data = response.data;
  const { confidence, source } = data;
  if (
    (source !== 'free' && source !== 'paid_escalated') ||
    !Number.isFinite(confidence) ||
    confidence < 0 ||
    confidence > 100
  )
    throw new PhotoError(unavailable);
  const slug = normalizeSlug(
    mode === 'identify'
      ? (data as IdentifyResponse).species_slug
      : (data as DiagnoseResponse).disease_slug,
  );
  const label =
    mode === 'identify'
      ? (data as IdentifyResponse).species_label
      : (data as DiagnoseResponse).disease_label;
  if (!/^[a-z0-9][a-z0-9_]{0,79}$/.test(slug)) throw new PhotoError(unavailable);
  if (
    /^(unknown|species_unknown|no_plant|not_a_plant|non_plant|not_plant|unidentified)$/.test(slug) ||
    confidence < 30
  ) {
    return { heading: 'I can’t tell from this photo', detail: unclear };
  }
  if (mode === 'identify' && slug === 'not_listed') {
    return {
      heading: 'This plant isn’t in our list',
      detail: 'Choose the closest species yourself, or “Other / Not in this list”.',
    };
  }
  if (!validText(label, 100)) throw new PhotoError(unavailable);
  const score = Math.round(confidence) + '% confidence';
  if (mode === 'identify') {
    return {
      heading: label,
      detail:
        score +
        (confidence < 70
          ? ' · A tentative match. Check the species before saving.'
          : ' · Check the match before saving.'),
      species: { slug, label },
      tentative: confidence < 70,
    };
  }
  // Suppress treatment suggestions for uncertain or healthy subjects.
  if (confidence < 70) return { heading: 'The signs are unclear', detail: score + ' · ' + unclear };
  if (HEALTHY.test(slug)) {
    return {
      heading: 'No obvious problems',
      detail: score + ' · Keep an eye on new growth and the undersides of leaves.',
      conclusive: true,
    };
  }
  const steps = readSteps((data as DiagnoseResponse).fix_steps);
  const days = (data as DiagnoseResponse).next_soil_check_days;
  return {
    ...((slug === 'overwatering' || slug === 'underwatering') && {
      water: { cause: slug, ...(Number.isInteger(days) && days! >= 0 && days! <= 14 && { days }) },
    }),
    heading: 'Possible cause · ' + label,
    detail: score + ' · Confirm the signs before treating.',
    steps: steps.length
      ? steps
      : ['Check the leaf undersides and soil moisture. Take a closer photo of any changes.'],
    conclusive: true,
  };
}

/** The server allows a few checks a minute and a set number a day. Say which limit this is. */
export function limitMessage(seconds: number, now = new Date()) {
  if (!(seconds > 0)) return 'Photo limit reached. Try again later.';
  if (seconds <= 60) return 'Too many photo checks at once. Try again in ' + Math.ceil(seconds) + ' seconds.';
  const at = new Date(+now + seconds * 1000).toLocaleTimeString('en-US', { hour: 'numeric', minute: '2-digit' });
  return 'Photo limit reached for today. Try again after ' + at + '.';
}

function serviceError(status: number, mode: Mode, retryAfter = 0) {
  if (status === 401)
    return mode === 'identify' ? 'Sign in to identify this plant.' : 'Sign in to check this plant.';
  if (status === 429 || status === 402) return limitMessage(retryAfter);
  if (status === 504 || status === 408) return 'The check timed out. Tap to try again.';
  if ([400, 413, 415].includes(status)) return unreadable;
  return unavailable;
}

/** Each photo selection or retry makes at most one request. */
export async function analyzePhoto(
  mode: Mode,
  photo: Blob,
  signal: AbortSignal,
  request: typeof fetch = fetch,
  timeoutMs = 30_000,
  care?: DiagnoseCare,
): Promise<Finding> {
  if (photo.type !== 'image/jpeg' || !photo.size) throw new PhotoError(unreadable);
  const body = new FormData();
  body.set('image', photo, 'plant.jpg');
  if (care) body.set('care', JSON.stringify(care));
  const controller = new AbortController();
  const cancel = () => controller.abort();
  signal.throwIfAborted();
  signal.addEventListener('abort', cancel, { once: true });
  const timeout = setTimeout(cancel, timeoutMs);
  try {
    const response = await request('/api/' + mode, {
      method: 'POST',
      body,
      signal: controller.signal,
      credentials: 'same-origin',
      redirect: 'error',
      cache: 'no-store',
      headers: { 'X-Device-Id': 'web-pilot' },
    });
    if (!response.ok) {
      // The pilot reports a busy provider as 503. Never surface provider text.
      const error = response.status === 503 ? await response.json().catch(() => null) : null;
      throw new PhotoError(
        error?.message === 'provider_busy' ? busy : serviceError(response.status, mode, Number(response.headers.get('Retry-After'))),
        response.status === 401,
      );
    }
    return interpretPhoto(mode, await response.json());
  } catch (error) {
    if (signal.aborted) throw error;
    if (controller.signal.aborted) throw new PhotoError(serviceError(504, mode));
    if (error instanceof PhotoError) throw error;
    if (error instanceof SyntaxError) throw new PhotoError(unavailable);
    throw new PhotoError('Couldn’t reach the photo service. Check your connection and try again.');
  } finally {
    clearTimeout(timeout);
    signal.removeEventListener('abort', cancel);
  }
}

function element<K extends keyof HTMLElementTagNameMap>(tag: K, text?: string) {
  const node = document.createElement(tag);
  if (text) node.textContent = text;
  return node;
}

/** The cached shell never triggers a browser sign-in. This path always reaches the server. */
export function signInLink(keep: Options['onSignIn'], note: HTMLElement) {
  const link = element('a', 'Sign in');
  link.href = '/signin';
  link.className = 'plain';
  let leaving = false;
  link.onclick = async (event) => {
    if (!keep) return;
    event.preventDefault();
    if (leaving) return;
    leaving = true;
    try {
      if (await keep(() => link.isConnected)) location.assign(link.href);
    } catch {
      // Leave the choice to them. A second tap goes to the sign-in page as is.
      keep = undefined;
      note.textContent = 'Couldn’t keep what you entered on this device. If you sign in now, you’ll need to enter it again.';
    }
    leaving = false;
  };
  return link;
}

function button(label: string, action: () => void) {
  const node = element('button', label);
  node.type = 'button';
  node.onclick = action;
  return node;
}

/** No garden storage access here. Only `onSave` can keep a result, and a quick check has none. */
export function mountPhotos(host: HTMLElement, options: Options) {
  const identify = options.mode === 'identify';
  const diagnose = options.mode === 'diagnose';
  const root = element('section');
  root.className = 'pc-photo';
  root.setAttribute('aria-label', diagnose ? 'Photo check' : 'Plant photo');
  const image = element('img');
  image.alt = 'Selected plant photo';
  const pickers = element('div');
  pickers.className = 'pc-pickers';
  const feedback = element('div');
  feedback.className = 'pc-finding';
  feedback.setAttribute('role', 'status');
  feedback.setAttribute('aria-live', 'polite');
  // Photo problems stay by the photo. A species match shows by the species list, where it was asked for.
  const answer = options.results ? element('div') : feedback;
  const note = element('p');
  note.className = 'pc-photo-note';
  const controls = element('div');
  controls.className = 'pc-photo-actions';

  let photo: Blob | null = null;
  let previewUrl = '';
  let revision = 0;
  let pending: AbortController | null = null;
  let preparing = false;
  let analyzed = false;
  let matched = false;
  const camera = input(true);
  const library = input(false);
  const capture = button('Take photo', () => camera.click());
  const select = button('Choose photo', () => library.click());
  const remove = button('Remove', () => setPhoto(null));
  remove.className = 'pc-photo-link';
  // Same path as the species menu option. The menu's `autodetect()` stays as it was.
  const identifyNow = button('Identify plant', () => {
    // A tap can leave the name field focused. It still means the typing is done.
    (document.activeElement as HTMLElement | null)?.blur();
    void check(true);
  });
  identifyNow.className = 'pc-photo-primary';
  const run = button('Check plant health', () => check(true));
  run.className = 'pc-photo-primary';
  const cancel = button('Cancel check', () => {
    resetRequest();
    answer.textContent = 'Check canceled.';
    update();
  });
  pickers.append(capture, select, ...(identify ? [identifyNow] : []), remove);
  controls.append(run, cancel);
  root.append(camera, library, image, pickers, note);
  if (options.results) {
    answer.className = 'pc-finding';
    answer.setAttribute('role', 'status');
    root.append(feedback);
    options.results.className = 'pc-photo';
    options.results.replaceChildren(answer, controls);
  } else root.append(controls, feedback);
  if (diagnose) {
    const done = button('Done', options.onClose);
    done.className = 'pc-photo-link';
    root.append(done);
  }
  host.replaceChildren(root);
  if (options.initial) show(options.initial);
  update();
  window.addEventListener('online', update);
  window.addEventListener('offline', update);

  function update() {
    options.onPreparing?.(preparing || !!pending);
    image.hidden = !photo;
    capture.textContent = photo ? 'Retake' : 'Take photo';
    select.textContent = photo ? 'Replace' : 'Choose photo';
    remove.hidden = !photo;
    const control = identifyControl({
      photo: !!photo,
      analyzed,
      pending: !!pending,
      preparing,
      online: navigator.onLine,
    });
    identifyNow.hidden = control.hidden;
    identifyNow.disabled = control.disabled;
    identifyNow.textContent = control.label;
    run.hidden = !diagnose || !photo || !!pending || analyzed;
    run.disabled = preparing || !navigator.onLine;
    cancel.hidden = !pending;
    controls.hidden = run.hidden && cancel.hidden;
    note.hidden = !identify && !diagnose;
    note.textContent = !navigator.onLine
      ? identify
        ? 'Offline. Save manually or reconnect to identify.'
        : 'Reconnect to check the photo.'
      : identify
        ? !photo
          ? 'Upload a photo and we can identify the plant for you. Then tap “Identify plant” beside it.'
          : analyzed
            ? matched
              ? 'Check the species below before you save.'
              : 'Choose the species below, or try another photo.'
            : 'Tap “Identify plant” beside the photo. You can also choose “Identify from photo” under Species.'
        : !photo
          ? 'Show the affected area in even light. ' +
            (options.onSave
              ? 'If it shows a clear watering problem, PlantCare saves the result and moves the next soil check. You can switch back.'
              : 'This check won’t change your garden.')
          : options.care
            ? 'The resized photo and this plant’s species, watering dates and last soil check go to the AI service when you start a check. Its name doesn’t.'
            : 'Only the resized photo goes to the AI service when you start a check.';
  }

  function resetRequest() {
    revision++;
    pending?.abort();
    pending = null;
    preparing = false;
    feedback.replaceChildren();
    answer.replaceChildren();
  }

  function show(next: Blob | null) {
    if (previewUrl) URL.revokeObjectURL(previewUrl);
    previewUrl = next ? URL.createObjectURL(next) : '';
    if (previewUrl) image.src = previewUrl;
    else image.removeAttribute('src');
    photo = next;
  }

  function setPhoto(next: Blob | null) {
    resetRequest();
    analyzed = false;
    show(next);
    options.onPhoto?.(next);
    update();
  }

  function input(useCamera: boolean) {
    const field = element('input');
    field.type = 'file';
    field.accept = 'image/*';
    field.hidden = true;
    field.setAttribute('aria-label', useCamera ? 'Camera' : 'Photo library');
    if (useCamera) {
      field.setAttribute('capture', 'environment');
      field.addEventListener('cancel', () => {
        if (!photo && !preparing) {
          feedback.textContent = identify
            ? 'No photo taken. Choose a photo or enter the species below.'
            : 'No photo taken. You can choose one from your library.';
        }
      });
    }
    field.onchange = async () => {
      const file = field.files?.[0];
      field.value = '';
      if (!file) return;
      const answered = analyzed && [...answer.childNodes];
      resetRequest();
      const current = revision;
      preparing = true;
      analyzed = false;
      feedback.textContent = 'Preparing photo…';
      update();
      try {
        const next = await preparePhoto(file);
        if (current !== revision) return;
        setPhoto(next);
      } catch (error) {
        if (current !== revision) return;
        preparing = false;
        feedback.textContent =
          (error instanceof PhotoError ? error.message : unreadable) +
          (photo ? ' Your previous photo is still selected.' : '');
        // Its answer still stands, and asking again would use up the photo limit.
        if (answered) {
          analyzed = true;
          if (answer === feedback) feedback.replaceChildren(element('p', feedback.textContent!), ...answered);
          else answer.replaceChildren(...answered);
        }
        update();
      }
    };
    return field;
  }

  // A button tap moves focus to the answer, because the button disappears on success.
  // Someone who started filling in the form meanwhile keeps their place and their keyboard.
  function reveal(focus: boolean) {
    if (!focus || document.activeElement?.matches('input, select, textarea')) return;
    answer.tabIndex = -1;
    answer.focus();
  }

  async function check(fromButton = false) {
    if (options.mode === 'choose' || !photo || pending || preparing || !navigator.onLine || analyzed) return;
    const controller = new AbortController();
    pending = controller;
    answer.textContent = identify ? 'Identifying species…' : 'Looking closely…';
    update();
    try {
      const finding = await analyzePhoto(options.mode, photo, controller.signal, fetch, undefined, options.care?.());
      if (controller.signal.aborted) return;
      answer.replaceChildren(element('h3', finding.heading), element('p', finding.detail));
      if (finding.steps) {
        const list = element('ol');
        for (const step of finding.steps) list.append(element('li', step));
        answer.append(list);
      }
      const match = finding.species;
      if (identify && match && options.onSpecies && !finding.tentative) {
        options.onSpecies(match.slug, match.label);
      } else if (identify && match && options.onSpecies) {
        const use = button('Use this species', () => {
          options.onSpecies?.(match.slug, match.label);
          use.textContent = 'Species selected';
          use.disabled = true;
        });
        answer.append(use);
      }
      analyzed = true;
      matched = !!match;
      if (finding.water && options.onWaterProblem) {
        const host = element('div');
        host.className = 'pc-water';
        answer.append(host);
        const { heading, detail, steps } = finding;
        await options.onWaterProblem({ at: Date.now(), heading, detail, ...(steps && { steps }) }, finding.water, host);
        if (controller.signal.aborted) return;
      } else if (finding.conclusive && options.onSave) offerSave(finding, options.onSave);
      reveal(fromButton);
    } catch (error) {
      if (!controller.signal.aborted) {
        answer.textContent = error instanceof PhotoError ? error.message : unavailable;
        if (error instanceof PhotoError && error.signIn) {
          const kept = element('p', identify ? 'What you entered will be here when you get back.' : 'Your photo will be here when you get back.');
          answer.append(kept, signInLink(options.onSignIn, kept));
        }
        reveal(fromButton);
      }
    } finally {
      if (pending === controller) {
        pending = null;
        update();
      }
    }
  }

  function offerSave({ heading, detail, steps }: Finding, save: NonNullable<Options['onSave']>) {
    const result = { at: Date.now(), heading, detail, ...(steps && { steps }) };
    const message = element('p', 'This saves the text, not the photo.');
    const keep = button('Save this result', async () => {
      if (keep.disabled) return;
      keep.disabled = true;
      const problem = await save(result);
      message.textContent = problem || 'Saved to this plant’s page, without the photo.';
      if (problem) keep.disabled = false;
      else keep.textContent = 'Result saved';
    });
    answer.append(keep, message);
  }

  return {
    autodetect() {
      if (preparing || pending) return;
      if (!photo || !navigator.onLine) {
        answer.textContent = !navigator.onLine
          ? 'Reconnect to identify the plant, or choose the species yourself.'
          : 'Add a photo above first, then choose this again.';
        return;
      }
      analyzed = false;
      void check();
    },
    keepManualSelection() {
      if (preparing) return;
      resetRequest();
      update();
    },
    dispose() {
      resetRequest();
      if (previewUrl) URL.revokeObjectURL(previewUrl);
      window.removeEventListener('online', update);
      window.removeEventListener('offline', update);
      root.remove();
      options.results?.replaceChildren();
    },
  };
}
