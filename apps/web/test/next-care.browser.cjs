// Run against the local pilot Worker with an isolated browser profile.
const assert = require('node:assert/strict');
const { chromium, webkit } = require('playwright');
const testId = process.env.PLANTCARE_TEST_ID;
assert.ok(testId, 'Run the preview and tests with the same PLANTCARE_TEST_ID.');
const base = new URL(process.env.BASE_URL || 'http://127.0.0.1:8794');
assert.equal(base.hostname, '127.0.0.1');

async function run() {
  const synthetic = { username: 'garden', password: 'local-only-' + testId, origin: base.origin };
  const browser =
    process.env.ENGINE === 'webkit'
      ? await webkit.launch()
      : await chromium.launch({ channel: 'chrome' });
  try {
    const context = await browser.newContext({
      httpCredentials: synthetic,
      viewport: { width: 390, height: 844 },
      hasTouch: true,
      isMobile: true,
      timezoneId: 'America/New_York',
      colorScheme: 'light',
      serviceWorkers: 'block',
    });
    await context.clock.setFixedTime(new Date('2026-12-24T09:00:00-05:00'));
    const errors = [];
    const page = await context.newPage();
    page.setDefaultTimeout(6500);
    page.on('pageerror', (e) => errors.push(e));
    const take = async (name) => {
      await page.evaluate(() => document.fonts.ready);
      assert.ok(
        await page.evaluate(() => document.body.scrollWidth <= innerWidth),
        name + ' has horizontal overflow',
      );
      if (process.env.SCREEN_DIR)
        await page.screenshot({ path: process.env.SCREEN_DIR + '/' + name + '.png', fullPage: true });
    };
    await page.goto(base.origin);
    await page.getByRole('heading', { name: 'My garden' }).waitFor();
    const long = 'Bartholomew the extraordinarily long-named windowsill pothos';
    await page.evaluate(
      (long) =>
        new Promise((resolve) => {
          const DAY = 86400000;
          const open = indexedDB.open('plantcare-web', 1);
          open.onsuccess = () => {
            const tx = open.result.transaction('plants', 'readwrite');
            const add = (id, name, ago, more = {}) =>
              tx.objectStore('plants').put({
                id,
                name,
                species: 'pothos',
                label: 'Pothos',
                indoor: true,
                interval: null,
                photo: null,
                waterings: ago === null ? [] : [Date.now() - ago * DAY],
                ...more,
              });
            add('set', long, 1);
            add('soon', 'Basil', 4);
            add('outside', 'Olive', 1, { indoor: false });
            add('short', 'Mint', 0, { interval: 1 });
            add('damp', 'Fig', 3, { soilCheck: { feel: 'damp', at: Date.now() - DAY } });
            add('rest', 'Aloe', 0, { species: 'aloe_vera', label: 'Aloe vera' });
            add('check', 'Alba', 6);
            add('thirsty', 'Zed', 12);
            add('new', 'Nettle', null);
            tx.oncomplete = () => {
              open.result.close();
              resolve();
            };
          };
        }),
      long,
    );
    await page.reload();
    const line = (name) => page.locator('.row', { hasText: name }).locator('.next');
    const expected = {
      [long]: 'Check the soil Dec 28',
      Basil: 'Check the soil tomorrow',
      Olive: 'Check the soil around Dec 28',
      Mint: 'Check the soil later today',
      Fig: 'Check the soil Dec 26',
      Aloe: 'Check the soil Jan 3',
      Alba: 'Water due Dec 28',
      Zed: '',
      Nettle: '',
    };
    await line(long).getByText('Check the soil Dec 28').waitFor();
    for (const [name, text] of Object.entries(expected))
      assert.equal(await line(name).textContent(), text, name);
    await take('garden');
    await page.emulateMedia({ colorScheme: 'dark' });
    await take('garden-dark');
    await page.setViewportSize({ width: 320, height: 700 });
    await take('garden-320-dark');
    await page.emulateMedia({ colorScheme: 'light' });
    await take('garden-320');
    await page.setViewportSize({ width: 390, height: 844 });

    const next = page.locator('#next');
    const show = async (id) => {
      await page.goto(base.origin + '/#/plant/' + id);
      await page.locator('#advice').getByText(/./).waitFor();
    };
    for (const [id, text] of [
      ['set', 'Check the soil Dec 28.'],
      ['outside', 'Check the soil around Dec 28.'],
      ['short', 'Check the soil later today.'],
      ['check', 'Water due Dec 28.'],
      // The advice already gives these dates, or there is none to give.
      ['damp', ''],
      ['rest', ''],
      ['thirsty', ''],
      ['new', ''],
    ]) {
      await show(id);
      assert.equal(await next.textContent(), text, id);
      if (id === 'outside') await take('plant-outside');
      if (id === 'damp') await take('plant-soil-check');
    }
    await show('set');
    await take('plant');
    await page.emulateMedia({ colorScheme: 'dark' });
    await page.setViewportSize({ width: 320, height: 700 });
    await take('plant-320-dark');
    // Watering a plant that was due says what comes next.
    await show('thirsty');
    await page.getByRole('button', { name: 'I watered it' }).click();
    await next.getByText('Check the soil Dec 29.').waitFor();
    assert.deepEqual(errors, []);
    console.log('next-care browser checks passed');
  } finally {
    await browser.close();
  }
}
run().catch((error) => {
  console.error(error);
  process.exit(1);
});
