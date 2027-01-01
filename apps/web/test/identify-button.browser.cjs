// NODE_PATH=<Playwright node_modules> node apps/web/test/identify-button.browser.cjs
// Start the private pilot Worker locally first. This test never calls a provider.
const assert = require('node:assert/strict');
const { chromium } = require('playwright');
const { signIn } = require('./sign-in.cjs');

const testId = process.env.PLANTCARE_TEST_ID;
assert.ok(testId, 'Run the preview and tests with the same PLANTCARE_TEST_ID.');
const base = new URL(process.env.BASE_URL || 'http://127.0.0.1:8794');
assert.ok(
  ['127.0.0.1', '[::1]', 'localhost'].includes(base.hostname) &&
    ['http:', 'https:'].includes(base.protocol) &&
    !base.username &&
    !base.password,
  'Use a local pilot origin only.',
);
const shots = process.env.SCREEN_DIR;

async function fixture(page) {
  const encoded = await page.evaluate(() => {
    const canvas = document.createElement('canvas');
    canvas.width = 1600;
    canvas.height = 900;
    const ctx = canvas.getContext('2d');
    ctx.fillStyle = '#FAF6EE';
    ctx.fillRect(0, 0, 1600, 900);
    ctx.fillStyle = '#1F3826';
    ctx.beginPath();
    ctx.ellipse(800, 450, 280, 125, -0.6, 0, 2 * Math.PI);
    ctx.fill();
    return canvas.toDataURL('image/jpeg').split(',')[1];
  });
  return { name: 'garden.jpg', mimeType: 'image/jpeg', buffer: Buffer.from(encoded, 'base64') };
}

async function run() {
  const browser = await chromium.launch({ channel: 'chrome', headless: true });
  try {
    const context = await browser.newContext({
      viewport: { width: 390, height: 844 },
      hasTouch: true,
      serviceWorkers: 'block',
    });
    await signIn(context, base, testId);
    const calls = [];
    const errors = [];
    // Each identify request takes the next step: 'ok', 'limit' (429) or 'hold' (waits for release).
    const script = [];
    let release = null;
    await context.route('**/*', async (route) => {
      const req = route.request();
      const { origin, pathname } = new URL(req.url());
      if (origin !== base.origin) return route.abort();
      // signIn answers for the shared garden.
      if (pathname.startsWith('/api/garden')) return route.fallback();
      if (!pathname.startsWith('/api/')) return route.continue();
      try {
        assert.equal(pathname, '/api/identify');
        assert.equal(req.method(), 'POST');
        calls.push(pathname);
        const step = script.shift() || 'ok';
        if (step === 'hold') await new Promise((resolve) => (release = resolve));
        // The app may have aborted this request while it was held. Answering it then is harmless.
        await route
          .fulfill(
            step === 'limit'
              ? { status: 429, json: { ok: false, kind: 'rate_limited' } }
              : {
                  json: {
                    ok: true,
                    kind: 'success',
                    data: {
                      source: 'free',
                      confidence: 89,
                      latency_ms: 3,
                      alternatives: [],
                      species_slug: 'pothos',
                      species_label: 'Pothos',
                    },
                  },
                },
          )
          .catch(() => {});
      } catch (error) {
        errors.push(error);
        await route.abort().catch(() => {});
      }
    });

    async function visit(hash) {
      const page = await context.newPage();
      page.setDefaultTimeout(6000);
      page.on('pageerror', (error) => errors.push(error));
      await page.goto(base.origin + '/' + hash);
      return page;
    }
    async function until(check) {
      for (let i = 0; i < 300; i++) {
        if (await check()) return;
        await page.waitForTimeout(20);
      }
      throw Error('Timed out waiting for the app state');
    }

    const page = await visit('#/add');
    const photo = await fixture(page);
    const widget = page.locator('#photos');
    const match = page.locator('#match');
    const species = page.locator('#species');
    const note = page.locator('.pc-photo-note');
    const library = () => widget.locator('input[type=file]:not([capture])');
    const identify = () => widget.getByRole('button', { name: 'Identify plant', exact: true });
    const busy = () => widget.getByRole('button', { name: 'Identifying…', exact: true });
    const remove = () => widget.getByRole('button', { name: 'Remove', exact: true });
    const answer = (text) => match.locator('h3', { hasText: text });
    const shot = (name) => shots && page.screenshot({ path: shots + '/' + name + '.png' });
    const settle = () => page.waitForTimeout(300);
    // A new photo first shows the old button, disabled, until its preparation ends.
    const ready = () => until(async () => (await identify().count()) === 1 && (await identify().isEnabled()));

    await page.locator('#name').fill('Greenhouse test');
    // No photo, no button.
    assert.equal(await identify().count(), 0);
    assert.match(await note.textContent(), /Then tap “Identify plant” beside it/);

    // Photo chosen: the button appears beside the other photo buttons, and its tap target is 44 px or more.
    await library().setInputFiles(photo);
    await widget.locator('img').waitFor();
    await ready();
    assert.ok((await identify().boundingBox()).height >= 44);
    assert.equal(await species.inputValue(), '');
    assert.equal(calls.length, 0, 'Choosing a photo sends nothing');
    await shot('identify-ready');

    // Repeated taps send one request.
    script.push('hold');
    await page.evaluate(() => {
      const button = [...document.querySelectorAll('#photos button')].find(
        (node) => node.textContent === 'Identify plant',
      );
      button.click();
      button.click();
      button.click();
    });
    await until(() => calls.length === 1 && release);
    await busy().waitFor();
    assert.equal(await busy().isDisabled(), true);
    assert.equal(await match.locator('.pc-finding').textContent(), 'Identifying species…');
    await settle();
    assert.equal(calls.length, 1, 'Repeated taps must not send more requests');
    await shot('identify-busy');
    release();
    release = null;

    // Success: the answer shows, the species is set, the button is gone and the answer has focus.
    await answer('Pothos').waitFor();
    assert.equal(await species.inputValue(), 'pothos');
    assert.equal(await identify().count(), 0);
    assert.equal(await busy().count(), 0);
    await until(() => page.evaluate(() => document.activeElement?.classList.contains('pc-finding')));
    assert.match(await note.textContent(), /Check the species below before you save/);
    await shot('identify-answer');

    // Failure, then retry from the same photo.
    await library().setInputFiles(photo);
    await ready();
    assert.equal(await species.inputValue(), '', 'A new photo clears an identified species');
    script.push('limit');
    await identify().click();
    await match.getByText(/Photo limit reached/).waitFor();
    assert.equal(await identify().isEnabled(), true, 'A failed answer can be tapped again');
    await identify().click();
    await answer('Pothos').waitFor();
    assert.equal(await species.inputValue(), 'pothos');
    assert.equal(await identify().count(), 0);

    // Typing the name while a request runs: the answer must not take the keyboard away.
    await library().setInputFiles(photo);
    await ready();
    script.push('hold');
    await identify().click();
    await until(() => release);
    await page.locator('#name').focus();
    release();
    release = null;
    await answer('Pothos').waitFor();
    await settle();
    assert.equal(await page.evaluate(() => document.activeElement?.id), 'name');

    // Replacing the photo while a request runs: the old answer never lands.
    await library().setInputFiles(photo);
    await ready();
    script.push('hold');
    await identify().click();
    await until(() => calls.length === 5 && release);
    await library().setInputFiles(photo);
    await until(async () => (await identify().count()) === 1 && (await identify().isEnabled()));
    release();
    release = null;
    await settle();
    assert.equal(await species.inputValue(), '', 'A late answer must not fill the species');
    assert.equal(await match.locator('h3').count(), 0);
    assert.equal(calls.length, 5);

    // Replacing the photo after a request: the button comes back for the new photo.
    await identify().click();
    await answer('Pothos').waitFor();
    await library().setInputFiles(photo);
    await ready();
    assert.equal(await identify().isEnabled(), true);
    assert.equal(await species.inputValue(), '');

    // Removing the photo during a request removes the button and drops the answer.
    script.push('hold');
    await identify().click();
    await until(() => release);
    await remove().click();
    assert.equal(await identify().count(), 0);
    assert.equal(await match.locator('h3').count(), 0);
    release();
    release = null;
    await settle();
    assert.equal(await identify().count(), 0);
    assert.equal(await species.inputValue(), '');
    assert.equal(await match.locator('h3').count(), 0);

    // A species chosen by hand during a request is kept.
    await widget.locator('input[capture]').setInputFiles(photo);
    await ready();
    script.push('hold');
    await identify().click();
    await until(() => release);
    await species.selectOption('snake_plant');
    release();
    release = null;
    await settle();
    assert.equal(await species.inputValue(), 'snake_plant', 'The hand-picked species must not be overwritten');
    assert.equal(await match.locator('h3').count(), 0);
    assert.equal(await identify().isEnabled(), true);

    // Offline: the button is disabled, as the species menu option is.
    await context.setOffline(true);
    await until(() => identify().isDisabled());
    assert.match(await note.textContent(), /Offline/);
    await shot('identify-offline');
    await context.setOffline(false);
    await until(() => identify().isEnabled());

    // Save the plant, then check that the Edit and health check pages have no Identify button.
    await page.getByRole('button', { name: 'Save plant', exact: true }).click();
    await page.waitForURL(/#\/plant\/[a-z0-9-]+$/i);
    const id = new URL(page.url()).hash.split('/').pop();
    await page.evaluate((hash) => (location.hash = hash), '#/edit/' + id);
    await page.locator('#photos img').waitFor();
    assert.equal(await page.getByRole('button', { name: /Identify/ }).count(), 0);
    assert.equal(await page.locator('.pc-photo-note').count(), 1);
    assert.doesNotMatch(await page.locator('.pc-photo-note').textContent(), /Identify/);

    for (const hash of ['#/check', '#/check/' + id]) {
      await page.evaluate((target) => (location.hash = target), hash);
      await page.locator('.pc-photo').waitFor();
      await page.locator('.pc-photo input[capture]').setInputFiles(photo);
      await page.getByRole('button', { name: 'Check plant health', exact: true }).waitFor();
      assert.equal(await page.getByRole('button', { name: /Identify/ }).count(), 0, hash);
      assert.doesNotMatch(await page.locator('.pc-photo-note').textContent().catch(() => ''), /Identify/);
    }

    // 320 px wide, dark mode: the button stays in one row and keeps its tap target.
    await page.evaluate((hash) => (location.hash = hash), '#/add');
    await page.emulateMedia({ colorScheme: 'dark' });
    await page.setViewportSize({ width: 320, height: 700 });
    await library().setInputFiles(photo);
    await ready();
    assert.ok((await identify().boundingBox()).height >= 44);
    await shot('identify-320-dark');

    assert.deepEqual(errors, []);
    assert.ok(calls.every((path) => path === '/api/identify'));
    console.log(
      'PASS · identify button: one request for repeated taps, success, failure and retry, replace during and after, remove during, offline, hand choice kept, Edit and health check have no button',
    );
  } finally {
    await browser.close();
  }
}

run().catch((error) => {
  console.error(error);
  process.exitCode = 1;
});
