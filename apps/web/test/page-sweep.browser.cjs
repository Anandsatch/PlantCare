// Problems found by using every page by hand: two tabs, long names, small screens, midnight and signing in again.
// Run against the local pilot Worker. Every reply from another service is a fixture.
const assert = require('node:assert/strict');
const { chromium, webkit } = require('playwright');
const { signIn } = require('./sign-in.cjs');
const testId = process.env.PLANTCARE_TEST_ID;
assert.ok(testId, 'Run the preview and tests with the same PLANTCARE_TEST_ID.');
const base = new URL(process.env.BASE_URL || 'http://127.0.0.1:8794');
assert.equal(base.hostname, '127.0.0.1');
const DAY = 86_400_000;
const NOW = new Date('2026-12-16T10:00:00-05:00');
const id = (n) => '00000000-0000-4000-8000-' + String(n).padStart(12, '0');
const plant = (n, change = {}) => ({
  id: id(n), name: 'Plant ' + n, species: 'pothos', label: 'Pothos', indoor: true, interval: 7, photo: null,
  waterings: [+NOW - 9 * DAY], ...change,
});
const store = (page, plants = []) =>
  page.evaluate(
    (plants) =>
      new Promise((resolve) => {
        const open = indexedDB.open('plantcare-web', 1);
        open.onsuccess = () => {
          const tx = open.result.transaction('plants', 'readwrite');
          plants.forEach((p) => tx.objectStore('plants').put(p));
          const all = tx.objectStore('plants').getAll();
          tx.oncomplete = () => {
            open.result.close();
            resolve(all.result.map((p) => ({ ...p, photo: !!p.photo })));
          };
        };
      }),
    plants,
  );
const go = async (page, hash, ready) => {
  await page.evaluate((hash) => (location.hash = hash), hash);
  await page.locator(ready).waitFor();
};
const text = (page, value) => page.getByText(value).first().waitFor();
const fits = async (page, what) =>
  assert.ok(await page.evaluate(() => document.documentElement.scrollWidth <= innerWidth), what + ' scrolls sideways');
/** Opening fills in yesterday a moment later, and clears the last message. */
const openPast = async (page) => {
  await page.getByText('Log a past watering').click();
  await page.waitForFunction(
    () => document.querySelector('#day').value && !document.querySelector('#feedback').textContent,
  );
};
const picture = async (page) => ({
  name: 'plant.jpg',
  mimeType: 'image/jpeg',
  buffer: Buffer.from(
    await page.evaluate(() => {
      const canvas = document.createElement('canvas');
      canvas.width = canvas.height = 200;
      canvas.getContext('2d').fillRect(20, 20, 90, 90);
      return canvas.toDataURL('image/jpeg').split(',')[1];
    }),
    'base64',
  ),
});
const reply = (page, path, status, body) =>
  page.context().route('**/api/' + path + '*', (route) => route.fulfill({ status, json: body }));
const identified = (species_slug, species_label, confidence = 89) => ({
  ok: true, kind: 'success', data: { species_slug, species_label, confidence, source: 'free' },
});
const diagnosed = (disease_slug, disease_label, more = {}) => ({
  ok: true, kind: 'success', data: { disease_slug, disease_label, confidence: 90, fix_steps: ['Wait.'], source: 'free', ...more },
});

const checks = {
  async 'long names keep Undo in reach'({ page }) {
    for (const width of [320, 390]) {
      await page.setViewportSize({ width, height: 568 });
      await store(page, [plant(1, { name: 'W'.repeat(64) })]);
      await page.reload();
      await page.locator('.row .chip').click();
      await page.getByRole('button', { name: 'I watered it' }).click();
      const undo = page.locator('#undo button');
      await undo.waitFor();
      await fits(page, 'The garden');
      const box = await undo.boundingBox();
      assert.ok(box.x + box.width <= width, 'Undo is off the screen');
      await page.clock.runFor(600);
      await undo.click();
      await text(page, 'is back as it was');
    }
  },
  async 'a long identified label fits, saves and backs up'({ page }) {
    const label = 'Philodendron hederaceum var. oxycardium cultivar with variegated heart-shaped leaves';
    await page.setViewportSize({ width: 320, height: 568 });
    await reply(page, 'identify', 200, identified('philodendron_long', label));
    await go(page, '#/add', '#create');
    const menu = await page.locator('#species').boundingBox();
    assert.ok(menu.height >= 44, 'The species menu is ' + menu.height + ' px high');
    await page.getByLabel('Photo library').setInputFiles(await picture(page));
    await page.getByRole('button', { name: 'Identify plant' }).click();
    await page.getByRole('heading', { name: label }).waitFor();
    await fits(page, 'Add a plant');
    await page.locator('#save').click();
    await page.locator('#water').waitFor();
    await go(page, '#/backup', '.backup-page');
    await page.getByRole('button', { name: 'Back up 1 plant' }).waitFor();
  },
  async 'no species found asks for one'({ page }) {
    await reply(page, 'identify', 200, identified('unknown', 'Unknown', 10));
    await go(page, '#/add', '#create');
    await page.getByLabel('Photo library').setInputFiles(await picture(page));
    await page.getByRole('button', { name: 'Identify plant' }).click();
    await text(page, 'Choose the species below, or try another photo.');
  },
  async 'a plant without a listed species gets a usable name'({ page }) {
    await go(page, '#/add', '#create');
    await page.selectOption('#species', 'species_unknown');
    await page.locator('#save').click();
    await page.getByRole('heading', { name: 'My plant' }).waitFor();
  },
  async 'a change in one tab shows in the other'({ page, context }) {
    await store(page, [plant(1), plant(2), plant(3)]);
    await page.reload();
    const other = await context.newPage();
    await other.goto(base.href + '#/plant/' + id(1));
    await other.locator('#water').click();
    await page.locator('#settled .row[data-id="' + id(1) + '"]').waitFor();
    // Undo still works for the plants that are left.
    await page.getByRole('button', { name: 'I watered all 2' }).click();
    await other.evaluate((hash) => (location.hash = hash), '#/plant/' + id(3));
    await other.getByRole('heading', { name: 'Plant 3' }).waitFor();
    await other.getByRole('button', { name: 'Remove plant' }).click();
    await other.clock.runFor(600);
    await other.locator('[data-act="remove"]').click();
    await page.locator('.row[data-id="' + id(3) + '"]').waitFor({ state: 'detached' });
    await page.clock.runFor(600);
    await page.locator('#undo button').click();
    await text(page, 'Plant 2 is back as it was.');
    assert.equal((await store(page)).find((p) => p.id === id(2)).waterings.length, 1);
    // The details page follows too, and says so when the plant goes.
    await go(page, '#/plant/' + id(2), '#water');
    await go(other, '#/plant/' + id(2), '#water');
    await other.locator('#water').click();
    await text(page, 'Last watered today');
    await other.getByRole('button', { name: 'Remove plant' }).click();
    await other.clock.runFor(600);
    await other.locator('[data-act="remove"]').click();
    await text(page, 'Plant 2 is no longer in your garden.');
  },
  async 'an edit saves only what changed'({ page, context }) {
    await store(page, [plant(1)]);
    await go(page, '#/edit/' + id(1), '#edit');
    const other = await context.newPage();
    await other.goto(base.href + '#/edit/' + id(1));
    await page.fill('#name', 'Renamed');
    await other.fill('#interval', '21');
    await other.locator('#save').click();
    await other.locator('#water').waitFor();
    await page.locator('#save').click();
    await page.getByRole('heading', { name: 'Renamed' }).waitFor();
    const [saved] = await store(page);
    assert.deepEqual([saved.name, saved.interval], ['Renamed', 21]);
  },
  async 'undoing a soil check keeps a newer one'({ page, context }) {
    await store(page, [plant(1)]);
    await go(page, '#/plant/' + id(1), '#water');
    await page.locator('#soilFirst').click();
    await page.getByRole('button', { name: /^Wet/ }).click();
    await page.getByText('Undo soil check').waitFor();
    // Written without telling the first tab, as when it was asleep.
    const [before] = await store(page);
    await store(page, [{ ...before, soilCheck: { feel: 'damp', at: before.soilCheck.at + 5 } }]);
    await page.getByText('Undo soil check').click();
    await text(page, 'You found damp soil');
    assert.equal((await store(page))[0].soilCheck.feel, 'damp');
    await page.reload();
    await page.getByText('Remove soil check').waitFor();
  },
  async 'Undo brings back a soil check from another tab'({ page }) {
    await store(page, [plant(1)]);
    await go(page, '#/plant/' + id(1), '#water');
    await page.locator('#soilFirst').click();
    // Saved by another tab, before this one has heard of it.
    await store(page, [plant(1, { soilCheck: { feel: 'damp', at: +NOW - 1000 } })]);
    await page.getByRole('button', { name: /^Wet/ }).click();
    await page.getByText('Undo soil check').click();
    await text(page, 'You found damp soil');
  },
  async 'an empty garden shows plants from another tab, and the last change wins'({ page, context }) {
    const other = await context.newPage();
    await other.goto(base.href + '#/add');
    await other.selectOption('#species', 'pothos');
    await other.locator('#save').click();
    await page.locator('.row').waitFor();
    // A burst of changes, each announced as the app does.
    await other.evaluate(async () => {
      const channel = new BroadcastChannel('plantcare-garden');
      for (let i = 1; i <= 12; i++) {
        await new Promise((resolve) => {
          const open = indexedDB.open('plantcare-web', 1);
          open.onsuccess = () => {
            const tx = open.result.transaction('plants', 'readwrite');
            const plants = tx.objectStore('plants');
            plants.getAll().onsuccess = (event) => plants.put({ ...event.target.result[0], name: 'Name ' + i });
            tx.oncomplete = () => (open.result.close(), resolve());
          };
        });
        channel.postMessage(null);
      }
    });
    await page.getByRole('link', { name: 'Name 12' }).waitFor();
  },
  async 'a rename and new photo elsewhere leave an open form alone'({ page, context }) {
    const photo = [...(await picture(page)).buffer];
    const put = (page, change) =>
      page.evaluate(
        ([p, bytes]) =>
          new Promise((resolve) => {
            const open = indexedDB.open('plantcare-web', 1);
            open.onsuccess = () => {
              const tx = open.result.transaction('plants', 'readwrite');
              tx.objectStore('plants').put({ ...p, photo: new Uint8Array(bytes).buffer });
              tx.oncomplete = () => {
                open.result.close();
                new BroadcastChannel('plantcare-garden').postMessage(null);
                resolve();
              };
            };
          }),
        change,
      );
    await put(page, [plant(1), photo]);
    await go(page, '#/plant/' + id(1), '#water');
    await openPast(page);
    await page.fill('#day', '2026-12-11');
    const before = await page.locator('.portrait img').getAttribute('src');
    const other = await context.newPage();
    await other.goto(base.href);
    // The same size, with other contents.
    const changed = [...photo];
    changed[changed.length - 3] ^= 1;
    await put(other, [plant(1, { name: 'Renamed' }), changed]);
    await page.getByRole('heading', { name: 'Renamed' }).waitFor();
    assert.equal(await page.inputValue('#day'), '2026-12-11');
    assert.ok(await page.locator('#day').isVisible());
    assert.notEqual(await page.locator('.portrait img').getAttribute('src'), before);
  },
  async 'a save here also shows what another tab changed'({ page }) {
    await store(page, [plant(1)]);
    await go(page, '#/plant/' + id(1), '#water');
    // Saved by another tab, before this one has heard of it.
    await store(page, [plant(1, { name: 'Renamed', checks: [{ at: +NOW - DAY, heading: 'Possible cause · Mites', detail: 'Seen.' }] })]);
    await page.locator('#water').click();
    await page.getByRole('heading', { name: 'Renamed' }).waitFor();
    await text(page, 'Possible cause · Mites');
  },
  async 'a restored edit keeps changes from another tab'({ page }) {
    await page.evaluate(() =>
      localStorage.setItem('plantcare.garden-location.v1', JSON.stringify({ lat: 40, lon: -74, label: 'Home' })));
    await reply(page, 'weather', 401, { ok: false });
    await store(page, [plant(1)]);
    await page.reload();
    await go(page, '#/edit/' + id(1), '#edit');
    await page.fill('#name', 'Mine');
    await store(page, [plant(1, { interval: 21 })]);
    await page.locator('#weather').click();
    await page.locator('#settings').getByRole('link', { name: 'Sign in' }).click();
    await text(page, 'Welcome back. We kept what you entered.');
    await page.locator('#save').click();
    await page.getByRole('heading', { name: 'Mine' }).waitFor();
    const [saved] = await store(page);
    assert.deepEqual([saved.name, saved.interval], ['Mine', 21]);
  },
  async 'a backup holds what another tab just saved'({ page, context }) {
    await store(page, [plant(1)]);
    await go(page, '#/backup', '.backup-page');
    await page.getByRole('button', { name: 'Back up 1 plant' }).waitFor();
    const other = await context.newPage();
    await other.goto(base.href + '#/add');
    await other.selectOption('#species', 'pothos');
    await other.locator('#save').click();
    await page.getByRole('button', { name: 'Back up 2 plants' }).waitFor();
  },
  async 'yesterday is accepted after midnight'({ page }) {
    await store(page, [plant(1)]);
    await go(page, '#/plant/' + id(1), '#water');
    await openPast(page);
    await page.clock.setFixedTime(new Date('2026-12-17T01:00:00-05:00'));
    await page.fill('#day', '2026-12-16');
    await page.locator('#saveDay').click();
    await text(page, 'Watering saved for Dec 16.');
    // An old date names its year, so a slip shows.
    await openPast(page);
    await page.fill('#day', '2016-12-10');
    await page.locator('#saveDay').click();
    await text(page, 'Watering saved for Dec 10, 2016.');
  },
  async 'messages clear after ten minutes'({ page }) {
    await store(page, [plant(1)]);
    await go(page, '#/plant/' + id(1), '#water');
    await page.locator('#water').click();
    await text(page, 'Watering saved.');
    await page.clock.runFor(13 * 60_000);
    assert.equal(await page.locator('#feedback').textContent(), '');
  },
  async 'Back returns to the same place'({ page }) {
    await store(page, Array.from({ length: 30 }, (_, i) => plant(i + 1)));
    await page.reload();
    await page.locator('.row').nth(20).scrollIntoViewIfNeeded();
    const before = await page.evaluate(() => scrollY);
    assert.ok(before > 500);
    await page.locator('.row h3 a').nth(20).click();
    await page.locator('#water').waitFor();
    assert.equal(await page.evaluate(() => scrollY), 0);
    await page.getByRole('link', { name: /^Edit/ }).click();
    await page.fill('#name', 'Renamed');
    await page.locator('#save').click();
    await page.getByRole('heading', { name: 'Renamed' }).waitFor();
    // One Back from the saved plant reaches the garden.
    await page.goBack();
    await page.locator('.row').first().waitFor();
    await page.waitForFunction((y) => Math.abs(scrollY - y) < 5, before);
  },
  async 'a missing plant says so'({ page }) {
    await store(page, [plant(1)]);
    await go(page, '#/plant/missing', '.row');
    await text(page, 'That plant is no longer in your garden.');
    assert.equal(new URL(page.url()).hash, '#/');
  },
  async 'signing in from the weather dialog keeps the page'({ page }) {
    await page.evaluate(() =>
      localStorage.setItem('plantcare.garden-location.v1', JSON.stringify({ lat: 40, lon: -74, label: 'Home' })));
    await reply(page, 'weather', 401, { ok: false });
    await store(page, [plant(1)]);
    await page.reload();
    const signInAgain = async () => {
      await page.locator('#weather').click();
      await page.locator('#settings').getByRole('link', { name: 'Sign in' }).click();
      await text(page, 'Welcome back. We kept what you entered.');
    };
    await go(page, '#/add', '#create');
    await page.fill('#name', 'Half entered');
    await page.selectOption('#species', 'pothos');
    await signInAgain();
    assert.equal(await page.inputValue('#name'), 'Half entered');
    assert.equal(await page.inputValue('#species'), 'pothos');
    await go(page, '#/edit/' + id(1), '#edit');
    await page.fill('#name', 'Changed');
    await page.fill('#interval', '12');
    await page.getByLabel('Photo library').setInputFiles(await picture(page));
    await page.getByRole('button', { name: 'Replace' }).waitFor();
    await signInAgain();
    await page.locator('#save').click();
    await page.getByRole('heading', { name: 'Changed' }).waitFor();
    const [saved] = await store(page);
    assert.deepEqual([saved.name, saved.interval, saved.photo], ['Changed', 12, true]);
  },
  async 'a half-entered plant waits until it is saved or cleared'({ page, context }) {
    const fill = async () => {
      await go(page, '#/add', '#create');
      await page.fill('#name', 'Half');
      await page.selectOption('#species', 'pothos');
      await page.getByLabel('Outdoors').check();
      await page.getByLabel('Yesterday').check();
      await page.getByLabel('Photo library').setInputFiles(await picture(page));
      await page.getByRole('button', { name: 'Replace' }).waitFor();
      await page.waitForTimeout(100);
    };
    const kept = async () => {
      await text(page, 'We kept what you entered last time.');
      assert.equal(await page.inputValue('#name'), 'Half');
      assert.equal(await page.inputValue('#species'), 'pothos');
      assert.ok(await page.getByLabel('Outdoors').isChecked());
      assert.ok(await page.getByLabel('Yesterday').isChecked());
      assert.ok(await page.locator('.pc-photo img').isVisible());
    };
    const blank = async () => {
      await page.locator('#create').waitFor();
      assert.equal(await page.inputValue('#name'), '');
      assert.equal(await page.locator('#kept').count(), 0);
      assert.equal(await page.locator('.pc-photo img').isVisible(), false);
    };
    await fill();
    await go(page, '#/', '.welcome');
    await go(page, '#/add', '#create');
    await kept();
    await page.clock.runFor(500);
    await page.reload();
    await kept();
    // Opening the app shows the garden, not the form.
    await page.goto('about:blank');
    await page.goto(base.href);
    await page.getByRole('heading', { name: 'My garden' }).waitFor();
    await go(page, '#/add', '#create');
    await kept();
    // Another tab offers it too, but not once it has been saved.
    const other = await context.newPage();
    await other.goto(base.href + '#/');
    await other.locator('.welcome').waitFor();
    await page.locator('#save').click();
    await page.getByRole('heading', { name: 'Half' }).waitFor();
    await go(other, '#/add', '#create');
    assert.equal(await other.inputValue('#name'), '');
    assert.equal((await store(page)).length, 1);
    await go(page, '#/add', '#create');
    await blank();
    await page.reload();
    await blank();
    await fill();
    await go(page, '#/', '.row');
    await go(page, '#/add', '#create');
    await page.getByRole('button', { name: 'Start over' }).click();
    await page.locator('#kept').waitFor({ state: 'detached' });
    await blank();
    await page.reload();
    await blank();
    // Opening the page and leaving it keeps nothing.
    await go(page, '#/', '.row');
    await go(page, '#/add', '#create');
    await blank();
  },
  async 'one unfinished plant in two tabs stays one'({ page, context }) {
    await go(page, '#/add', '#create');
    await page.fill('#name', 'First');
    await page.selectOption('#species', 'pothos');
    await page.clock.runFor(500);
    const other = await context.newPage();
    await other.goto(base.href + '#/add');
    await text(other, 'We kept what you entered last time.');
    // An untouched form elsewhere leaves the newer name alone.
    await page.fill('#name', 'Second');
    await page.clock.runFor(500);
    await page.waitForTimeout(200);
    await go(other, '#/', '.welcome');
    await go(other, '#/add', '#create');
    assert.equal(await other.inputValue('#name'), 'Second');
    for (const tab of [page, other]) {
      await tab.locator('#save').click();
      await tab.getByRole('heading', { name: 'Second' }).waitFor();
    }
    assert.equal((await store(page)).length, 1);
  },
  async 'an unfinished plant keeps the newest of two edited forms'({ page, context }) {
    await go(page, '#/add', '#create');
    await page.fill('#name', 'Older');
    await page.clock.runFor(500);
    await page.waitForTimeout(200);
    const other = await context.newPage();
    await other.goto(base.href + '#/add');
    await text(other, 'We kept what you entered last time.');
    await other.fill('#name', 'Newer');
    await other.clock.runFor(500);
    await other.waitForTimeout(200);
    await go(page, '#/', '.welcome');
    await page.waitForTimeout(200);
    await go(page, '#/add', '#create');
    assert.equal(await page.inputValue('#name'), 'Newer');
  },
  async 'an unfinished plant saved elsewhere while signing in stays one'({ page, context }) {
    await page.evaluate(() =>
      localStorage.setItem('plantcare.garden-location.v1', JSON.stringify({ lat: 40, lon: -74, label: 'Home' })));
    await reply(page, 'weather', 401, { ok: false });
    await page.reload();
    await go(page, '#/add', '#create');
    await page.fill('#name', 'Single');
    await page.selectOption('#species', 'pothos');
    await page.clock.runFor(500);
    await page.waitForTimeout(200);
    const other = await context.newPage();
    await other.goto(base.href);
    await other.locator('.welcome').waitFor();
    await go(other, '#/add', '#create');
    // The first tab waits on the sign-in page while the other one saves.
    let release;
    const held = new Promise((resolve) => (release = resolve));
    await context.route('**/signin', async (route) => {
      await held;
      await route.fallback();
    });
    await page.locator('#weather').click();
    await page.locator('#settings').getByRole('link', { name: 'Sign in' }).click({ noWaitAfter: true });
    await page.waitForTimeout(300);
    await other.locator('#save').click();
    await other.getByRole('heading', { name: 'Single' }).waitFor();
    release();
    await text(page, 'Welcome back. We kept what you entered.');
    await page.locator('#save').click();
    await page.getByRole('heading', { name: 'Single' }).waitFor();
    assert.equal((await store(page)).length, 1);
  },
  async 'an unfinished plant changed elsewhere while signing in keeps the newer one'({ page, context }) {
    await page.evaluate(() =>
      localStorage.setItem('plantcare.garden-location.v1', JSON.stringify({ lat: 40, lon: -74, label: 'Home' })));
    await reply(page, 'weather', 401, { ok: false });
    await page.reload();
    await go(page, '#/add', '#create');
    await page.fill('#name', 'Older');
    await page.clock.runFor(500);
    await page.waitForTimeout(200);
    const other = await context.newPage();
    await other.goto(base.href);
    await other.locator('.welcome').waitFor();
    await go(other, '#/add', '#create');
    assert.equal(await other.inputValue('#name'), 'Older');
    let release;
    const held = new Promise((resolve) => (release = resolve));
    await context.route('**/signin', async (route) => {
      await held;
      await route.fallback();
    });
    await page.locator('#weather').click();
    await page.locator('#settings').getByRole('link', { name: 'Sign in' }).click({ noWaitAfter: true });
    await page.waitForTimeout(300);
    // Leaving stores it at once. Moving the clock would wait for the first tab.
    await other.fill('#name', 'Newer');
    await go(other, '#/', '.welcome');
    await other.waitForTimeout(200);
    release();
    await text(page, 'Welcome back. We kept what you entered.');
    assert.equal(await page.inputValue('#name'), 'Newer');
    await page.clock.runFor(500);
    await page.waitForTimeout(200);
    await go(other, '#/add', '#create');
    assert.equal(await other.inputValue('#name'), 'Newer');
  },
  async 'starting over holds while the last change is still being stored'({ page }) {
    await go(page, '#/add', '#create');
    await page.fill('#name', 'Stored');
    await page.clock.runFor(500);
    await page.waitForTimeout(200);
    await page.fill('#name', 'Stored later');
    await page.evaluate(() => {
      window.heldDatabase = indexedDB;
      const open = indexedDB.open.bind(indexedDB);
      // Only the next use of the draft storage waits.
      indexedDB.open = (name, version) => {
        if (name !== 'plantcare-draft' || window.release) return open(name, version);
        const request = {};
        window.release = () => {
          const real = open(name, version);
          real.onsuccess = () => {
            request.result = real.result;
            request.onsuccess();
          };
        };
        return request;
      };
    });
    await go(page, '#/', '.welcome');
    await go(page, '#/add', '#create');
    assert.equal(await page.inputValue('#name'), 'Stored later');
    await page.getByRole('button', { name: 'Start over' }).click();
    await page.waitForTimeout(300);
    assert.equal(await page.inputValue('#name'), '');
    await page.evaluate(() => window.release());
    await page.waitForTimeout(300);
    await page.reload();
    await page.locator('#create').waitFor();
    assert.equal(await page.inputValue('#name'), '');
  },
  async 'an unfinished plant emptied and entered again is kept'({ page }) {
    await go(page, '#/add', '#create');
    for (const name of ['First', '', 'Second']) {
      await page.fill('#name', name);
      await page.clock.runFor(500);
      await page.waitForTimeout(200);
    }
    await go(page, '#/', '.welcome');
    await go(page, '#/add', '#create');
    assert.equal(await page.inputValue('#name'), 'Second');
  },
  async 'an unfinished plant emptied after signing in stays empty'({ page }) {
    await page.evaluate(() =>
      localStorage.setItem('plantcare.garden-location.v1', JSON.stringify({ lat: 40, lon: -74, label: 'Home' })));
    await reply(page, 'weather', 401, { ok: false });
    await page.reload();
    await go(page, '#/add', '#create');
    await page.fill('#name', 'Mistake');
    await page.locator('#weather').click();
    await page.locator('#settings').getByRole('link', { name: 'Sign in' }).click();
    await text(page, 'Welcome back. We kept what you entered.');
    assert.equal(await page.inputValue('#name'), 'Mistake');
    await page.fill('#name', '');
    await page.clock.runFor(500);
    await page.waitForTimeout(200);
    await page.reload();
    await page.locator('#create').waitFor();
    assert.equal(await page.inputValue('#name'), '');
  },
  async 'starting over waits while the plant is being saved'({ page }) {
    await go(page, '#/add', '#create');
    await page.fill('#name', 'Slow');
    await page.selectOption('#species', 'pothos');
    await go(page, '#/', '.welcome');
    await go(page, '#/add', '#create');
    await page.evaluate(() => {
      window.heldDatabase = indexedDB;
      const open = indexedDB.open.bind(indexedDB);
      indexedDB.open = (name, version) => {
        if (name !== 'plantcare-web') return open(name, version);
        const request = { error: new Error('full') };
        window.failSave = () => request.onerror();
        return request;
      };
    });
    await page.locator('#save').click();
    await page.waitForFunction(() => window.failSave);
    const startOver = page.getByRole('button', { name: 'Start over' });
    assert.ok(await startOver.isDisabled());
    await page.evaluate(() => window.failSave());
    await text(page, /Couldn’t save on this device/);
    assert.ok(await startOver.isEnabled());
  },
  async 'an unfinished plant opened again at once has its photo'({ page }) {
    await go(page, '#/add', '#create');
    await page.evaluate(() => {
      const read = Blob.prototype.arrayBuffer;
      Blob.prototype.arrayBuffer = async function () {
        await new Promise((resolve) => (window.release = resolve));
        return read.call(this);
      };
    });
    await page.getByLabel('Photo library').setInputFiles(await picture(page));
    await page.getByRole('button', { name: 'Replace' }).waitFor();
    await go(page, '#/', '.welcome');
    await page.evaluate(() => {
      location.hash = '#/add';
      setTimeout(() => window.release(), 0);
    });
    await page.clock.runFor(10);
    await page.locator('#create').waitFor();
    assert.ok(await page.locator('.pc-photo img').isVisible());
  },
  async 'an unfinished plant keeps a photo still being read, and the day that was meant'({ page }) {
    await go(page, '#/add', '#create');
    await page.getByLabel('Today').check();
    await page.evaluate(() => {
      const read = Blob.prototype.arrayBuffer;
      Blob.prototype.arrayBuffer = async function () {
        await new Promise((resolve) => (window.release = resolve));
        return read.call(this);
      };
    });
    await page.getByLabel('Photo library').setInputFiles(await picture(page));
    await page.getByRole('button', { name: 'Replace' }).waitFor();
    await page.clock.setFixedTime(new Date('2026-12-17T08:00:00-05:00'));
    await go(page, '#/', '.welcome');
    await page.evaluate(() => window.release());
    await page.waitForTimeout(300);
    await page.reload();
    await go(page, '#/add', '#create');
    assert.ok(await page.locator('.pc-photo img').isVisible());
    assert.ok(await page.getByLabel('Yesterday').isChecked());
  },
  async 'an unfinished plant that could not be stored says so'({ page }) {
    await go(page, '#/add', '#create');
    await page.evaluate(() => {
      // WebKit can drop a replaced method with its object unless something holds on to it.
      window.heldDatabase = indexedDB;
      const open = indexedDB.open.bind(indexedDB);
      indexedDB.open = (name, version) => {
        if (name === 'plantcare-draft') throw new Error('full');
        return open(name, version);
      };
    });
    await page.fill('#name', 'Half');
    await go(page, '#/', '.welcome');
    await go(page, '#/add', '#create');
    await text(page, /couldn’t store it on this device/);
    assert.equal(await page.inputValue('#name'), 'Half');
    // Also when storage only gives up after the page has opened again.
    await page.evaluate(() => {
      const open = indexedDB.open;
      indexedDB.open = (name, version) => (name === 'plantcare-draft' ? {} : open(name, version));
    });
    await page.fill('#name', 'Half again');
    await go(page, '#/', '.welcome');
    await go(page, '#/add', '#create');
    await page.clock.runFor(3500);
    await text(page, /couldn’t store it on this device/);
    assert.equal(await page.inputValue('#name'), 'Half again');
  },
  async 'a slow double tap on Dry keeps the next step open'({ page }) {
    await store(page, [plant(1)]);
    await page.reload();
    await page.locator('.row .chip').click();
    const sheet = page.locator('#sheet');
    await sheet.getByRole('button', { name: 'Check the soil first' }).click();
    await page.waitForTimeout(600);
    // The next step is shorter, so the second tap lands above it.
    const box = await sheet.getByRole('button', { name: /^Dry/ }).boundingBox();
    const at = [box.x + box.width / 2, box.y + 4];
    await page.mouse.click(...at);
    await sheet.getByText('Time to water').waitFor();
    assert.ok((await sheet.boundingBox()).y > at[1], 'The second tap would land on the sheet');
    await page.mouse.click(...at);
    assert.ok(await sheet.isVisible());
    await page.waitForTimeout(600);
    await page.mouse.click(...at);
    await sheet.waitFor({ state: 'hidden' });
  },
  async 'place search messages are visible on a small screen'({ page }) {
    for (const size of [{ width: 320, height: 568 }, { width: 844, height: 390 }]) {
      await page.setViewportSize(size);
      await page.locator('#weather').click();
      await page.getByLabel('Town, city or ZIP code').fill('Nowhere');
      await page.getByRole('button', { name: 'Find area' }).click();
      const message = page.getByText('Couldn’t reach the place search.');
      await message.waitFor();
      const [box, dialog] = [await message.boundingBox(), await page.locator('#settings').boundingBox()];
      assert.ok(box.y >= dialog.y && box.y + box.height <= dialog.y + dialog.height, 'The message is out of sight');
      await page.locator('#close').click();
    }
  },
  async 'a watering result for a removed plant, and a broken photo after a result'({ page }) {
    await reply(page, 'diagnose', 200, diagnosed('overwatering', 'Overwatering', { next_soil_check_days: 5 }));
    await store(page, [plant(1)]);
    await go(page, '#/check/' + id(1), '.pc-photo');
    const photo = await picture(page);
    await page.getByLabel('Photo library').setInputFiles(photo);
    await page.getByRole('button', { name: 'Check plant health' }).press('Enter');
    await text(page, 'Next soil check moved');
    assert.ok(await page.evaluate(() => document.activeElement.classList.contains('pc-finding')), 'Focus was lost');
    await page.getByLabel('Photo library').setInputFiles({ ...photo, buffer: Buffer.from('broken') });
    await text(page, 'Your previous photo is still selected.');
    assert.ok(await page.getByRole('heading', { name: /Overwatering/ }).isVisible(), 'The result was lost');
    await page.getByRole('button', { name: 'Switch back' }).click();
    await text(page, 'Switched back.');
    await page.evaluate(() => new Promise((done) => {
      const open = indexedDB.open('plantcare-web', 1);
      open.onsuccess = () => {
        const tx = open.result.transaction('plants', 'readwrite');
        tx.objectStore('plants').clear();
        tx.oncomplete = () => (open.result.close(), done());
      };
    }));
    await page.getByLabel('Photo library').setInputFiles(photo);
    await page.getByRole('button', { name: 'Check plant health' }).click();
    await text(page, 'This plant is no longer in your garden, so the result can’t be saved.');
  },
};

async function run() {
  const engine = process.env.ENGINE === 'webkit' ? 'webkit' : 'chrome';
  const browser = engine === 'webkit' ? await webkit.launch() : await chromium.launch({ channel: 'chrome' });
  const failed = [];
  let total = 0;
  try {
    const queue = Object.entries(checks).filter(([name]) => !process.env.ONLY || name.includes(process.env.ONLY));
    total = queue.length;
    // Each check has its own profile, so a few can run at once.
    const worker = async () => {
      for (let next; (next = queue.shift()); ) {
        const [name, check] = next;
        const context = await browser.newContext({
          viewport: { width: 390, height: 844 }, hasTouch: true, timezoneId: 'America/New_York', serviceWorkers: 'block',
        });
        try {
          await signIn(context, base, testId);
          await context.route('**/*', (route) =>
            new URL(route.request().url()).origin === base.origin ? route.fallback() : route.abort());
          await context.clock.install({ time: NOW });
          const page = await context.newPage();
          page.setDefaultTimeout(8000);
          const errors = [];
          page.on('pageerror', ({ message }) => {
            // WebKit reports a request cut off by a reload this way. The app counts it as a lost connection.
            if (!/api\/garden.* due to access control checks/.test(message)) errors.push(message);
          });
          await page.goto(base.href);
          await page.locator('h1').waitFor();
          await check({ page, context });
          assert.deepEqual(errors, []);
        } catch (error) {
          failed.push(name);
          console.error('FAIL · ' + name + '\n' + error.message);
        } finally {
          await context.close();
        }
      }
    };
    await Promise.all([worker(), worker(), worker()]);
  } finally {
    await browser.close();
  }
  if (failed.length) process.exitCode = 1;
  else console.log('PASS · ' + total + ' page checks in ' + engine);
}
run().catch((error) => {
  console.error(error);
  process.exitCode = 1;
});
