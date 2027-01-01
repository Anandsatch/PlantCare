// Two browser profiles stand in for Safari and the Home Screen app, which keep separate storage.
// Run against the local pilot Worker. It uses the real shared garden there, and empties it first.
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
    const errors = [];
    const device = async (serviceWorkers = 'block') => {
      const context = await browser.newContext({
        viewport: { width: 390, height: 844 }, hasTouch: true, isMobile: true, serviceWorkers,
      });
      await signIn(context, base, testId, { shareGarden: true });
      const page = await context.newPage();
      page.setDefaultTimeout(8000);
      page.on('pageerror', (e) => {
        // WebKit reports a request cut off by a reload this way. The app counts it as a lost connection.
        if (!/api\/garden.* due to access control checks/.test(e.message)) errors.push(e);
      });
      return { context, page };
    };
    const safari = await device();
    const home = await device();
    const api = async (path, options = {}) => safari.context.request.fetch(base.origin + '/api/garden' + path, options);
    const listed = async () => (await (await api('')).json()).plants;
    for (const { id, revision, removed } of await listed())
      if (!removed) assert.ok((await api('/plants/' + id + '?base=' + revision, { method: 'DELETE' })).ok());

    const open = async ({ page }, path = '/') => {
      await page.goto(base.origin + '/#' + path);
      await page.reload();
    };
    /** What happens when the app is brought to the front. */
    const look = ({ page }) => page.evaluate(() => void dispatchEvent(new Event('focus')));
    const line = ({ page }) => page.locator('#shared');
    const settled = (d) => line(d).getByText('Saved to your shared garden', { exact: true }).waitFor();
    const row = ({ page }, name) => page.locator('.row', { hasText: name });
    const take = async ({ page }, name) => {
      await page.evaluate(() => document.fonts.ready);
      assert.ok(await page.evaluate(() => document.body.scrollWidth <= innerWidth), name + ' has horizontal overflow');
      if (process.env.SCREEN_DIR) await page.screenshot({ path: process.env.SCREEN_DIR + '/shared-' + name + '.png', fullPage: true });
    };
    const put = ({ page }, plants) =>
      page.evaluate(
        async (plants) => {
          const canvas = document.createElement('canvas');
          canvas.width = canvas.height = 64;
          canvas.getContext('2d').fillRect(8, 8, 30, 30);
          const blob = await new Promise((done) => canvas.toBlob(done, 'image/jpeg'));
          const photo = await blob.arrayBuffer();
          await new Promise((resolve) => {
            const request = indexedDB.open('plantcare-web', 1);
            request.onsuccess = () => {
              const tx = request.result.transaction('plants', 'readwrite');
              plants.forEach((p) => tx.objectStore('plants').put({ ...p, photo: p.photo ? photo : null }));
              tx.oncomplete = () => (request.result.close(), resolve());
            };
          });
        },
        plants,
      );
    const DAY = 86_400_000;
    const now = Date.now();
    const plant = (name, more) => ({
      id: crypto.randomUUID(), name, species: 'pothos', label: 'Pothos', indoor: true, interval: null, waterings: [], photo: null, ...more,
    });
    const fern = plant('Fern', { waterings: [now - 9 * DAY], photo: true });
    const fig = plant('Fig', { waterings: [now - 9 * DAY] });

    // Each copy has its own plant. After both connect, both have both, with the photo.
    await open(safari);
    await put(safari, [fern]);
    await open(safari);
    await settled(safari);
    await take(safari, 'saved');
    await open(home);
    await put(home, [fig]);
    await open(home);
    await row(home, 'Fern').waitFor();
    await settled(home);
    assert.ok(await row(home, 'Fern').locator('img').evaluate((img) => img.decode().then(() => img.src.startsWith('blob:') && img.naturalWidth === 64)));
    await look(safari);
    await row(safari, 'Fig').waitFor();

    // Both change one plant while offline. Nothing is lost.
    for (const d of [safari, home]) await d.context.setOffline(true);
    await safari.page.goto(base.origin + '/#/plant/' + fern.id);
    await safari.page.locator('#water').click();
    await safari.page.getByText('Watering saved.').waitFor();
    await home.page.goto(base.origin + '/#/plant/' + fern.id);
    await home.page.locator('#past summary').click();
    await home.page.locator('#saveDay').click();
    await home.page.getByText(/Watering saved for/).waitFor();
    await home.page.goto(base.origin + '/#/');
    await line(home).getByText('1 plant has changes waiting.').waitFor();
    await take(home, 'waiting');
    for (const d of [safari, home, safari]) {
      await d.context.setOffline(false);
      await d.page.goto(base.origin + '/#/');
      await look(d);
      await settled(d);
    }
    for (const d of [safari, home]) {
      await look(d);
      await d.page.goto(base.origin + '/#/plant/' + fern.id);
      await d.page.waitForFunction(() => document.querySelectorAll('#history li').length === 3);
    }

    // A change elsewhere doesn't touch a form that is being filled in, and both edits stay.
    await home.page.goto(base.origin + '/#/edit/' + fig.id);
    await home.page.fill('#name', 'Figaro');
    await safari.page.goto(base.origin + '/#/edit/' + fig.id);
    await safari.page.locator('#own').check();
    await safari.page.fill('#interval', '12');
    await safari.page.click('#save');
    await safari.page.getByText('Your schedule: every 12 days.').waitFor();
    await safari.page.goto(base.origin + '/#/');
    await settled(safari);
    await look(home);
    await home.page.waitForTimeout(800);
    assert.equal(await home.page.inputValue('#name'), 'Figaro');
    await home.page.click('#save');
    await home.page.getByText('Your schedule: every 12 days.').waitFor();
    await home.page.goto(base.origin + '/#/');
    await settled(home);
    await look(safari);
    await row(safari, 'Figaro').waitFor();

    // A removal reaches the other copy, which is looking at that plant.
    await home.page.goto(base.origin + '/#/plant/' + fig.id);
    await safari.page.goto(base.origin + '/#/plant/' + fig.id);
    await safari.page.locator('#remove [data-act="ask"]').click();
    await safari.page.getByText('It leaves your shared garden too, on every device.').waitFor();
    await safari.page.waitForTimeout(600);
    await take(safari, 'remove');
    await safari.page.locator('#remove [data-act="remove"]').click();
    await settled(safari);
    await look(home);
    await home.page.getByText('Figaro is no longer in your garden.').waitFor();

    // A server failure partway says so, keeps the change, and recovers.
    await safari.context.route('**/api/garden/plants/**', (route) => route.fulfill({ status: 503, json: {} }));
    await safari.page.goto(base.origin + '/#/edit/' + fern.id);
    await safari.page.fill('#name', 'Fernanda');
    await safari.page.click('#save');
    await safari.page.getByRole('heading', { name: 'Fernanda' }).waitFor();
    await safari.page.goto(base.origin + '/#/');
    await line(safari).getByText('Couldn’t update your shared garden. 1 plant has changes waiting.').waitFor();
    await safari.context.unroute('**/api/garden/plants/**');
    await look(safari);
    await settled(safari);

    // An ended session asks for the password. The plants stay in view.
    await home.context.clearCookies();
    await look(home);
    await line(home).getByText('Sign in to update your shared garden.').waitFor();
    assert.equal(await row(home, 'Fern').count(), 1);
    const link = line(home).getByRole('link', { name: 'Sign in' });
    assert.ok((await link.boundingBox()).height >= 44);
    await home.page.setViewportSize({ width: 320, height: 700 });
    await home.page.emulateMedia({ colorScheme: 'dark' });
    await take(home, 'signin-dark-320');
    await link.click();
    await home.page.getByLabel('Password').fill('local-only-' + testId);
    await home.page.getByRole('button', { name: 'Sign in' }).click();
    await settled(home);

    // A new phone gets the garden by signing in. So does one whose storage was cleared.
    const fresh = await device();
    await open(fresh);
    await row(fresh, 'Fern').waitFor();
    await settled(fresh);
    await fresh.page.evaluate(
      () =>
        new Promise((resolve) => {
          const request = indexedDB.open('plantcare-web', 1);
          request.onsuccess = () => {
            const tx = request.result.transaction('plants', 'readwrite');
            tx.objectStore('plants').clear();
            tx.oncomplete = () => (request.result.close(), resolve());
          };
        }),
    );
    await open(fresh);
    await row(fresh, 'Fern').waitFor();
    assert.deepEqual((await listed()).filter((p) => !p.removed).map((p) => p.id), [fern.id]);

    // With its offline copy, the app opens without a connection, takes changes and shares them later.
    // Playwright can't take a service worker offline in WebKit. garden.browser.cjs covers opening there.
    if (process.env.ENGINE !== 'webkit') {
      const phone = await device('allow');
      await open(phone);
      await row(phone, 'Fern').waitFor();
      await settled(phone);
      await phone.page.waitForFunction(() => !!navigator.serviceWorker.controller);
      await phone.page.close();
      await phone.context.setOffline(true);
      phone.page = await phone.context.newPage();
      phone.page.setDefaultTimeout(8000);
      await phone.page.goto(base.origin + '/');
      await row(phone, 'Fern').waitFor();
      await phone.page.getByText('Offline. You can still add plants and log watering.').waitFor();
      assert.equal(await phone.page.getByText('Offline launch unavailable').count(), 0);
      assert.ok(await row(phone, 'Fern').locator('img').evaluate((img) => img.decode().then(() => img.naturalWidth === 64)));
      await phone.page.goto(base.origin + '/#/edit/' + fern.id);
      await phone.page.fill('#name', 'Fern offline');
      await phone.page.click('#save');
      await phone.page.getByRole('heading', { name: 'Fern offline' }).waitFor();
      await phone.page.goto(base.origin + '/#/');
      await line(phone).getByText('1 plant has changes waiting.').waitFor();
      await take(phone, 'offline');
      await phone.context.setOffline(false);
      await settled(phone);
      await look(fresh);
      await row(fresh, 'Fern offline').waitFor();
    }

    assert.deepEqual(errors, []);
    console.log('PASS · Shared garden: first connection, photo, both offline, open form, both edit, remove, server failure, session, new phone, cleared storage, opening offline');
  } finally {
    await browser.close();
  }
}
run().catch((error) => {
  console.error(error);
  process.exitCode = 1;
});
