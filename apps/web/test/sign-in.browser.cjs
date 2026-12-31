// NODE_PATH=<Playwright node_modules> node apps/web/test/sign-in.browser.cjs
// Start the private pilot Worker locally first. This test never calls a provider.
const assert = require('node:assert/strict');
const { chromium, webkit } = require('playwright');

const testId = process.env.PLANTCARE_TEST_ID;
assert.ok(testId, 'Run the preview and tests with the same PLANTCARE_TEST_ID.');
const base = new URL(process.env.BASE_URL || 'http://127.0.0.1:8794');
assert.equal(base.hostname, '127.0.0.1');

const password = 'local-only-' + testId;
async function submit(page, value) {
  await page.getByLabel('Password').fill(value);
  await page.getByRole('button', { name: 'Sign in' }).click();
}

// The offline copy opens without a session. Signing in must still reach the server.
async function endedSession(browser) {
  const context = await browser.newContext({ viewport: { width: 390, height: 844 } });
  const page = await context.newPage();
  page.setDefaultTimeout(6000);
  await page.goto(base.origin + '/');
  await submit(page, password);
  await page.getByRole('heading', { name: 'My garden' }).waitFor();
  await page.waitForFunction(() => !!navigator.serviceWorker.controller);
  await context.clearCookies();
  await page.goto(base.origin + '/');
  await page.getByRole('heading', { name: 'My garden' }).waitFor();
  assert.equal(await page.evaluate(async () => (await fetch('/health')).status), 401);
  await page.goto(base.origin + '/signin');
  await submit(page, password);
  await page.getByRole('heading', { name: 'My garden' }).waitFor();
  assert.equal(await page.evaluate(async () => (await fetch('/health')).status), 200);
  const cached = await page.evaluate(async () => (await caches.match('/')).text());
  assert.ok(!cached.includes('type="password"'));
  await context.close();
}

// Phones fetch the Home Screen icon without a session. Nothing else may load that way.
async function publicIcons(browser) {
  const context = await browser.newContext();
  const page = await context.newPage();
  await page.goto(base.origin + '/');
  const icon = await page.locator('link[rel="apple-touch-icon"]').getAttribute('href');
  const manifest = await (await context.request.get(base.origin + '/manifest.webmanifest')).json();
  // Safari can keep an old page that asks for the first name, then tries the second.
  const names = ['/icon-180.png', '/apple-touch-icon.png'];
  for (const path of [icon, ...names, ...manifest.icons.map((entry) => entry.src)]) {
    const res = await context.request.get(base.origin + path);
    assert.equal(res.status(), 200, path);
    assert.equal(res.headers()['content-type'], 'image/png', path);
  }
  for (const path of ['/app.js', '/sw.js', '/mark.svg', '/health', '/index.html'])
    assert.equal((await context.request.get(base.origin + path)).status(), 401, path);
  await context.close();
}

async function run() {
  const browser =
    process.env.ENGINE === 'webkit'
      ? await webkit.launch()
      : await chromium.launch({ channel: 'chrome', headless: true });
  try {
    const context = await browser.newContext({
      viewport: { width: 390, height: 844 },
      hasTouch: true,
      serviceWorkers: 'block',
    });
    const errors = [];
    let expired = true;
    let signIns = 0;
    await context.route('**/*', async (route) => {
      const { origin, pathname } = new URL(route.request().url());
      if (origin !== base.origin) return route.abort();
      if (pathname === '/signin' && route.request().method() === 'GET') signIns++;
      if (!pathname.startsWith('/api/')) return route.continue();
      if (expired) return route.fulfill({ status: 401, json: { ok: false } });
      return route.fulfill({
        json: {
          ok: true,
          kind: 'success',
          data: {
            source: 'free', confidence: 91, latency_ms: 3, alternatives: [],
            species_slug: 'orchid', species_label: 'Orchid', disease_slug: 'healthy', disease_label: 'Healthy',
          },
        },
      });
    });
    const page = await context.newPage();
    page.setDefaultTimeout(6000);
    page.on('pageerror', (error) => errors.push(error));
    const records = (database, table) =>
      page.evaluate(
        ([database, table]) =>
          new Promise((resolve, reject) => {
            const open = indexedDB.open(database);
            open.onerror = () => reject(open.error);
            open.onsuccess = () => {
              const db = open.result;
              const request = db.transaction(table).objectStore(table).getAll();
              request.onsuccess = () => {
                db.close();
                resolve(request.result.map((r) => ({ ...r, photo: r.photo?.byteLength ?? 0 })));
              };
            };
          }),
        [database, table],
      );
    // Drafts for signing in only. A plant left unfinished on Add a plant is kept on purpose.
    const drafts = () =>
      page.evaluate(
        () =>
          new Promise((resolve, reject) => {
            const open = indexedDB.open('plantcare-draft');
            open.onerror = () => reject(open.error);
            open.onsuccess = () => {
              const request = open.result.transaction('drafts').objectStore('drafts').get('current');
              request.onsuccess = () => {
                open.result.close();
                resolve(request.result ? [{ id: request.result.id }] : []);
              };
            };
          }),
      );
    const noDraft = async () => {
      for (let i = 0; i < 30 && (await drafts()).length; i++) await page.waitForTimeout(50);
      assert.deepEqual(await drafts(), []);
    };
    const button = (name) => page.getByRole('button', { name, exact: true });
    const pickPhoto = async () => {
      const data = await page.evaluate(() => {
        const canvas = document.createElement('canvas');
        canvas.width = 640;
        canvas.height = 480;
        canvas.getContext('2d').fillRect(100, 100, 300, 200);
        return canvas.toDataURL('image/jpeg').split(',')[1];
      });
      await page
        .locator('.pc-photo input:not([capture])')
        .setInputFiles({ name: 'plant.jpg', mimeType: 'image/jpeg', buffer: Buffer.from(data, 'base64') });
      await page.locator('.pc-photo img').waitFor();
    };
    const signIn = () => page.getByRole('link', { name: 'Sign in', exact: true }).click();
    const fill = async (name) => {
      await page.goto(base.origin + '/#/add');
      await page.locator('#name').fill(name);
      await page.getByLabel('Outdoors').check();
      await page.getByLabel('Yesterday').check();
      await pickPhoto();
      await button('Identify plant').click();
      await page.getByText('What you entered will be here when you get back.').waitFor();
    };

    // Opening the app shows a page to sign in on, never the browser's own prompt.
    await page.goto(base.origin + '/');
    assert.equal(await page.locator('input:visible').count(), 1);
    for (const colorScheme of ['light', 'dark']) {
      await page.emulateMedia({ colorScheme });
      if (process.env.SCREEN_DIR)
        await page.screenshot({ path: process.env.SCREEN_DIR + '/sign-in-' + colorScheme + '.png' });
    }
    await submit(page, 'not the password');
    await page.getByText('That password didn’t work').waitFor();
    await submit(page, password);
    await page.getByRole('heading', { name: 'My garden' }).waitFor();
    await publicIcons(browser);
    await endedSession(browser);

    // Everything comes back after signing in, and the photo still works.
    await fill('Orla');
    await signIn();
    await page.getByText('Welcome back. We kept what you entered.').waitFor();
    assert.equal(signIns, 1);
    assert.equal(new URL(page.url()).hash, '#/add');
    assert.equal(await page.locator('#name').inputValue(), 'Orla');
    assert.ok(await page.getByLabel('Outdoors').isChecked());
    assert.ok(await page.getByLabel('Yesterday').isChecked());
    assert.equal(await page.locator('#species').inputValue(), '');
    assert.equal(await page.locator('.pc-photo img').evaluate(async (i) => (await i.decode(), i.naturalWidth)), 640);
    if (process.env.SCREEN_DIR)
      await page.screenshot({ path: process.env.SCREEN_DIR + '/welcome-back.png', fullPage: true });

    // A species from a photo that isn't in the menu survives a second sign-in.
    expired = false;
    await button('Identify plant').click();
    await page.waitForFunction(() => document.querySelector('#species').value === 'orchid');
    expired = true;
    await page.locator('#species').selectOption('@photo');
    await signIn();
    await page.getByText('Welcome back.').waitFor();
    assert.equal(await page.locator('#species').inputValue(), 'orchid');
    assert.equal(await page.locator('#species').evaluate((s) => s.selectedOptions[0].text), 'Orchid');

    // Saving removes the draft and creates one plant, with its photo.
    await button('Save plant').click();
    await page.waitForURL(/#\/plant\//);
    await noDraft();
    const [plant, ...rest] = await records('plantcare-web', 'plants');
    assert.equal(rest.length, 0);
    assert.equal(plant.name, 'Orla');
    assert.equal(plant.indoor, false);
    assert.equal(plant.waterings.length, 1);
    assert.ok(plant.photo > 0);
    await page.goto(base.origin + '/');
    await page.getByRole('heading', { name: 'My garden' }).waitFor();

    // Leaving removes it too. What was entered waits on Add a plant instead.
    await fill('Not yet');
    await signIn();
    await page.getByText('Welcome back.').waitFor();
    await page.locator('a.back').click();
    await page.getByRole('heading', { name: 'My garden' }).waitFor();
    await noDraft();
    await page.locator('a[href="#/add"]').first().click();
    await page.getByText('We kept what you entered last time.').waitFor();
    assert.equal(await page.locator('#name').inputValue(), 'Not yet');
    await button('Start over').click();
    await page.locator('#kept').waitFor({ state: 'detached' });
    assert.equal(await page.locator('#name').inputValue(), '');

    // A health check returns to the same plant with its photo.
    await page.goto(base.origin + '/#/check/' + plant.id);
    await pickPhoto();
    await button('Check plant health').click();
    await page.getByText('Your photo will be here when you get back.').waitFor();
    await signIn();
    await page.getByText('Checking Orla').waitFor();
    expired = false;
    await button('Check plant health').click();
    await page.getByText('No obvious problems').waitFor();
    // Saving the result is enough. The photo must not wait for Done.
    await button('Save this result').click();
    await button('Result saved').waitFor();
    await noDraft();
    await button('Done').click();
    await noDraft();

    // Leaving while the draft is being saved cancels the sign-in and keeps nothing.
    const slowDraft = (ms) =>
      page.evaluate((ms) => {
        // WebKit can drop a replaced method with its object unless something holds on to it.
        window.heldDatabase = indexedDB;
        const open = indexedDB.open.bind(indexedDB);
        indexedDB.open = (name, version) => {
          if (name !== 'plantcare-draft') return open(name, version);
          const slow = {};
          setTimeout(() => {
            const real = open(name, version);
            for (const type of ['onupgradeneeded', 'onsuccess', 'onerror'])
              real[type] = () => {
                slow.result = real.result;
                slow[type]?.();
              };
          }, ms);
          return slow;
        };
      }, ms);
    expired = true;
    await fill('Left early');
    let count = signIns;
    await slowDraft(500);
    await signIn();
    await page.locator('a.back').click();
    await page.getByRole('heading', { name: 'My garden' }).waitFor();
    await page.waitForTimeout(1500);
    assert.equal(signIns, count);
    await page.reload();
    await noDraft();

    // Storage that never answers gives the same warning, and nothing is saved later.
    await fill('Stuck');
    count = signIns;
    await slowDraft(3600);
    await signIn();
    await page.getByText(/Couldn’t keep what you entered/).waitFor();
    await page.waitForTimeout(900);
    assert.equal(signIns, count);
    await page.reload();
    await noDraft();

    // Storage that never answers at launch doesn't hold up the garden.
    const stuck = await context.newPage();
    await stuck.addInitScript(() => {
      window.heldDatabase = indexedDB;
      const open = indexedDB.open.bind(indexedDB);
      indexedDB.open = (name, version) => (name === 'plantcare-draft' ? {} : open(name, version));
    });
    await stuck.goto(base.origin + '/');
    await stuck.getByRole('heading', { name: 'My garden' }).waitFor({ timeout: 6000 });
    await stuck.close();

    // A tab that drops its own draft leaves a newer one alone.
    await fill('First');
    await signIn();
    await page.getByText('Welcome back.').waitFor();
    await page.evaluate(
      () =>
        new Promise((resolve) => {
          const open = indexedDB.open('plantcare-draft');
          open.onsuccess = () => {
            const tx = open.result.transaction('drafts', 'readwrite');
            tx.objectStore('drafts').put({ id: 'newer', page: '/check/gone', photo: null }, 'current');
            tx.oncomplete = () => (open.result.close(), resolve());
          };
        }),
    );
    await page.locator('a.back').click();
    await page.waitForTimeout(300);
    assert.equal((await drafts())[0].id, 'newer');
    // That one is for a plant that no longer exists. Its photo can still be checked.
    await page.goto('about:blank');
    await page.goto(base.origin + '/');
    await page.waitForURL(/#\/check$/);
    await page.getByRole('heading', { name: 'Check plant health' }).waitFor();
    await button('Done').click();
    await noDraft();

    // A draft that couldn't be removed stays away, and the next launch removes it.
    await fill('Finished');
    await signIn();
    await page.getByText('Welcome back.').waitFor();
    await page.evaluate(() => {
      window.heldDatabase = indexedDB;
      const open = indexedDB.open.bind(indexedDB);
      indexedDB.open = (name, version) => {
        if (name === 'plantcare-draft') throw new Error('unavailable');
        return open(name, version);
      };
    });
    await page.locator('a.back').click();
    await page.getByRole('heading', { name: 'My garden' }).waitFor();
    await page.goto('about:blank');
    await page.goto(base.origin + '/');
    await page.getByRole('heading', { name: 'My garden' }).waitFor();
    await noDraft();

    // If the phone can't keep the draft, say so and stay on the page.
    expired = true;
    await fill('Full phone');
    const before = signIns;
    await page.evaluate(() => {
      window.heldDatabase = indexedDB;
      const open = indexedDB.open.bind(indexedDB);
      indexedDB.open = (name, version) => {
        if (name === 'plantcare-draft') throw new Error('full');
        return open(name, version);
      };
    });
    await signIn();
    await page.getByText(/Couldn’t keep what you entered/).waitFor();
    assert.equal(signIns, before);
    assert.equal(await page.locator('#name').inputValue(), 'Full phone');
    await signIn();
    await page.getByRole('heading', { name: 'My garden' }).waitFor();
    assert.equal(signIns, before + 1);
    assert.equal((await records('plantcare-web', 'plants')).length, 1);
    assert.deepEqual(errors, []);
    console.log('PASS · sign-in page, ended session, draft kept through sign-in, removed after saving or cancelling, leaving early, health check photo, removed plant, slow and failed storage');
  } finally {
    await browser.close();
  }
}

run().catch((error) => {
  console.error(error);
  process.exitCode = 1;
});
