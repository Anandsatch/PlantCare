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
        await page.screenshot({ path: process.env.SCREEN_DIR + '/full-photo-' + name + '.png', fullPage: false });
    };
    const id = (n) => '00000000-0000-4000-8000-00000000000' + n;
    await page.goto(base.origin);
    await page.getByRole('heading', { name: 'My garden' }).waitFor();
    // A tall photo with a marked top and bottom, a wide one, and a plant without a photo.
    await page.evaluate(async (ids) => {
      const draw = async (width, height) => {
        const canvas = Object.assign(document.createElement('canvas'), { width, height });
        const ink = canvas.getContext('2d');
        ink.fillStyle = '#7d9a6a';
        ink.fillRect(0, 0, width, height);
        ink.fillStyle = '#c0392b';
        ink.fillRect(0, 0, width, 40);
        ink.fillStyle = '#2255aa';
        ink.fillRect(0, height - 40, width, 40);
        return (await new Promise((done) => canvas.toBlob(done, 'image/jpeg'))).arrayBuffer();
      };
      const photos = [await draw(768, 1024), await draw(1024, 500), null, await draw(768, 1024)];
      await new Promise((resolve) => {
        const open = indexedDB.open('plantcare-web', 1);
        open.onsuccess = () => {
          const tx = open.result.transaction('plants', 'readwrite');
          photos.forEach((photo, i) =>
            tx.objectStore('plants').put({
              id: ids[i], name: '<b>Orla</b>', species: 'pothos', label: 'Pothos', indoor: true, interval: null, waterings: [], photo,
            }),
          );
          tx.oncomplete = () => (open.result.close(), resolve());
        };
      });
    }, [id(1), id(2), id(3), id(4)]);
    const visit = async (n) => {
      await page.goto(base.origin + '/#/plant/' + id(n));
      await page.locator('#water').waitFor();
    };
    const open = page.getByRole('button', { name: 'View full photo of <b>Orla</b>' });
    const viewer = page.getByRole('dialog', { name: 'Photo of <b>Orla</b>' });
    const close = viewer.getByRole('button', { name: 'Close' });
    // The whole photo is on screen in its own shape, clear of the Close button.
    const whole = async () => {
      await viewer.waitFor();
      const box = await viewer.locator('img').evaluate(async (img) => {
        await img.decode();
        const { x, y, width, height, right, bottom } = img.getBoundingClientRect();
        return { x, y, width, height, right, bottom, ratio: img.naturalWidth / img.naturalHeight, w: innerWidth, h: innerHeight };
      });
      assert.ok(box.x >= 0 && box.y >= 0 && box.right <= box.w && box.bottom <= box.h, 'off screen ' + JSON.stringify(box));
      assert.ok(Math.abs(box.width / box.height - box.ratio) < 0.02, 'cropped or stretched ' + JSON.stringify(box));
      assert.ok(box.width >= box.w * 0.85 || box.height >= box.h * 0.75, 'too small ' + JSON.stringify(box));
      const button = await close.boundingBox();
      assert.ok(button.height >= 44 && button.width >= 44, 'small Close button');
      assert.ok(button.y + button.height <= box.y, 'Close covers the photo');
    };

    // Tap the photo to see all of it. Close, Escape and a tap beside the photo all return to the plant.
    await visit(1);
    await take('plant');
    await open.tap();
    await whole();
    await take('tall');
    await close.tap();
    await viewer.waitFor({ state: 'hidden' });
    await open.press('Enter');
    await whole();
    await page.keyboard.press('Escape');
    await viewer.waitFor({ state: 'hidden' });
    assert.ok(await open.evaluate((button) => button === document.activeElement), 'focus returns to the photo');
    await open.tap();
    await whole();
    await viewer.locator('img').tap();
    assert.ok(await viewer.isVisible(), 'a tap on the photo keeps it open');
    await page.touchscreen.tap(195, 835);
    await viewer.waitFor({ state: 'hidden' });
    assert.ok(page.url().endsWith(id(1)));

    // Another tab changes the photo and name while this one shows it. Then the photo is taken away.
    const other = await context.newPage();
    await other.goto(base.origin);
    const change = (from, name) =>
      other.evaluate(
        ([from, to, name]) =>
          new Promise((resolve) => {
            const open = indexedDB.open('plantcare-web', 1);
            open.onsuccess = () => {
              const tx = open.result.transaction('plants', 'readwrite');
              const plants = tx.objectStore('plants');
              plants.get(from).onsuccess = ({ target: { result: source } }) =>
                (plants.get(to).onsuccess = ({ target: { result: old } }) => plants.put({ ...old, name, photo: source.photo }));
              tx.oncomplete = () => (open.result.close(), resolve());
            };
          }),
        [id(from), id(1), name],
      );
    const refresh = () => page.evaluate(() => window.dispatchEvent(new Event('focus')));
    await open.tap();
    await whole();
    await change(2, 'Olga');
    await refresh();
    const renamed = page.getByRole('dialog', { name: 'Photo of Olga' });
    await renamed.waitFor();
    await page.waitForFunction(() => document.querySelector('#fullPhoto img').naturalWidth === 1024);
    await renamed.getByRole('button', { name: 'Close' }).tap();
    await page.getByRole('button', { name: 'View full photo of Olga' }).tap();
    await renamed.waitFor();
    await change(3, 'Olga');
    await refresh();
    await renamed.waitFor({ state: 'hidden' });
    await page.locator('.portrait img.specimen').waitFor();
    assert.equal(await page.locator('.portrait button').count(), 0);
    await change(4, '<b>Orla</b>');
    await refresh();
    await open.waitFor();
    await other.close();

    // Leaving with the photo open leaves nothing over the next page.
    await open.tap();
    await whole();
    await page.evaluate(() => (location.hash = '/'));
    await page.locator('.row').first().waitFor();
    assert.equal(await page.locator('dialog[open]').count(), 0);

    // A wide photo, a narrow dark screen, and a phone on its side.
    await page.emulateMedia({ colorScheme: 'dark' });
    await visit(2);
    await open.tap();
    await whole();
    await take('wide-dark');
    await close.tap();
    await visit(1);
    for (const [width, height] of [[320, 568], [844, 390]]) {
      await page.setViewportSize({ width, height });
      await open.tap();
      await whole();
      await take('tall-dark-' + width);
      await close.tap();
    }

    // The placeholder drawing has nothing more to show.
    await visit(3);
    await page.locator('.portrait img.specimen').waitFor();
    assert.equal(await page.locator('.portrait button').count(), 0);

    assert.deepEqual(errors, []);
    console.log('PASS · Full photo: tall, wide, narrow, sideways, close, Escape, tap beside, leave, no photo');
  } finally {
    await browser.close();
  }
}
run().catch((error) => {
  console.error(error);
  process.exitCode = 1;
});
