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
    const page = await context.newPage();
    page.setDefaultTimeout(6500);
    const errors = [];
    page.on('pageerror', (e) => errors.push(e));
    page.on('dialog', () => errors.push(new Error('A browser dialog opened')));
    const take = async (name) => {
      await page.evaluate(() => document.fonts.ready);
      assert.ok(
        await page.evaluate(() => document.body.scrollWidth <= innerWidth),
        name + ' has horizontal overflow',
      );
      if (process.env.SCREEN_DIR)
        await page.screenshot({ path: process.env.SCREEN_DIR + '/' + name + '.png', fullPage: true });
    };
    await page.clock.install();
    await page.goto(base.origin);
    await page.getByRole('heading', { name: 'My garden' }).waitFor();
    await page.locator('a[href="#/add"]').click();
    const longName = 'Bartholomew the extraordinarily leafy windowsill pothos';
    await page.fill('#name', longName);
    await page.selectOption('#species', 'pothos');
    await page.click('#save');
    await page.locator('#water').waitFor();

    // Read the only saved plant, after an optional change to it.
    const saved = (change = {}) =>
      page.evaluate(
        (change) =>
          new Promise((resolve) => {
            const open = indexedDB.open('plantcare-web', 1);
            open.onsuccess = () => {
              const store = open.result.transaction('plants', 'readwrite').objectStore('plants');
              store.getAll().onsuccess = (event) => {
                const plant = { ...event.target.result[0], ...change };
                store.put(plant).onsuccess = () => {
                  open.result.close();
                  resolve(plant);
                };
              };
            };
          }),
        change,
      );
    const now = await page.evaluate(() => Date.now());
    const DAY = 86_400_000;
    const byDate = await page.evaluate((at) => {
      const d = new Date(at);
      d.setHours(12, 0, 0, 0);
      const pad = (n) => String(n).padStart(2, '0');
      return { time: d.getTime(), day: d.getFullYear() + '-' + pad(d.getMonth() + 1) + '-' + pad(d.getDate()) };
    }, now - 30 * DAY);
    const older = now - 20 * DAY;
    const newest = now - 2 * DAY;
    const seed = async (change) => {
      await saved({ soilCheck: undefined, ...change });
      await page.reload();
      await page.locator('#water').waitFor();
      await page.locator('#events summary').click();
    };
    await seed({ waterings: [byDate.time, older, newest], dateOnly: { [byDate.time]: byDate.day } });

    const rows = page.locator('#history li');
    const removes = page.getByRole('button', { name: /^Remove watering from / });
    const keep = page.getByRole('button', { name: 'Keep' });
    const confirm = page.locator('#history [data-act="remove"]');
    const feedback = page.locator('#feedback');
    const settle = () => page.waitForTimeout(600);
    const focused = () =>
      page.evaluate(() => document.activeElement.id || document.activeElement.getAttribute('aria-label') || document.activeElement.textContent);
    const tall = async (locator) => {
      const box = await locator.boundingBox();
      assert.ok(box.height >= 44 && box.width >= 44, 'tap target ' + box.width + 'x' + box.height);
    };

    assert.equal(await removes.count(), 3);
    for (let i = 0; i < 3; i++) await tall(removes.nth(i));
    const names = await removes.evaluateAll((all) => all.map((b) => b.getAttribute('aria-label')));
    assert.equal(new Set(names).size, 3);
    assert.match(names[2], /^Remove watering from \w{3} \d{1,2}, \d{4}$/);
    await take('list');

    // A double tap only asks.
    await removes.nth(1).dblclick();
    assert.equal((await saved()).waterings.length, 3);
    assert.equal(await confirm.count(), 1);
    await settle();
    await keep.click();
    await settle();
    await removes.nth(1).click();
    assert.equal(await confirm.getAttribute('aria-label'), names[1]);
    const question = names[1].replace('Remove watering from ', 'Remove the watering from ') + '?';
    await page.getByRole('group', { name: question }).waitFor();
    assert.equal(await focused(), 'Keep');
    await tall(confirm);
    await tall(keep);
    await take('confirm');

    // The minute redraw leaves the question and focus alone.
    const before = await confirm.elementHandle();
    await page.clock.fastForward(61_000);
    await page.clock.fastForward(61_000);
    assert.ok(await before.evaluate((node) => node.isConnected));
    assert.equal(await focused(), 'Keep');

    // A new entry moves the rows. The question stays with its own date.
    await settle();
    await page.click('#water');
    await feedback.getByText('Watering saved.').waitFor();
    assert.equal(await rows.count(), 4);
    assert.equal(await confirm.getAttribute('aria-label'), names[1]);
    assert.equal(await rows.nth(2).locator('[data-act="remove"]').count(), 1);

    await settle();
    await keep.click();
    assert.equal(await confirm.count(), 0);
    assert.equal(await focused(), names[1]);
    assert.equal(await rows.count(), 4);

    // A failed save keeps the question and the entry.
    await settle();
    await removes.nth(2).press('Enter');
    await page.evaluate(() => {
      window.realPut = IDBObjectStore.prototype.put;
      IDBObjectStore.prototype.put = function () {
        throw new DOMException('Full', 'QuotaExceededError');
      };
    });
    await settle();
    await confirm.click();
    await page.getByText('Couldn’t remove this watering. Check storage and try again.').waitFor();
    await page.clock.fastForward(61_000);
    await page.getByText('Couldn’t remove this watering.').waitFor();
    await take('failed');
    await page.evaluate(() => (IDBObjectStore.prototype.put = window.realPut));
    assert.equal((await saved()).waterings.length, 4);

    // Older entry. A double tap on the second Remove takes just that one.
    await settle();
    await confirm.dblclick();
    await feedback.getByText(/^Removed the watering from /).waitFor();
    let plant = await saved();
    assert.equal(plant.waterings.length, 3);
    assert.ok(!plant.waterings.includes(older));
    assert.equal(await rows.count(), 3);
    assert.equal(await page.locator('#events').getAttribute('open'), '');
    assert.equal(await focused(), names[2]);
    await take('removed');

    // Entry logged by date.
    await settle();
    await removes.nth(2).click();
    await settle();
    await confirm.click();
    await page.waitForFunction(() => document.querySelectorAll('#history li').length === 2);
    plant = await saved();
    assert.ok(!plant.waterings.includes(byDate.time));
    assert.deepEqual(plant.dateOnly, {});
    assert.equal(await focused(), names[0]);

    // Newest entry: the status, date and droplets go back at once.
    await page.locator('#verdict').getByText('All set').waitFor();
    await settle();
    await removes.first().click();
    await settle();
    await confirm.click();
    await page.waitForFunction(() => document.querySelectorAll('#history li').length === 1);
    await page.locator('#verdict').getByText('All set').waitFor();
    await page.getByText(/^Last watered (?!today)/).waitFor();
    assert.equal(await page.locator('#week [aria-label$=", watered"]').count() <= 1, true);

    // Removed somewhere else while the question was open.
    await seed({ waterings: [older, newest] });
    await removes.first().click();
    await saved({ waterings: [older] });
    await settle();
    await confirm.click();
    await feedback.getByText('That watering was already removed.').waitFor();
    assert.equal(await rows.count(), 1);
    await page.locator('#verdict').getByText(/^Needs water, /).waitFor();

    // Only entry, on a narrow dark screen.
    await page.emulateMedia({ colorScheme: 'dark' });
    await page.setViewportSize({ width: 320, height: 700 });
    await settle();
    await removes.first().click();
    await take('confirm-dark-320');
    await settle();
    await confirm.click();
    await page.getByText('No watering recorded').waitFor();
    assert.equal(await focused(), 'last');
    assert.equal(await page.locator('#events').isVisible(), false);
    assert.equal(await page.locator('#week [aria-label$=", watered"]').count(), 0);
    await page.locator('#verdict').getByText('Check soil').waitFor();
    await take('never-watered-dark-320');
    assert.deepEqual((await saved()).waterings, []);

    // Every page copes with a plant that has never been watered.
    const id = (await saved()).id;
    await page.reload();
    await page.getByText('No watering recorded').waitFor();
    await page.goto(base.origin + '/#/');
    await page.locator('#checking .row').getByText('No watering recorded').waitFor();
    await take('home-never-watered');
    await page.goto(base.origin + '/#/edit/' + id);
    await page.locator('#own').check();
    await page.getByText('Starts when you log a watering.').waitFor();
    await page.goto(base.origin + '/#/check/' + id);
    await page.getByRole('heading', { name: 'Check plant health' }).waitFor();

    // A species without a schedule.
    await page.goto(base.origin + '/#/plant/' + id);
    await page.emulateMedia({ colorScheme: 'light' });
    await seed({ species: 'aloe_vera', label: 'Aloe vera', waterings: [newest] });
    await page.locator('#verdict').getByText('All set').waitFor();
    await removes.first().click();
    await settle();
    await confirm.click();
    await page.locator('#verdict').getByText('Check soil').waitFor();
    await page.getByText('No preset schedule for this species. Check the soil before watering.').waitFor();

    // The forced save failure is also reported by the page.
    assert.deepEqual(errors.filter((e) => e.message !== 'Full'), []);
    console.log('PASS · Remove a watering: ask, keep, redraw, double taps, failed save, newest, older, only');
  } finally {
    await browser.close();
  }
}
run().catch((error) => {
  console.error(error);
  process.exitCode = 1;
});
