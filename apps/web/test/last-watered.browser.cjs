// Run against the local pilot Worker with an isolated browser profile.
const assert = require('node:assert/strict');
const { chromium, webkit } = require('playwright');
const { signIn } = require('./sign-in.cjs');
const testId = process.env.PLANTCARE_TEST_ID;
assert.ok(testId, 'Run the preview and tests with the same PLANTCARE_TEST_ID.');
const base = new URL(process.env.BASE_URL || 'http://127.0.0.1:8794');
assert.equal(base.hostname, '127.0.0.1');

async function run() {
  const browser =
    process.env.ENGINE === 'webkit'
      ? await webkit.launch()
      : await chromium.launch({ channel: 'chrome' });
  try {
    const context = await browser.newContext({
      viewport: { width: 390, height: 844 },
      hasTouch: true,
      isMobile: true,
      timezoneId: 'America/New_York',
      colorScheme: 'light',
      // Intercept the identify request.
      serviceWorkers: 'block',
    });
    await signIn(context, base, testId);
    await context.route('**/*', (route) => {
      const { origin, pathname } = new URL(route.request().url());
      if (origin !== base.origin) return route.abort();
      // signIn answers for the shared garden.
      if (pathname.startsWith('/api/garden')) return route.fallback();
      if (pathname !== '/api/identify') return route.continue();
      return route.fulfill({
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
      });
    });
    const errors = [];
    const page = await context.newPage();
    page.setDefaultTimeout(6500);
    page.on('pageerror', (e) => errors.push(e));
    // Late at night on Dec 24 in New York. Timers keep running.
    const evening = new Date('2026-12-24T23:59:00-05:00');
    await page.clock.setFixedTime(evening);
    await page.goto(base.origin);
    await page.getByRole('heading', { name: 'My garden' }).waitFor();

    const take = async (name) => {
      await page.evaluate(() => document.fonts.ready);
      assert.ok(
        await page.evaluate(() => document.body.scrollWidth <= innerWidth),
        name + ' has horizontal overflow',
      );
      if (process.env.SCREEN_DIR)
        await page.screenshot({ path: process.env.SCREEN_DIR + '/' + name + '.png', fullPage: true });
    };
    const store = (clear = false) =>
      page.evaluate(
        (clear) =>
          new Promise((resolve) => {
            const open = indexedDB.open('plantcare-web', 1);
            open.onsuccess = () => {
              const tx = open.result.transaction('plants', 'readwrite');
              let plants;
              if (clear) tx.objectStore('plants').clear();
              tx.objectStore('plants').getAll().onsuccess = (e) => (plants = e.target.result);
              tx.oncomplete = () => {
                open.result.close();
                resolve(plants);
              };
            };
          }),
        clear,
      );
    const day = page.locator('#lastDay');
    const error = page.locator('#saveError');
    const choose = (name) => page.getByRole('radio', { name, exact: true }).check();
    const chosen = () => page.evaluate(() => document.querySelector('[name=watered]:checked')?.value ?? '');
    const save = page.getByRole('button', { name: 'Save plant' });
    const form = async (name = 'Fern') => {
      await page.goto(base.origin + '/#/');
      await page.getByRole('heading', { name: 'My garden' }).waitFor();
      await page.goto(base.origin + '/#/add');
      await page.fill('#name', name);
      await page.selectOption('#species', 'pothos');
    };
    const savedOne = async () => {
      await page.waitForURL(/#\/plant\//);
      await page.locator('#last').waitFor();
      const plants = await store();
      assert.equal(plants.length, 1);
      return plants[0];
    };
    const noon = (date) => +new Date('2026-12-' + date + 'T12:00:00-05:00');

    // Optional: nothing chosen at first, no date field, and it can be skipped.
    await form();
    await page.getByRole('group', { name: 'When did you last water it?' }).waitFor();
    assert.equal(await chosen(), '');
    assert.equal(await day.isVisible(), false);
    for (const label of await page.locator('label:has([name=watered])').all())
      assert.ok((await label.boundingBox()).height >= 44);
    await take('unanswered');
    await save.click();
    assert.deepEqual((await savedOne()).waterings, []);
    await page.getByText('No watering recorded').waitFor();

    await store(true);
    // The name is optional too. The plant goes by its species, shown once.
    await form('');
    assert.equal(await page.locator('#name').getAttribute('placeholder'), 'Pothos');
    await choose('Not sure');
    await take('unnamed');
    await save.click();
    const unnamed = await savedOne();
    assert.equal(unnamed.name, 'Pothos');
    assert.deepEqual(unnamed.waterings, []);
    await page.getByRole('heading', { name: 'Pothos', exact: true }).waitFor();
    await page.locator('.back').click();
    await page.locator('.row').getByRole('link', { name: 'Pothos', exact: true }).waitFor();
    assert.equal(await page.locator('.row .species').count(), 0);
    await take('unnamed-row');

    // Today, with a double tap.
    await store(true);
    await form();
    await choose('Today');
    await save.dblclick();
    let plant = await savedOne();
    assert.deepEqual(plant.waterings, [+evening]);
    assert.equal(plant.dateOnly, undefined);
    await page.getByText('Last watered today').waitFor();

    // Yesterday, chosen before midnight and saved after it.
    await store(true);
    await form();
    await choose('Yesterday');
    await page.clock.setFixedTime(new Date('2026-12-25T00:01:00-05:00'));
    await save.click();
    plant = await savedOne();
    assert.deepEqual(plant.waterings, [noon(24)]);
    assert.deepEqual(plant.dateOnly, { [noon(24)]: '2026-12-24' });
    await page.getByText('Last watered Dec 24').waitFor();

    // Another day, opened before midnight: the new yesterday is accepted after it.
    await page.clock.setFixedTime(evening);
    await store(true);
    await form();
    await choose('Another day');
    assert.equal(await day.getAttribute('max'), '2026-12-23');
    await page.clock.setFixedTime(new Date('2026-12-25T00:01:00-05:00'));
    await day.fill('2026-12-24');
    await save.click();
    assert.deepEqual((await savedOne()).dateOnly, { [noon(24)]: '2026-12-24' });
    await page.clock.setFixedTime(evening);

    // Another day needs a date before today.
    await store(true);
    await form();
    await choose('Another day');
    assert.equal(await day.inputValue(), '');
    assert.ok((await day.boundingBox()).height >= 44);
    // Without this, iPhone Safari makes the date box wider than the page.
    assert.equal(await day.evaluate((el) => getComputedStyle(el).appearance), 'none');
    assert.equal(await page.getByLabel('Watering date').count(), 1);
    for (const value of ['', '2026-12-24', '2027-01-05']) {
      await day.fill(value);
      await save.click();
      assert.equal(await day.evaluate((field) => field.validity.valid), false, value);
    }
    // Typed text that is not a date.
    await day.fill('');
    await day.press('1');
    await save.click();
    assert.equal(await day.evaluate((field) => field.validity.valid), false);
    assert.deepEqual(await store(), []);
    // The same message as the past watering form, if the browser lets a wrong date through.
    await page.evaluate(() => (document.querySelector('#create').noValidate = true));
    for (const value of ['', '2026-12-24', '2027-01-05']) {
      await day.fill(value);
      await save.click();
      assert.equal(await error.textContent(), 'Choose a date before today.');
    }
    await take('wrong-date');
    assert.deepEqual(await store(), []);
    await day.fill('2026-12-11');
    assert.equal(await error.textContent(), '');

    // Switching answers hides the date, and a date left behind is not used.
    await day.fill('2027-01-05');
    await choose('Today');
    assert.equal(await day.isVisible(), false);
    assert.equal(await day.isDisabled(), true);
    await choose('Another day');
    assert.equal(await day.inputValue(), '2027-01-05');
    await choose('Not sure');
    await page.evaluate(() => (document.querySelector('#create').noValidate = false));
    await save.click();
    assert.deepEqual((await savedOne()).waterings, []);

    // Species, photo, identification and place leave the answer alone. So does a failed save.
    await store(true);
    await form();
    await choose('Another day');
    await day.fill('2026-12-11');
    const same = async () => {
      assert.equal(await chosen(), 'other');
      assert.equal(await day.inputValue(), '2026-12-11');
    };
    await page.selectOption('#species', 'snake_plant');
    await same();
    await page.check('#outside');
    await same();
    await page.check('[value=inside]');
    await same();
    const jpeg = await page.evaluate(() => {
      const canvas = document.createElement('canvas');
      canvas.width = canvas.height = 64;
      canvas.getContext('2d').fillRect(0, 0, 32, 32);
      return canvas.toDataURL('image/jpeg').split(',')[1];
    });
    await page
      .locator('#photos input[type=file]:not([capture])')
      .setInputFiles({ name: 'a.jpg', mimeType: 'image/jpeg', buffer: Buffer.from(jpeg, 'base64') });
    await page.locator('#photos img').waitFor();
    await same();
    await page.selectOption('#species', { label: 'Identify from photo' });
    await page.getByText(/89% confidence/).waitFor();
    assert.equal(await page.locator('#species').inputValue(), 'pothos');
    await same();
    await page.evaluate(() => {
      window.realAdd = IDBObjectStore.prototype.add;
      IDBObjectStore.prototype.add = function () {
        this.transaction.abort();
      };
    });
    await save.click();
    await page.getByText(/Couldn’t save on this device/).waitFor();
    await same();
    assert.deepEqual(await store(), []);
    await take('failed-save');
    await page.evaluate(() => {
      IDBObjectStore.prototype.add = window.realAdd;
    });
    await save.dblclick();
    plant = await savedOne();
    assert.deepEqual(plant.waterings, [noon(11)]);
    assert.deepEqual(plant.dateOnly, { [noon(11)]: '2026-12-11' });

    // My garden shows the result of each answer.
    await store(true);
    const add = async (name, answer, date) => {
      await form(name);
      if (answer) await choose(answer);
      if (date) await day.fill(date);
      await save.click();
      await page.waitForURL(/#\/plant\//);
    };
    const long = 'Fernanda the extraordinarily long pothos by the kitchen window';
    await add(long, 'Another day', '2026-12-11');
    await add('Today fern', 'Today');
    await add('Yesterday fern', 'Yesterday');
    await add('Unsure fern', 'Not sure');
    await page.goto(base.origin + '/#/');
    await page.locator('#watering').getByText('Water · 3 days late').waitFor();
    const names = (section) => page.locator(section + ' .row h3').allTextContents();
    assert.deepEqual(await names('#watering'), [long]);
    assert.deepEqual(await names('#checking'), ['Unsure fern']);
    assert.deepEqual((await names('#settled')).sort(), ['Today fern', 'Yesterday fern']);
    await take('garden');

    // Keyboard, narrow screen, dark.
    await page.setViewportSize({ width: 320, height: 700 });
    await form(long);
    await page.getByRole('radio', { name: 'Today' }).focus();
    await page.keyboard.press('Space');
    await page.keyboard.press('ArrowRight');
    await page.keyboard.press('ArrowRight');
    assert.equal(await chosen(), 'other');
    await page.keyboard.press('Tab');
    assert.equal(await page.evaluate(() => document.activeElement.id), 'lastDay');
    await take('another-day-320');
    await page.emulateMedia({ colorScheme: 'dark' });
    await take('another-day-320-dark');
    await choose('Yesterday');
    await take('yesterday-320-dark');

    assert.deepEqual(errors, []);
    console.log('last watered: ok');
  } finally {
    await browser.close();
  }
}
run().catch((error) => {
  console.error(error);
  process.exit(1);
});
