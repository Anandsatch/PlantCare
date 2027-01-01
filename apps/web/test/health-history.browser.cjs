// NODE_PATH=<Playwright node_modules> node apps/web/test/health-history.browser.cjs
// Start the private pilot Worker locally first. This test never calls a provider.
const assert = require('node:assert/strict');
const { chromium, webkit } = require('playwright');
const { signIn } = require('./sign-in.cjs');

const testId = process.env.PLANTCARE_TEST_ID;
assert.ok(testId, 'Run the preview and tests with the same PLANTCARE_TEST_ID.');
const base = new URL(process.env.BASE_URL || 'http://127.0.0.1:8794');
assert.equal(base.hostname, '127.0.0.1');
const DAY = 86_400_000;
const hostile = '<img src=x onerror="window.hacked=1"> & "quotes"';
const mites = {
  disease_slug: 'mites',
  disease_label: 'Spider mites',
  fix_steps: ['Inspect the undersides of leaves.', 'Rinse the leaves ' + hostile],
};
const healthy = { disease_slug: 'healthy', disease_label: 'Healthy', fix_steps: [] };

async function run() {
  const browser =
    process.env.ENGINE === 'webkit'
      ? await webkit.launch()
      : await chromium.launch({ channel: 'chrome', headless: true });
  try {
    const context = await browser.newContext({
      viewport: { width: 390, height: 844 },
      hasTouch: true,
      timezoneId: 'America/New_York',
      serviceWorkers: 'block',
    });
    await signIn(context, base, testId);
    const errors = [];
    // What the photo service answers next. A number is an error status.
    let reply = mites;
    await context.route('**/*', async (route) => {
      const { origin, pathname } = new URL(route.request().url());
      if (origin !== base.origin) return route.abort();
      // signIn answers for the shared garden.
      if (pathname.startsWith('/api/garden')) return route.fallback();
      if (!pathname.startsWith('/api/')) return route.continue();
      assert.equal(pathname, '/api/diagnose');
      if (typeof reply === 'number') return route.fulfill({ status: reply, json: { ok: false } });
      return route.fulfill({
        json: {
          ok: true,
          kind: 'success',
          data: { source: 'free', confidence: 89, latency_ms: 3, alternatives: [], severity: 'low', ...reply },
        },
      });
    });
    const visit = async (hash) => {
      const page = await context.newPage();
      page.setDefaultTimeout(6000);
      page.on('pageerror', (error) => errors.push(error));
      await page.goto(base.origin + '/' + hash);
      await page.locator('h1').waitFor();
      return page;
    };
    const take = async (page, name) => {
      await page.evaluate(() => document.fonts.ready);
      assert.ok(
        await page.evaluate(() => document.body.scrollWidth <= innerWidth),
        name + ' has horizontal overflow',
      );
      if (process.env.SCREEN_DIR)
        await page.screenshot({ path: process.env.SCREEN_DIR + '/' + name + '.png', fullPage: true });
    };
    /** Read, write or remove the saved plant directly. The photo comes back as its byte count. */
    const stored = (page, action = 'read', value) =>
      page.evaluate(
        ([action, value]) =>
          new Promise((resolve, reject) => {
            const open = indexedDB.open('plantcare-web', 1);
            open.onsuccess = () => {
              const tx = open.result.transaction('plants', 'readwrite');
              const store = tx.objectStore('plants');
              let plant;
              if (action === 'put') store.put({ ...value, photo: new Uint8Array(value.photo).buffer });
              if (action === 'delete') store.delete(value);
              store.getAll().onsuccess = (event) => {
                plant = event.target.result[0];
              };
              tx.oncomplete = () => {
                open.result.close();
                resolve(plant && { ...plant, photo: [...new Uint8Array(plant.photo)] });
              };
              tx.onabort = () => reject(tx.error);
            };
          }),
        [action, value],
      );
    const button = (host, name) => host.getByRole('button', { name, exact: true });
    const keep = (page) => page.getByRole('button', { name: /Save this result|Result saved/ });
    let photo;
    /** Choose a photo and run a check. Resolves when the text shows. */
    const examine = async (page, answer, text) => {
      reply = answer;
      await page.locator('input[capture]').setInputFiles(photo);
      await button(page, 'Check plant health').click();
      await page.locator('.pc-finding').getByText(text).waitFor();
    };

    let page = await visit('');
    photo = {
      name: 'plant.jpg',
      mimeType: 'image/jpeg',
      buffer: Buffer.from(
        await page.evaluate(() => {
          const canvas = document.createElement('canvas');
          canvas.width = canvas.height = 400;
          const ctx = canvas.getContext('2d');
          ctx.fillStyle = '#7d9a6b';
          ctx.fillRect(0, 0, 400, 400);
          return canvas.toDataURL('image/jpeg').split(',')[1];
        }),
        'base64',
      ),
    };
    const now = Date.now();
    const plant = {
      id: 'fern',
      name: 'Fern & Fig',
      species: 'pothos',
      label: 'Pothos',
      indoor: true,
      interval: 9,
      waterings: [now - 5 * DAY, now - 3 * DAY],
      soilCheck: { feel: 'damp', at: now - DAY },
      photo: [...photo.buffer],
    };
    await stored(page, 'put', plant);

    // The quick check has nowhere to save.
    await page.goto(base.origin + '/#/check');
    await page.getByText('This check won’t change your garden.').waitFor();
    await examine(page, mites, 'Possible cause · Spider mites');
    assert.equal(await keep(page).count(), 0);

    await page.goto(base.origin + '/#/plant/fern');
    await page.locator('#verdict').waitFor();
    assert.equal(await page.getByText('Health checks').count(), 0);
    await take(page, 'plant-without-checks');
    await page.getByRole('link', { name: /Check plant health/ }).click();
    await page.getByText('If it shows a clear watering problem, PlantCare saves the result').waitFor();
    assert.equal(await page.getByText('won’t change your garden').count(), 0);

    // Unclear and failed results can't be saved.
    await examine(page, { ...mites, confidence: 55 }, 'The signs are unclear');
    assert.equal(await keep(page).count(), 0);
    await take(page, 'check-unclear');
    await examine(page, { ...mites, disease_slug: 'unknown' }, 'I can’t tell from this photo');
    assert.equal(await keep(page).count(), 0);
    await examine(page, 500, 'Photo analysis is unavailable');
    assert.equal(await keep(page).count(), 0);

    // A failed save keeps the result and can be tried again.
    await examine(page, mites, 'Possible cause · Spider mites');
    await page.getByText('This saves the text, not the photo.').waitFor();
    assert.ok((await keep(page).boundingBox()).height >= 44);
    await take(page, 'check-result');
    await page.evaluate(() => {
      const put = IDBObjectStore.prototype.put;
      IDBObjectStore.prototype.put = function (value) {
        IDBObjectStore.prototype.put = put;
        const request = put.call(this, value);
        this.transaction.abort();
        return request;
      };
    });
    await keep(page).click();
    await page.getByText('Couldn’t save this result. Check storage space and try again.').waitFor();
    await page.getByText('Possible cause · Spider mites').waitFor();
    assert.equal(await keep(page).textContent(), 'Save this result');
    await take(page, 'check-save-failed');
    assert.deepEqual(await stored(page), plant);

    // A watering logged in another tab meanwhile stays. A double tap saves once.
    const other = await visit('#/plant/fern');
    await other.locator('#water').click();
    await other.getByText('Watering saved.').waitFor();
    const watered = await stored(page);
    assert.equal(watered.waterings.length, 3);
    await keep(page).evaluate((node) => {
      node.click();
      node.click();
    });
    await page.getByText('Saved to this plant’s page, without the photo.').waitFor();
    assert.equal(await keep(page).textContent(), 'Result saved');
    assert.ok(await keep(page).isDisabled());
    await take(page, 'check-saved');
    const one = await stored(page);
    const { checks, ...rest } = one;
    assert.deepEqual(rest, watered);
    assert.equal(checks.length, 1);
    assert.deepEqual(checks[0], {
      at: checks[0].at,
      heading: 'Possible cause · Spider mites',
      detail: '89% confidence · Confirm the signs before treating.',
      steps: mites.fix_steps,
    });
    assert.ok(checks[0].at >= now && checks[0].at <= Date.now());

    // A second check on the same page gets its own button.
    await examine(page, healthy, 'No obvious problems');
    assert.equal(await keep(page).textContent(), 'Save this result');
    await keep(page).click();
    await page.getByText(/^Saved to this plant/).waitFor();
    const two = await stored(page);
    assert.equal(two.checks.length, 2);
    assert.deepEqual(Object.keys(two.checks[1]).sort(), ['at', 'detail', 'heading']);
    assert.deepEqual({ ...two, checks }, one);

    // Give the checks distinct dates, stored out of order, with hostile text in every field.
    const at = [now - 40 * DAY, now - 2 * DAY, now - 90 * DAY];
    const seeded = {
      ...two,
      checks: [
        { ...two.checks[0], at: at[0] },
        { ...two.checks[1], at: at[1] },
        { at: at[2], heading: hostile, detail: hostile, steps: [hostile] },
      ],
    };
    await stored(page, 'put', seeded);
    const { checks: _, ...untouched } = seeded;
    const label = (time) =>
      page.evaluate(
        (time) => new Date(time).toLocaleString('en-US', { dateStyle: 'medium', timeStyle: 'short' }),
        time,
      );
    const dates = [];
    for (const time of at) dates.push(await label(time));
    await button(page, 'Done').click();
    await page.locator('#checks h2').waitFor();
    await page.reload();
    const list = page.locator('#checks');
    const older = list.locator('details');
    const visible = list.locator('article:visible');
    assert.equal(await visible.count(), 1);
    assert.equal(await visible.locator('h3').textContent(), dates[1]);
    await take(page, 'plant-checks');
    await older.locator('summary').click();
    assert.deepEqual(await list.locator('h3').allTextContents(), [dates[1], dates[0], dates[2]]);
    await list.locator('strong').getByText(hostile, { exact: true }).waitFor();
    assert.equal(await list.locator('p').getByText(hostile, { exact: true }).count(), 1);
    await list.locator('li').getByText(hostile, { exact: true }).waitFor();
    await list.locator('li').getByText('Rinse the leaves ' + hostile).waitFor();
    assert.equal(await list.locator('img').count(), 0);
    assert.equal(await page.evaluate(() => window.hacked), undefined);
    await take(page, 'plant-checks-older');

    // Delete an older one. Nothing happens before the confirmation, nor on a double tap.
    const ask = (date) => button(list, 'Delete health check from ' + date);
    assert.ok((await ask(dates[0]).boundingBox()).height >= 44);
    await ask(dates[0]).click();
    const question = list.getByText('Delete the health check from ' + dates[0] + '? You can’t undo this.');
    await question.waitFor();
    assert.ok(await question.evaluate((node) => node === document.activeElement));
    assert.ok(await button(list, 'Delete check').isDisabled());
    await take(page, 'delete-confirm');
    await button(list, 'Keep it').click();
    assert.ok(await ask(dates[0]).evaluate((node) => node === document.activeElement));
    assert.deepEqual(await stored(page), seeded);
    await page.keyboard.press('Enter');
    await question.waitFor();
    // A failed delete says so and keeps the check.
    await page.evaluate(() => {
      const put = IDBObjectStore.prototype.put;
      IDBObjectStore.prototype.put = function (value) {
        IDBObjectStore.prototype.put = put;
        const request = put.call(this, value);
        this.transaction.abort();
        return request;
      };
    });
    await button(list, 'Delete check').click();
    await list.getByText('Couldn’t delete this health check. Try again.').waitFor();
    assert.deepEqual(await stored(page), seeded);
    await button(list, 'Delete check').click();
    await question.waitFor({ state: 'detached' });
    assert.ok(await older.evaluate((node) => node.open));
    assert.ok(await list.locator('h2').evaluate((node) => node === document.activeElement));
    assert.deepEqual(await stored(page), { ...untouched, checks: [seeded.checks[1], seeded.checks[2]] });

    // Delete the newest, with a watering logged in another tab meanwhile.
    const rewatered = { ...untouched, waterings: [now - 5 * DAY, now - 3 * DAY, now - 2 * 3_600_000] };
    await stored(other, 'put', { ...rewatered, checks: [seeded.checks[1], seeded.checks[2]] });
    await ask(dates[1]).click();
    await button(list, 'Delete check').click();
    await list.getByText(dates[1]).first().waitFor({ state: 'detached' });
    assert.deepEqual(await list.locator('h3').allTextContents(), [dates[2]]);
    assert.equal(await older.count(), 0);
    assert.deepEqual(await stored(page), { ...rewatered, checks: [seeded.checks[2]] });
    await ask(dates[2]).click();
    await button(list, 'Delete check').click();
    await list.locator('article').waitFor({ state: 'detached' });
    assert.equal(await list.textContent(), '');
    assert.ok(await page.locator('a.check').evaluate((node) => node === document.activeElement));
    await page.reload();
    await page.locator('#verdict').waitFor();
    assert.equal(await page.getByText('Health checks').count(), 0);
    assert.deepEqual(await stored(page), { ...rewatered, checks: [] });

    // Narrow and dark, with long names and unbroken text.
    const long = 'Wolfeschlegelsteinhausenbergerdorff'.repeat(2).slice(0, 64);
    await stored(page, 'put', {
      ...rewatered,
      name: long,
      checks: [
        { ...seeded.checks[0], heading: 'Possible cause · ' + long, steps: [long + long] },
        seeded.checks[1],
      ],
    });
    await page.setViewportSize({ width: 320, height: 640 });
    await page.emulateMedia({ colorScheme: 'dark' });
    await page.reload();
    await older.locator('summary').click();
    await ask(dates[0]).click();
    await page.waitForTimeout(600);
    await take(page, 'plant-checks-narrow-dark');

    // The plant is removed in another tab while its result is on screen.
    await page.goto(base.origin + '/#/check/fern');
    await examine(page, mites, 'Possible cause · Spider mites');
    await stored(other, 'delete', 'fern');
    await keep(page).click();
    await page
      .getByText('This plant is no longer in your garden, so the result can’t be saved.')
      .waitFor();
    await page.getByText('Possible cause · Spider mites').waitFor();
    assert.equal(await stored(page), undefined);
    await take(page, 'check-plant-removed-narrow-dark');

    assert.deepEqual(errors, []);
    console.log(
      'PASS · save once, reload, second check, failed save, delete newest and older, waterings kept, hostile text',
    );
  } finally {
    await browser.close();
  }
}

run().catch((error) => {
  console.error(error);
  process.exitCode = 1;
});
