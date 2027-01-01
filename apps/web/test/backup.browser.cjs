// Run against the local pilot Worker with isolated browser profiles.
const assert = require('node:assert/strict');
const { readFile } = require('node:fs/promises');
const { chromium, webkit } = require('playwright');
const { signIn } = require('./sign-in.cjs');
const testId = process.env.PLANTCARE_TEST_ID;
assert.ok(testId, 'Run the preview and tests with the same PLANTCARE_TEST_ID.');
const base = new URL(process.env.BASE_URL || 'http://127.0.0.1:8794');
assert.equal(base.hostname, '127.0.0.1');
const ROSE = '3f0e8a52-6d1b-4c7e-9a55-0b9f3d2c1e4a';
const FERN = '9b2d7c10-1f4e-4b6a-8c3d-7e5f6a1b2c3d';
const LATE = '5c1a9e34-2b7d-4f60-a1c8-4d3e2f1a0b9c';
const HOSTILE = '<img src=x onerror=window.hacked=1>';
const LONG = 'Bartholomewthemagnificentmonstera'.repeat(2).slice(0, 64);

async function run() {
  const browser =
    process.env.ENGINE === 'webkit'
      ? await webkit.launch()
      : await chromium.launch({ channel: 'chrome' });
  const errors = [];
  /** Each phone has its own storage. `share` stands in for the system share sheet. */
  const phone = async (options = {}) => {
    const context = await browser.newContext({
      viewport: { width: 390, height: 844 },
      hasTouch: true,
      isMobile: true,
      timezoneId: 'America/New_York',
      ...options,
    });
    await signIn(context, base, testId);
    await context.addInitScript(() => {
      window.shared = [];
      window.shareResult = null;
      navigator.canShare = (data) => !window.noShare && data.files.every((f) => f instanceof File);
      navigator.share = async (data) => {
        if (!navigator.userActivation.isActive) throw new DOMException('No tap', 'NotAllowedError');
        window.shared.push({ keys: Object.keys(data), name: data.files[0].name, text: await data.files[0].text() });
        await new Promise((resolve) => setTimeout(resolve, 100));
        if (window.shareResult) throw new DOMException('Share', window.shareResult);
      };
    });
    const page = await context.newPage();
    page.setDefaultTimeout(6500);
    page.on('pageerror', (e) => errors.push(e));
    await page.goto(base.origin);
    await page.getByRole('heading', { name: 'My garden' }).waitFor();
    return page;
  };
  const take = async (page, name) => {
    await page.evaluate(() => document.fonts.ready);
    await page.waitForFunction(() => [...document.images].every((i) => i.complete && i.naturalWidth));
    assert.ok(
      await page.evaluate(() => document.body.scrollWidth <= innerWidth),
      name + ' has horizontal overflow',
    );
    if (process.env.SCREEN_DIR)
      await page.screenshot({ path: process.env.SCREEN_DIR + '/' + name + '.png', fullPage: true });
  };
  /** Add plants behind the page's back, as another tab would. A null photo stays null. */
  const put = (page, plants) =>
    page.evaluate(async (plants) => {
      const canvas = document.createElement('canvas');
      canvas.width = 1024;
      canvas.height = 700;
      const ctx = canvas.getContext('2d');
      ctx.fillStyle = '#5b8a5f';
      ctx.fillRect(0, 0, 1024, 700);
      ctx.fillStyle = '#faf6ee';
      ctx.fillRect(300, 200, 400, 300);
      const blob = await new Promise((resolve) => canvas.toBlob(resolve, 'image/jpeg', 0.78));
      const photo = await blob.arrayBuffer();
      const db = await new Promise((resolve) => {
        const open = indexedDB.open('plantcare-web', 1);
        open.onsuccess = () => resolve(open.result);
      });
      const tx = db.transaction('plants', 'readwrite');
      for (const plant of plants) tx.objectStore('plants').put({ ...plant, photo: plant.photo && photo });
      await new Promise((resolve) => (tx.oncomplete = resolve));
      db.close();
    }, plants);
  const garden = (page) =>
    page.evaluate(async () => {
      const db = await new Promise((resolve) => {
        const open = indexedDB.open('plantcare-web', 1);
        open.onsuccess = () => resolve(open.result);
      });
      const plants = await new Promise((resolve) => {
        db.transaction('plants').objectStore('plants').getAll().onsuccess = (e) => resolve(e.target.result);
      });
      db.close();
      const hex = async (photo) =>
        photo && [...new Uint8Array(await crypto.subtle.digest('SHA-256', photo))].join();
      return Promise.all(plants.map(async (p) => ({ ...p, photo: await hex(p.photo) })));
    });
  try {
    const now = Date.now();
    const plant = (id, name, more = {}) => ({
      id,
      name,
      species: 'pothos',
      label: 'Pothos',
      indoor: true,
      interval: null,
      waterings: [now - 3 * 86400000],
      photo: true,
      ...more,
    });
    const noon = Date.parse('2026-02-22T12:00:00-05:00');
    const checks = [{ at: now - 5000, heading: HOSTILE, detail: '80% confidence', steps: ['Check the leaves'] }];
    const old = await phone();
    const link = (page) => page.getByRole('link', { name: 'Back up or restore' });
    const saveButton = (page) => page.getByRole('button', { name: /^Back up/ });
    assert.ok((await link(old).boundingBox()).height >= 44);
    await take(old, 'home-empty');
    await link(old).click();
    await old.getByText('Your garden is empty, so there’s nothing to back up yet.').waitFor();
    assert.equal(await saveButton(old).count(), 0);
    await take(old, 'backup-empty');

    // Back up through the share sheet.
    await put(old, [
      plant(ROSE, 'Rosie', { interval: 9, waterings: [noon, now - 3 * 86400000], dateOnly: { [noon]: '2026-02-22' }, checks }),
      plant(FERN, HOSTILE, { soilCheck: { feel: 'dry', at: now - 1000, recheck: now - 2000 }, photo: null }),
    ]);
    await old.locator('.back').click();
    await take(old, 'home');
    await link(old).click();
    await old.getByRole('heading', { name: 'Back up or restore' }).waitFor();
    assert.equal(await old.title(), 'Back up or restore · PlantCare');
    await old.getByRole('button', { name: 'Back up 2 plants' }).waitFor();
    await old.getByText(/not protected by a password/).waitFor();
    await old.getByText(/location and forecast settings are not included/).waitFor();
    await take(old, 'backup');
    await old.evaluate(() => (window.shareResult = 'AbortError'));
    await saveButton(old).click();
    await old.waitForFunction(() => window.shared.length === 1);
    await old.waitForTimeout(250);
    const status = old.locator('#backup [role="status"]').first();
    assert.equal(await status.textContent(), '');
    await old.evaluate(() => (window.shareResult = 'DataError'));
    // A share the browser refuses becomes a download.
    await Promise.all([old.waitForEvent('download'), saveButton(old).click()]);
    await old.getByText(/Backup file downloaded/).waitFor();
    await old.evaluate(() => (window.shareResult = null));
    await saveButton(old).dblclick();
    await old.getByText(/Backup file sent/).waitFor();
    await take(old, 'backup-sent');
    const shared = await old.evaluate(() => window.shared);
    assert.equal(shared.length, 3);
    assert.deepEqual(shared[2].keys, ['files']);
    assert.match(shared[2].name, /^PlantCare backup \d{4}-\d\d-\d\d\.json$/);
    const backup = shared[2].text;
    // Without a share sheet for files, the same file downloads.
    await old.evaluate(() => (window.noShare = true));
    const [download] = await Promise.all([old.waitForEvent('download'), saveButton(old).click()]);
    assert.equal(download.suggestedFilename(), shared[2].name);
    assert.equal(await readFile(await download.path(), 'utf8'), backup);
    await old.getByText(/Backup file downloaded/).waitFor();

    const choose = async (page, text, name = 'backup.json') => {
      const chooser = page.waitForEvent('filechooser');
      await page.getByRole('button', { name: 'Choose a backup file' }).click();
      await (await chooser).setFiles({ name, mimeType: 'application/json', buffer: Buffer.from(text) });
    };
    const preview = (page) => page.locator('.backup-preview');
    const confirm = (page) => page.locator('[data-confirm]');
    const box = (page) => page.getByRole('checkbox', { name: /Replace the plants already in your garden/ });
    const change = (edit) => {
      const data = JSON.parse(backup);
      edit(data);
      return JSON.stringify(data);
    };

    // A new phone starts from the empty garden.
    const next = await phone({ viewport: { width: 320, height: 640 }, colorScheme: 'dark' });
    await link(next).click();
    await next.getByText(/saved on this device and in your shared garden/).waitFor();
    // Nothing here is a usable backup, so nothing is previewed or saved.
    for (const [text, message] of [
      [backup.slice(0, -30), /damaged or isn’t a PlantCare backup/],
      ['{"name":"other","version":"1.0.0"}', /isn’t a PlantCare backup/],
      [change((d) => (d.version = 2)), /newer version of PlantCare/],
      [change((d) => (d.plants[0].id = '"><img src=x onerror=window.hacked=1>')), /This backup is damaged/],
      [change((d) => (d.plants[1].id = d.plants[0].id)), /This backup is damaged/],
      [change((d) => (d.plants[1].photo = Buffer.from('GIF89a').toString('base64'))), /This backup is damaged/],
    ]) {
      await choose(next, text);
      await next.locator('#backup').getByText(message).waitFor();
      assert.equal(await preview(next).isVisible(), false);
    }
    await take(next, 'restore-refused');
    assert.deepEqual(await garden(next), []);
    await choose(next, backup);
    await preview(next).getByRole('heading', { name: '2 new plants', exact: true }).waitFor();
    assert.ok(await next.evaluate(() => document.activeElement.matches('.backup-preview h3')));
    await preview(next).getByText(HOSTILE).waitFor();
    assert.equal(await box(next).isVisible(), false);
    await take(next, 'restore-new');
    assert.deepEqual(await garden(next), []);
    await next.getByRole('button', { name: 'Cancel' }).click();
    assert.equal(await preview(next).isVisible(), false);
    await choose(next, backup);
    // A failure on the last plant saves none of them. The preview stays, ready to try again.
    await next.evaluate(() => {
      window.realPut = IDBObjectStore.prototype.put;
      let calls = 0;
      IDBObjectStore.prototype.put = function (...args) {
        const request = window.realPut.apply(this, args);
        if (this.name !== 'plants') return request;
        if (++calls === 2) this.transaction.abort();
        return request;
      };
    });
    await confirm(next).click();
    await next.getByText(/Couldn’t save on this device. Nothing was changed/).waitFor();
    assert.deepEqual(await garden(next), []);
    await take(next, 'restore-failed');
    await next.evaluate(() => {
      IDBObjectStore.prototype.put = window.realPut;
    });
    assert.equal(await confirm(next).textContent(), 'Add 2 plants');
    await confirm(next).dblclick();
    await preview(next).getByRole('heading', { name: '2 plants added', exact: true }).waitFor();
    await next.getByRole('button', { name: 'Back up 2 plants' }).waitFor();
    assert.equal(await next.locator('#backup [role="status"]').first().textContent(), '');
    await take(next, 'restore-done');
    // Photos are compared by hash, everything else field by field.
    assert.deepEqual(await garden(next), await garden(old));
    await next.getByRole('link', { name: 'Open my garden' }).click();
    await next.locator('.row').getByText(HOSTILE).waitFor();
    assert.equal(await next.evaluate(() => window.hacked), undefined);

    // Existing plants stay untouched unless replacing is chosen.
    const mine = plant(ROSE, 'Rosie the second', { waterings: [now - 1000] });
    await put(next, [mine]);
    await next.evaluate((id) => {
      const open = indexedDB.open('plantcare-web', 1);
      open.onsuccess = () => {
        open.result.transaction('plants', 'readwrite').objectStore('plants').delete(id);
        open.result.close();
      };
    }, FERN);
    const three = change((d) => d.plants.push({ ...d.plants[0], id: LATE, name: LONG }));
    await link(next).click();
    await choose(next, three);
    await preview(next).getByRole('heading', { name: '2 new plants, 1 already in your garden' }).waitFor();
    await preview(next).getByText('Rosie the second (“Rosie” in the file)').waitFor();
    assert.equal(await box(next).isChecked(), false);
    await take(next, 'restore-mixed');
    // This plant appears after the preview. It must survive, and the result says so.
    await put(next, [plant(FERN, 'Added meanwhile')]);
    await confirm(next).click();
    await preview(next).getByRole('heading', { name: '1 plant added', exact: true }).waitFor();
    await preview(next).getByText('2 plants already in your garden stayed as they were.').waitFor();
    await take(next, 'restore-kept');
    const names = async () => Object.fromEntries((await garden(next)).map((p) => [p.id, p.name]));
    assert.deepEqual(await names(), { [ROSE]: 'Rosie the second', [FERN]: 'Added meanwhile', [LATE]: LONG });
    await choose(next, backup);
    await preview(next).getByRole('heading', { name: 'No new plants, 2 already in your garden' }).waitFor();
    await next.getByRole('button', { name: 'No new plants to add' }).waitFor();
    assert.equal(await confirm(next).isDisabled(), true);
    // The whole label works from the keyboard and by touch.
    await box(next).focus();
    await next.keyboard.press('Space');
    assert.equal(await confirm(next).textContent(), 'Replace 2 plants');
    await take(next, 'restore-replace');
    await confirm(next).click();
    await preview(next).getByRole('heading', { name: '0 plants added, 2 replaced' }).waitFor();
    const [before, after] = [await garden(old), await garden(next)];
    assert.deepEqual(after.filter((p) => p.id !== LATE), before);
    await choose(next, change((d) => (d.plants = [])));
    await preview(next).getByRole('heading', { name: 'This backup has no plants' }).waitFor();
    // Leaving the page drops the preview.
    await next.locator('.back').click();
    await next.locator('.row').first().waitFor();
    await next.setViewportSize({ width: 320, height: 640 });
    await take(next, 'home-dark');
    assert.deepEqual(errors, []);
    console.log('PASS · Share, cancel, download, refused files, preview, failed save, restore and replace');
  } finally {
    await browser.close();
  }
}
run().catch((error) => {
  console.error(error);
  process.exitCode = 1;
});
