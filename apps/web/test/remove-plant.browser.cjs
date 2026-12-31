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
      serviceWorkers: 'block',
    });
    await signIn(context, base, testId);
    const page = await context.newPage();
    page.setDefaultTimeout(6500);
    const errors = [];
    page.on('pageerror', (e) => errors.push(e));
    page.on('dialog', () => errors.push(new Error('A browser dialog opened')));
    const take = async (name) => {
      await page.evaluate(() => document.fonts.ready);
      assert.ok(await page.evaluate(() => document.body.scrollWidth <= innerWidth), name + ' has horizontal overflow');
      if (process.env.SCREEN_DIR)
        await page.screenshot({ path: process.env.SCREEN_DIR + '/remove-plant-' + name + '.png', fullPage: true });
    };
    const garden = page.getByRole('heading', { name: 'My garden' });
    await page.goto(base.origin);
    await garden.waitFor();
    // Two copies of one plant, and a plant whose name could be read as markup.
    const now = Date.now();
    const DAY = 86_400_000;
    const plant = (n, change) => ({
      id: '00000000-0000-4000-8000-00000000000' + n,
      name: 'Orla', species: 'pothos', label: 'Pothos', indoor: true, interval: null, waterings: [], photo: null, ...change,
    });
    await page.evaluate(
      (plants) =>
        new Promise((resolve) => {
          const open = indexedDB.open('plantcare-web', 1);
          open.onsuccess = () => {
            const tx = open.result.transaction('plants', 'readwrite');
            plants.forEach((p) => tx.objectStore('plants').put({ ...p, photo: p.photo && new Uint8Array(p.photo).buffer }));
            tx.oncomplete = () => (open.result.close(), resolve());
          };
        }),
      [
        plant(1, {
          waterings: [now - 9 * DAY, now - DAY],
          checks: [{ at: now - DAY, heading: 'Healthy', detail: 'Looks fine.' }],
          photo: [0xff, 0xd8, 0xff, 0xd9],
        }),
        plant(2, {}),
        plant(3, { name: '<b>Fig</b> & friends', waterings: [now - 3 * DAY] }),
      ],
    );
    const saved = () =>
      page.evaluate(
        () =>
          new Promise((resolve) => {
            const open = indexedDB.open('plantcare-web', 1);
            open.onsuccess = () => {
              open.result.transaction('plants').objectStore('plants').getAllKeys().onsuccess = (event) => {
                open.result.close();
                resolve(event.target.result.map((id) => Number(id.at(-1))));
              };
            };
          }),
      );
    const visit = async (n) => {
      await page.goto(base.origin + '/#/plant/' + plant(n).id);
      await page.locator('#water').waitFor();
    };
    const ask = page.locator('#remove [data-act="ask"]');
    const keep = page.locator('#remove [data-act="keep"]');
    const confirm = page.locator('#remove [data-act="remove"]');
    const settle = () => page.waitForTimeout(600);
    const tall = async (locator) => {
      const box = await locator.boundingBox();
      assert.ok(box.height >= 44 && box.width >= 44, 'tap target ' + box.width + 'x' + box.height);
    };

    // The question says what goes too. A double tap only asks.
    await visit(1);
    await tall(ask);
    await ask.dblclick();
    await page.getByRole('group', { name: 'Remove Orla?' }).waitFor();
    await page.getByText('Its photo, 2 waterings and 1 health check go too.').waitFor();
    await settle();
    assert.deepEqual(await saved(), [1, 2, 3]);
    await tall(confirm);
    await tall(keep);
    await take('ask');
    await keep.click();
    assert.equal(await confirm.count(), 0);
    assert.equal(await page.evaluate(() => document.activeElement.dataset.act), 'ask');
    assert.deepEqual(await saved(), [1, 2, 3]);

    // A watering logged since the page opened is counted.
    await page.click('#water');
    await page.getByText('Watering saved.').waitFor();
    await ask.click();
    await page.getByText('Its photo, 3 waterings and 1 health check go too.').waitFor();

    // The copy without history says so. Removing it leaves the other one.
    await visit(2);
    await ask.click();
    await page.getByText('Nothing has been recorded for it yet.').waitFor();
    await settle();
    // A failed removal keeps the plant and the question.
    await page.evaluate(() => {
      window.realDelete = IDBObjectStore.prototype.delete;
      IDBObjectStore.prototype.delete = () => {
        throw new DOMException('Broken', 'UnknownError');
      };
    });
    await confirm.click();
    await page.getByText('Couldn’t remove this plant. Try again.').waitFor();
    assert.deepEqual(await saved(), [1, 2, 3]);
    await page.evaluate(() => (IDBObjectStore.prototype.delete = window.realDelete));
    await confirm.dblclick();
    await garden.waitFor();
    await page.locator('#undo').getByText('Orla was removed.').waitFor();
    assert.deepEqual(await saved(), [1, 3]);
    assert.equal(await page.locator('.row').count(), 2);
    await take('removed');

    // Back doesn't return to the removed plant, and the message doesn't return either.
    await page.goBack();
    await page.waitForTimeout(300);
    assert.ok(!page.url().includes(plant(2).id));
    await page.goto(base.origin + '/#/');
    await garden.waitFor();
    assert.equal(await page.getByText('Orla was removed.').count(), 0);

    // Removed in another tab while the question was open.
    const other = await context.newPage();
    for (const tab of [page, other]) {
      await tab.goto(base.origin + '/#/plant/' + plant(3).id);
      await tab.locator('#remove [data-act="ask"]').click();
      await tab.getByText('Remove <b>Fig</b> & friends?').waitFor();
      await tab.getByText('1 watering goes too.').waitFor();
    }
    await settle();
    await other.locator('#remove [data-act="remove"]').click();
    await other.locator('#undo').getByText('<b>Fig</b> & friends was removed.').waitFor();
    await page.locator('#undo').getByText('<b>Fig</b> & friends is no longer in your garden.').waitFor();
    await other.close();
    assert.deepEqual(await saved(), [1]);

    // The last plant, on a narrow dark screen.
    await page.emulateMedia({ colorScheme: 'dark' });
    await page.setViewportSize({ width: 320, height: 700 });
    await visit(1);
    await ask.click();
    await settle();
    await take('ask-dark-320');
    await confirm.click();
    await page.getByRole('heading', { name: 'Start with one plant' }).waitFor();
    await page.getByText('Orla was removed.').waitFor();
    await take('empty-dark-320');
    // The message must not cover a link.
    await page.locator('a[href="#/check"]').click({ trial: true });
    assert.deepEqual(await saved(), []);
    await page.reload();
    await page.getByRole('heading', { name: 'Start with one plant' }).waitFor();

    assert.deepEqual(errors, []);
    console.log('PASS · Remove a plant: ask, keep, history count, double taps, failure, duplicate, two tabs, Back, last plant');
  } finally {
    await browser.close();
  }
}
run().catch((error) => {
  console.error(error);
  process.exitCode = 1;
});
