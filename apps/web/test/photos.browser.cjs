// NODE_PATH=<Playwright node_modules> node apps/web/test/photos.browser.cjs
// Start the private pilot Worker locally first. This test never calls a provider.
const assert = require('node:assert/strict');
const { chromium, webkit } = require('playwright');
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
const marker = 'SYNTHETIC-PHOTO-METADATA';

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
  const jpeg = Buffer.from(encoded, 'base64');
  // A JPEG COM segment tests that uploading the original is impossible.
  const buffer = Buffer.concat([
    jpeg.subarray(0, 2),
    Buffer.from([255, 254, 0, marker.length + 2]),
    Buffer.from(marker),
    jpeg.subarray(2),
  ]);
  return { name: 'garden-original.jpg', mimeType: 'image/jpeg', buffer };
}

async function snapshot(page) {
  return page.evaluate(async (marker) => {
    const records = await new Promise((resolve, reject) => {
      const open = indexedDB.open('plantcare-web');
      open.onerror = () => reject(open.error);
      open.onsuccess = () => {
        const db = open.result;
        const request = db.transaction('plants').objectStore('plants').getAll();
        request.onsuccess = () => resolve(request.result);
        request.onerror = () => reject(request.error);
        db.close();
      };
    });
    return Promise.all(
      records.map(async ({ photo, ...fields }) => {
        if (!(photo instanceof ArrayBuffer)) throw Error('Expected JPEG bytes');
        if (new TextDecoder().decode(photo).includes(marker))
          throw Error('Original metadata reached storage');
        const digest = await crypto.subtle.digest('SHA-256', photo);
        return { ...fields, hash: Array.from(new Uint8Array(digest)) };
      }),
    );
  }, marker);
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
      // Intercept every API request, including on the second page.
      serviceWorkers: 'block',
    });
    await signIn(context, base, testId);
    const calls = [];
    const errors = [];
    let rejectFirst = true;
    await context.route('**/*', async (route) => {
      const req = route.request();
      const { origin, pathname } = new URL(req.url());
      if (origin !== base.origin) return route.abort();
      // signIn answers for the shared garden.
      if (pathname.startsWith('/api/garden')) return route.fallback();
      if (!pathname.startsWith('/api/')) return route.continue();
      try {
        assert.ok(['/api/identify', '/api/diagnose'].includes(pathname));
        assert.equal(req.method(), 'POST');
        assert.equal(req.headers()['x-device-id'], 'web-pilot');
        const data = req.postDataBuffer();
        assert.ok(
          data && data.length && !data.includes(marker) && !data.includes('garden-original.jpg'),
        );
        const upload = await new Response(data, {
          headers: { 'Content-Type': req.headers()['content-type'] },
        }).formData();
        // Only a check on a saved plant adds its watering details, and never its name.
        const savedPlant = pathname === '/api/diagnose' && !calls.includes('/api/diagnose');
        assert.deepEqual([...upload.keys()], savedPlant ? ['image', 'care'] : ['image']);
        if (savedPlant)
          assert.deepEqual(JSON.parse(upload.get('care')), {
            species_slug: 'monstera_deliciosa',
            indoor: true,
            interval_days: 7,
            watered_days_ago: [],
            next_care_in_days: 0,
            soil_check: null,
          });
        assert.equal(upload.get('image').name, 'plant.jpg');
        assert.equal(upload.get('image').type, 'image/jpeg');
        calls.push(pathname);
        if (rejectFirst) {
          rejectFirst = false;
          return route.fulfill({ status: 429, json: { ok: false, kind: 'rate_limited' } });
        }
        const result =
          pathname === '/api/identify'
            ? { species_slug: 'pothos', species_label: 'Pothos' }
            : {
                disease_slug: 'mites',
                disease_label: 'Spider mites',
                severity: 'low',
                fix_steps: ['Inspect the undersides of leaves.'],
              };
        return route.fulfill({
          json: {
            ok: true,
            kind: 'success',
            data: {
              source: 'free',
              confidence: 89,
              latency_ms: 3,
              alternatives: [],
              ...result,
            },
          },
        });
      } catch (error) {
        errors.push(error);
        await route.abort();
      }
    });

    async function visit(hash) {
      const page = await context.newPage();
      page.setDefaultTimeout(6000);
      page.on('pageerror', (error) => errors.push(error));
      await page.goto(base.origin + '/' + hash);
      return page;
    }
    const first = await visit('#/add');
    const photo = await fixture(first);
    const widget = first.locator('#photos');
    const match = first.locator('#match');
    const identify = () => species.selectOption({ label: 'Identify from photo' });
    const button = (host, name) => host.getByRole('button', { name, exact: true });
    const name = 'Greenhouse test';
    await first.locator('#name').fill(name);
    const species = first.locator('#species');
    await identify();
    await match.getByText(/Add a photo above first/).waitFor();
    assert.equal(await species.inputValue(), '');
    assert.equal(await first.getByText(/OpenRouter/i).count(), 0);
    assert.equal(calls.length, 0);
    await species.selectOption('snake_plant');
    await widget.locator('input[type=file]:not([capture])').setInputFiles(photo);
    await widget.locator('img').waitFor();
    const size = await widget.locator('img').evaluate(async (img) => {
      await img.decode();
      return [img.naturalWidth, img.naturalHeight];
    });
    assert.deepEqual(size, [1024, 576]);
    // Adding a photo sends nothing until the person asks.
    await first.waitForTimeout(300);
    assert.equal(calls.length, 0);
    await identify();
    await match.getByText(/Photo limit reached/).waitFor();
    assert.equal(calls.length, 1);
    assert.equal(await first.locator('#name').inputValue(), name);
    assert.equal(await species.inputValue(), 'snake_plant');
    await identify();
    await match.getByText(/89% confidence/).waitFor();
    assert.equal(await species.inputValue(), 'pothos');
    await button(widget, 'Remove').click();
    assert.equal(await species.inputValue(), '');
    assert.equal(await match.locator('.pc-finding').textContent(), '');
    await widget.locator('input[capture]').setInputFiles(photo);
    await widget.locator('img').waitFor();
    await identify();
    await first.waitForFunction(() => document.querySelector('#species').value === 'pothos');
    await first.getByText(/Usually every 10 days/).waitFor();
    // A new photo never replaces a manual choice.
    await species.selectOption('snake_plant');
    await widget.locator('input[type=file]:not([capture])').setInputFiles(photo);
    await first.waitForTimeout(300);
    assert.equal(await species.inputValue(), 'snake_plant');
    await first.locator('#species').selectOption('monstera_deliciosa');
    await button(first, 'Save plant').click();
    await first.waitForURL(/#\/plant\/[a-z0-9-]+$/i);
    const hash = new URL(first.url()).hash;
    await first.close();

    const reopened = await visit(hash);
    await reopened.getByText(name, { exact: true }).first().waitFor();
    assert.deepEqual(
      await reopened.locator('.portrait img').evaluate(async (img) => {
        await img.decode();
        return [img.naturalWidth, img.naturalHeight];
      }),
      size,
    );
    const saved = await snapshot(reopened);
    assert.equal(saved.length, 1);
    assert.equal(saved[0].name, name);
    assert.equal(saved[0].species, 'monstera_deliciosa');
    assert.equal(saved[0].waterings.length, 0);
    assert.equal(saved[0].interval, null);
    await reopened.getByRole('link', { name: /Check plant health/i }).click();
    await reopened.waitForURL(/#\/check\/[a-z0-9-]+$/i);
    for (const quick of [false, true]) {
      if (quick) {
        await reopened.getByRole('link', { name: /My garden/i }).click();
        await reopened.getByRole('link', { name: /Quick plant check/i }).click();
        await reopened.waitForURL(/#\/check$/);
      }
      const diagnosis = reopened.locator('.pc-photo');
      await diagnosis.locator('input[capture]').setInputFiles(photo);
      await button(diagnosis, 'Check plant health').click();
      await diagnosis.getByText(/Possible cause · Spider mites/).waitFor();
      await diagnosis.getByText('Inspect the undersides of leaves.').waitFor();
      assert.deepEqual(await snapshot(reopened), saved);
      await button(diagnosis, 'Done').click();
      await diagnosis.waitFor({ state: 'detached' });
    }
    // Editing: keep, replace and remove the photo. None of it reaches the photo service.
    await reopened.getByText(name, { exact: true }).first().click();
    const openEdit = () => reopened.getByRole('link', { name: 'Edit ' + name }).click();
    const picker = reopened.locator('.pc-photo');
    const saveEdit = async () => {
      await reopened.click('#save');
      await reopened.locator('.portrait').waitFor();
    };
    await openEdit();
    await picker.locator('img').evaluate((img) => img.decode());
    await saveEdit();
    assert.deepEqual(await snapshot(reopened), saved);
    await openEdit();
    await button(picker, 'Remove').click();
    await reopened.getByRole('link', { name: 'Cancel' }).click();
    assert.deepEqual(await snapshot(reopened), saved);
    await openEdit();
    await picker.locator('input:not([capture])').setInputFiles({
      name: 'notes.txt', mimeType: 'text/plain', buffer: Buffer.from('not a photo'),
    });
    await picker.getByText(/Your previous photo is still selected/).waitFor();
    // A different picture, still with the metadata marker that snapshot() rejects.
    const square = await reopened.evaluate(() => {
      const canvas = document.createElement('canvas');
      canvas.width = canvas.height = 1200;
      canvas.getContext('2d').fillRect(0, 0, 600, 1200);
      return canvas.toDataURL('image/jpeg').split(',')[1];
    });
    const jpeg = Buffer.from(square, 'base64');
    await picker.locator('input[capture]').setInputFiles({
      ...photo,
      buffer: Buffer.concat([
        jpeg.subarray(0, 2),
        Buffer.from([255, 254, 0, marker.length + 2]),
        Buffer.from(marker),
        jpeg.subarray(2),
      ]),
    });
    await reopened.waitForFunction(() => document.querySelector('.pc-photo img').naturalHeight === 1024);
    assert.equal(await button(picker, 'Check plant health').count(), 0);
    if (process.env.SCREEN_DIR)
      await reopened.screenshot({ path: process.env.SCREEN_DIR + '/edit-photo.png', fullPage: true });
    await saveEdit();
    await reopened.reload();
    assert.deepEqual(
      await reopened.locator('.portrait img').evaluate(async (img) => {
        await img.decode();
        return [img.naturalWidth, img.naturalHeight];
      }),
      [1024, 1024],
    );
    const [replaced] = await snapshot(reopened);
    assert.notDeepEqual(replaced.hash, saved[0].hash);
    assert.deepEqual({ ...replaced, hash: saved[0].hash }, saved[0]);
    await openEdit();
    await button(picker, 'Remove').click();
    await saveEdit();
    await reopened.reload();
    await reopened.locator('.portrait img.specimen').waitFor();
    assert.deepEqual(calls, [...Array(3).fill('/api/identify'), '/api/diagnose', '/api/diagnose']);
    assert.deepEqual(errors, []);
    console.log(
      'PASS · resized and sanitized upload, quota recovery, identification on request, correction, reopen, saved and quick diagnosis',
    );
  } finally {
    await browser.close();
  }
}

run().catch((error) => {
  console.error(error);
  process.exitCode = 1;
});
