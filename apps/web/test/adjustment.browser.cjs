// NODE_PATH=<Playwright node_modules> node apps/web/test/adjustment.browser.cjs
// Start the private pilot Worker locally first. This test never calls a provider.
const assert = require('node:assert/strict');
const { chromium, webkit } = require('playwright');
const { signIn } = require('./sign-in.cjs');

const testId = process.env.PLANTCARE_TEST_ID;
assert.ok(testId, 'Run the preview and tests with the same PLANTCARE_TEST_ID.');
const base = new URL(process.env.BASE_URL || 'http://127.0.0.1:8794');
assert.equal(base.hostname, '127.0.0.1');
const DAY = 86_400_000;
const over = { disease_slug: 'overwatering', disease_label: 'Overwatering', fix_steps: ['Do not water while it is wet.'], next_soil_check_days: 6 };
const under = { disease_slug: 'underwatering', disease_label: 'Underwatering', fix_steps: ['Feel the soil.'], next_soil_check_days: 0 };

async function run() {
  const browser =
    process.env.ENGINE === 'webkit' ? await webkit.launch() : await chromium.launch({ channel: 'chrome', headless: true });
  try {
    const context = await browser.newContext({
      viewport: { width: 390, height: 844 },
      hasTouch: true,
      timezoneId: 'America/New_York',
      serviceWorkers: 'block',
    });
    await signIn(context, base, testId);
    const errors = [];
    let reply = over;
    let sent = '';
    await context.route('**/*', async (route) => {
      const { origin, pathname } = new URL(route.request().url());
      if (origin !== base.origin) return route.abort();
      // signIn answers for the shared garden.
      if (pathname.startsWith('/api/garden')) return route.fallback();
      if (!pathname.startsWith('/api/')) return route.continue();
      assert.equal(pathname, '/api/diagnose');
      sent = route.request().postDataBuffer()?.toString('latin1') ?? '';
      return route.fulfill({
        json: { ok: true, kind: 'success', data: { source: 'free', confidence: 89, latency_ms: 3, alternatives: [], severity: 'low', ...reply } },
      });
    });
    const page = await context.newPage();
    page.setDefaultTimeout(6000);
    page.on('pageerror', (error) => errors.push(error));
    await page.goto(base.origin + '/');
    await page.locator('h1').waitFor();
    const stored = (value) =>
      page.evaluate(
        (value) =>
          new Promise((resolve, reject) => {
            const open = indexedDB.open('plantcare-web', 1);
            open.onsuccess = () => {
              const tx = open.result.transaction('plants', 'readwrite');
              const store = tx.objectStore('plants');
              if (value) store.put(value);
              let plant;
              store.get('fern').onsuccess = (event) => (plant = event.target.result);
              tx.oncomplete = () => (open.result.close(), resolve(plant));
              tx.onabort = () => reject(tx.error);
            };
          }),
        value,
      );
    const take = async (name) => {
      await page.evaluate(() => document.fonts.ready);
      assert.ok(await page.evaluate(() => document.body.scrollWidth <= innerWidth), name + ' has horizontal overflow');
      if (process.env.SCREEN_DIR) await page.screenshot({ path: process.env.SCREEN_DIR + '/' + name + '.png', fullPage: true });
    };
    const button = (name) => page.getByRole('button', { name, exact: true });
    const open = async (hash, plant) => {
      if (plant) await stored(plant);
      await page.goto(base.origin + '/#/');
      await page.goto(base.origin + '/#' + hash);
      await page.reload();
      await page.locator('h1').waitFor();
    };
    const photo = {
      name: 'plant.jpg',
      mimeType: 'image/jpeg',
      buffer: Buffer.from(
        await page.evaluate(() => {
          const canvas = document.createElement('canvas');
          canvas.width = canvas.height = 300;
          canvas.getContext('2d').fillRect(0, 0, 300, 300);
          return canvas.toDataURL('image/jpeg').split(',')[1];
        }),
        'base64',
      ),
    };
    const examine = async (answer) => {
      reply = answer;
      await page.locator('input[capture]').setInputFiles(photo);
      await button('Check plant health').click();
      await page.locator('.pc-finding h3').waitFor();
    };
    const day = (n) => {
      const d = new Date(Date.now() + n * DAY);
      return d.toLocaleDateString('en-US', { month: 'short', day: 'numeric', timeZone: 'America/New_York' });
    };
    const now = Date.now();
    const plant = {
      id: 'fern', name: 'Fern', species: 'pothos', label: 'Pothos', indoor: true, interval: 10,
      waterings: [now - 4 * DAY, now - 2 * DAY], photo: null,
    };

    // A quick check has no plant, so it sends only the photo and changes nothing.
    await open('/check', plant);
    await examine(over);
    assert.ok(!sent.includes('name="care"'));
    assert.equal(await button('Switch back').count(), 0);
    assert.deepEqual(await stored(), plant);

    // Overwatering: saved at once, with the watering details sent and the date moved.
    await open('/check/fern');
    await page.locator('input[capture]').setInputFiles(photo);
    await page.getByText('Its name doesn’t.').waitFor();
    await examine(over);
    await page.getByText('Next soil check moved from ' + day(3) + ' to ' + day(6) + ' after signs of overwatering.').waitFor();
    await page.getByText('This replaces your own schedule until you check the soil or water.').waitFor();
    assert.ok(sent.includes('name="care"') && sent.includes('"watered_days_ago":[2,4]') && !sent.includes('Fern'));
    assert.equal(await button('Save this result').count(), 0);
    assert.ok((await button('Switch back').boundingBox()).height >= 44);
    await take('adjust-moved');
    let saved = await stored();
    assert.equal(saved.adjustment.cause, 'overwatering');
    assert.equal(saved.interval, 10);
    assert.deepEqual(saved.waterings, plant.waterings);
    assert.equal(saved.checks.length, 1);

    // It is still there after reopening, in the list and on the plant.
    await open('/');
    await page.getByText('Check the soil ' + day(6)).waitFor();
    await take('adjust-list');
    await open('/plant/fern');
    await page.getByText('Don’t water yet. Check the soil on ' + day(6) + '.').waitFor();
    await take('adjust-plant');
    await button('Switch back to my schedule').click();
    await page.getByText('Your schedule: every 10 days.').waitFor();
    assert.equal(await button('Switch back to my schedule').isVisible(), false);
    saved = await stored();
    assert.equal(saved.adjustment, undefined);
    assert.equal(saved.checks.length, 1);

    // Switching back right after the check.
    await open('/check/fern', plant);
    await examine(over);
    await button('Switch back').click();
    await page.getByText('Switched back.').waitFor();
    assert.equal((await stored()).adjustment, undefined);

    // Not if another tab has saved a newer result meanwhile.
    await open('/check/fern', plant);
    await examine(over);
    await button('Switch back').waitFor();
    const newer = { cause: 'underwatering', at: Date.now(), until: Date.now() };
    await stored({ ...(await stored()), adjustment: newer });
    await button('Switch back').click();
    await page.getByText('This plant has changed since this check').waitFor();
    assert.deepEqual((await stored()).adjustment, newer);

    // Underwatering asks for a soil check today, and answering it ends the change.
    await open('/check/fern', plant);
    await examine(under);
    await page.getByText('Next soil check moved from ' + day(3) + ' to today after signs of underwatering.').waitFor();
    await open('/plant/fern');
    await page.getByText('Check the soil before you water.').waitFor();
    await page.locator('#verdict button.chip').click();
    await page.locator('#soil [data-feel="damp"]').click();
    await page.getByText('You found damp soil').waitFor();
    assert.equal(await button('Switch back to my schedule').isVisible(), false);

    // A recent soil check that disagrees keeps the dates and asks again.
    const damp = { ...plant, soilCheck: { feel: 'damp', at: now - DAY } };
    await open('/check/fern', damp);
    await examine(under);
    await page.getByText('You found damp soil on ' + day(-1) + ', which doesn’t fit this result.').waitFor();
    await take('adjust-disagrees');
    assert.equal((await stored()).adjustment, undefined);
    assert.deepEqual((await stored()).soilCheck, damp.soilCheck);
    await page.locator('.pc-finding [data-feel="wet"]').click();
    await page.getByText('You found wet soil').waitFor();
    assert.equal((await stored()).soilCheck.feel, 'wet');

    // No date from the service, or a plant that already needs water: the result only.
    await open('/check/fern', plant);
    await examine({ ...over, next_soil_check_days: undefined });
    await page.getByText('Your dates haven’t changed.').waitFor();
    assert.equal((await stored()).checks.length, 1);
    await open('/check/fern', { ...plant, waterings: [now - 20 * DAY] });
    await examine(under);
    await page.getByText('This plant already needs water today').waitFor();

    // Other problems keep the Save button.
    await open('/check/fern', plant);
    await examine({ disease_slug: 'spider_mites', disease_label: 'Spider mites', fix_steps: ['Rinse.'] });
    await button('Save this result').waitFor();
    assert.deepEqual(await stored(), plant);

    // A failed save changes nothing and can be tried again.
    await page.evaluate(() => {
      const put = IDBObjectStore.prototype.put;
      IDBObjectStore.prototype.put = function (value) {
        IDBObjectStore.prototype.put = put;
        const request = put.call(this, value);
        this.transaction.abort();
        return request;
      };
    });
    await button('Retake').waitFor();
    await examine(over);
    await page.getByText('Couldn’t save this result, so your dates haven’t changed.').waitFor();
    assert.deepEqual(await stored(), plant);
    await button('Try again').click();
    await page.getByText('Next soil check moved').waitFor();
    assert.equal((await stored()).checks.length, 1);

    assert.deepEqual(errors, []);
    console.log('Health check dates passed in ' + (process.env.ENGINE || 'chrome'));
  } finally {
    await browser.close();
  }
}
run().catch((error) => {
  console.error(error);
  process.exit(1);
});
