// Run against the local pilot Worker with an isolated browser profile.
const assert = require('node:assert/strict');
const { chromium, webkit } = require('playwright');
const testId = process.env.PLANTCARE_TEST_ID;
assert.ok(testId, 'Run the preview and tests with the same PLANTCARE_TEST_ID.');
const base = new URL(process.env.BASE_URL || 'http://127.0.0.1:8794');
assert.equal(base.hostname, '127.0.0.1');
// Playwright's WebKit offline emulator rejects navigation before a service
// worker can answer. Cut the loopback connection itself on this engine.
const useProxy = process.env.ENGINE === 'webkit';
async function localProxy() {
  const http = require('node:http');
  const upstream = base.port;
  const server = http.createServer((request, response) => {
    if (request.url.startsWith('/api/')) {
      response.writeHead(503).end();
      return;
    }
    const forward = http.request(
      {
        hostname: '127.0.0.1',
        port: upstream,
        method: request.method,
        path: request.url,
        headers: { ...request.headers, host: '127.0.0.1:' + upstream, connection: 'close' },
      },
      (incoming) => {
        response.writeHead(incoming.statusCode, incoming.headers);
        incoming.pipe(response);
      },
    );
    forward.on('error', () => response.destroy());
    request.pipe(forward);
  });
  const start = (port) => new Promise((resolve) => server.listen(port, '127.0.0.1', resolve));
  const stop = () =>
    new Promise((resolve) => {
      server.close(resolve);
      server.closeAllConnections();
    });
  await start(0);
  const port = server.address().port;
  base.port = String(port);
  return { stop, start: () => start(port) };
}
async function run() {
  const proxy = useProxy ? await localProxy() : null;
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
    });
    const errors = [];
    const take = async (page, name) => {
      await page.evaluate(() => document.fonts.ready);
      assert.ok(
        await page.evaluate(() => document.body.scrollWidth <= innerWidth),
        name + ' has horizontal overflow',
      );
      if (process.env.SCREEN_DIR)
        await page.screenshot({ path: process.env.SCREEN_DIR + '/' + name + '.png', fullPage: true });
    };
    const open = async () => {
      const page = await context.newPage();
      page.setDefaultTimeout(6500);
      page.on('pageerror', (e) => errors.push(e));
      page.on('console', (m) => {
        if (m.type() === 'error') console.warn(m.text().slice(0, 140));
      });
      await page.goto(base.origin);
      await page.getByRole('heading', { name: 'My garden' }).waitFor();
      return page;
    };
    let page = await open();
    await take(page, 'welcome');
    await page.waitForFunction(() => !!navigator.serviceWorker.controller);
    assert.ok(await page.evaluate(async () => !!(await caches.match('/'))));
    const manifest = await page.evaluate(async () => (await fetch('/manifest.webmanifest')).json());
    assert.equal(manifest.display, 'standalone');
    await page.locator('a[href="#/add"]').click();
    await take(page, 'add');
    await page.locator('.back').click();
    await page.locator('a[href="#/add"]').click();
    await page.fill('#name', 'Fern & Fig');
    await page.selectOption('#species', 'pothos');
    await page.check('#outside');
    await page.locator('#area').click();
    await take(page, 'location');
    await page.getByText('Skip for now').click();
    await page.locator('#save').click();
    await page.locator('#verdict').getByText('Check soil').waitFor();
    await page.locator('#water').dblclick();
    await page.locator('#verdict').getByText('Skip').waitFor();
    assert.equal(await page.locator('#history li').count(), 1);
    await take(page, 'detail');
    await page.locator('.back').click();
    await page.locator('.row').waitFor();
    await take(page, 'list');
    if (proxy) {
      await proxy.stop();
      // The browser itself is still online. Simulate the independent
      // connectivity indicator while actual requests have no listener.
      await context.addInitScript(() =>
        Object.defineProperty(navigator, 'onLine', { value: false, configurable: true }),
      );
    } else await context.setOffline(true);
    await page.close();
    page = await open();
    await page.getByText('Fern & Fig').click();
    await page
      .locator('#notice')
      .getByText(/Offline/)
      .waitFor();
    await page.locator('#verdict').getByText('Skip').waitFor();
    assert.equal(await page.locator('#history li').count(), 1);
    await page.locator('.back').click();
    await page.locator('a[href="#/add"]').click();
    await page.fill('#name', 'New plant');
    await page.selectOption('#species', 'species_unknown');
    assert.equal(await page.locator('#interval').count(), 0);
    await page.click('#save');
    await page.click('#water');
    await page.getByText('Watering saved.').waitFor();
    await page.locator('#past summary').click();
    await page.waitForFunction(() => document.querySelector('#day').value !== '');
    const previous = await page.locator('#day').inputValue();
    await page.click('#saveDay');
    await page.getByText(/Watering saved for/).waitFor();
    assert.equal(await page.locator('#history li').count(), 2);
    await page.getByText('Last watered today').waitFor();
    await page.reload();
    await page.locator('#verdict').getByText('Check soil').waitFor();
    await page.locator('#past summary').click();
    await page.fill('#day', previous);
    await page.click('#saveDay');
    await page.getByText(/Already logged for/).waitFor();
    assert.equal(await page.locator('#history li').count(), 2);
    await page.locator('.back').click();
    await page.emulateMedia({ colorScheme: 'dark' });
    await page.setViewportSize({ width: 320, height: 700 });
    await take(page, 'offline');
    if (proxy) {
      await proxy.start();
      await page.evaluate(() => {
        delete navigator.onLine;
        window.dispatchEvent(new Event('online'));
      });
    } else await context.setOffline(false);
    await page.locator('#notice').waitFor({ state: 'hidden' });
    await page.getByText('Fern & Fig').click();
    // Intercept in the document. WebKit can bypass page.route for requests
    // initiated in a service-worker-controlled window.
    await page.evaluate(() => {
      window.forecastHits = 0;
      window.fetch = async (input) => {
        const url = new URL(input, location.origin);
        if (url.href === 'https://api.zippopotam.us/us/00501')
          return Response.json({
            'post code': '00501',
            'country abbreviation': 'US',
            places: [
              {
                'place name': 'Test',
                'state abbreviation': 'NY',
                latitude: '10.12',
                longitude: '-15.42',
              },
            ],
          });
        if (url.hostname === 'geocoding-api.open-meteo.com') {
          const name = url.searchParams.get('name');
          if (name === 'Outage') throw Error('Offline');
          const place = (admin1) => ({
            name,
            admin1,
            country_code: 'US',
            feature_code: 'PPL',
            latitude: 10.12,
            longitude: -15.42,
          });
          return Response.json(name === 'Portland' ? { results: ['Oregon', 'Maine'].map(place) } : {});
        }
        if (
          url.origin !== location.origin ||
          url.pathname !== '/api/weather' ||
          url.searchParams.get('lat') !== '10.12' ||
          url.searchParams.get('lon') !== '-15.42'
        )
          throw Error('Unexpected request');
        window.forecastHits++;
        return Response.json({
          ok: true,
          data: {
            timezone: 'UTC',
            daily: [0, 1].map((i) => ({
              date: new Date(Date.now() + i * 86400000).toISOString().slice(0, 10),
              precipitation_sum_mm: 4,
              temperature_max_c: 19,
            })),
          },
        });
      };
    });
    await page.locator('#location').click();
    const place = page.getByLabel('Town, city or ZIP code');
    const find = page.getByText('Find area');
    const choices = page.getByRole('group', { name: 'Which one?' });
    const skip = page.getByText('Skip for now');
    await place.fill('Nowhere');
    await find.click();
    await page.getByText(/No place found/).waitFor();
    await place.fill('Outage');
    await find.click();
    await page.getByText(/Couldn’t reach the place search/).waitFor();
    await place.fill('Portland');
    await find.click();
    await choices.waitFor();
    assert.deepEqual(await choices.getByRole('button').allTextContents(), [
      'Portland, Oregon',
      'Portland, Maine',
    ]);
    assert.equal(await skip.isVisible(), false);
    await take(page, 'places');
    await place.fill('Portlan');
    await choices.waitFor({ state: 'hidden' });
    assert.equal(await skip.isVisible(), true);
    await place.fill('Portland');
    await find.click();
    await choices.getByRole('button', { name: 'Portland, Maine' }).click();
    await page.locator('dialog').getByText('Portland, Maine').waitFor();
    await page.getByText('Choose another area').click();
    await place.fill('00501');
    await find.click();
    await page.getByText('Save garden location').click();
    await page
      .locator('dialog')
      .getByText(/two extra days/)
      .waitFor();
    await page.click('#close');
    await page
      .locator('#advice')
      .getByText(/two extra days/)
      .waitFor();
    assert.equal(await page.evaluate(() => window.forecastHits), 1);
    await page.click('#weather');
    await page.getByText('Remove location').click();
    await page.click('#close');
    await page
      .locator('#advice')
      .getByText(/Set a garden location/)
      .waitFor();
    assert.deepEqual(errors, []);
    assert.ok(
      await page.evaluate(async () =>
        (
          await Promise.all(
            (await caches.keys()).map(async (k) =>
              (await (await caches.open(k)).keys()).every((r) => !r.url.includes('/api/')),
            ),
          )
        ).every(Boolean),
      ),
    );
    console.log(
      'PASS · Home, manual add, ledger, duplicate taps, offline cold start, persistence, reconnect, weather and clearing',
    );
  } finally {
    await browser.close();
    if (proxy) await proxy.stop();
  }
}
run().catch((error) => {
  console.error(error);
  process.exitCode = 1;
});
