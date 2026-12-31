// Run against the local pilot Worker with an isolated browser profile.
const assert = require('node:assert/strict');
const { chromium, webkit } = require('playwright');
const { signIn } = require('./sign-in.cjs');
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
    });
    await signIn(context, base, testId);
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
    const chip = page.locator('#verdict');
    const soil = page.locator('#soil');
    const answer = (name) => soil.getByRole('button', { name });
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
    const ask = chip.getByRole('button', { name: 'Check soil' });
    assert.ok((await ask.boundingBox()).height >= 44);
    assert.equal(await ask.getAttribute('aria-expanded'), 'false');
    await ask.click();
    assert.equal(await ask.getAttribute('aria-expanded'), 'true');
    await soil.getByText('I’m not sure').click();
    await soil.getByText(/wooden stick/).waitFor();
    await take(page, 'soil');
    await answer(/^Damp/).click();
    await chip.getByText('All set').waitFor();
    await page.getByText(/You found damp soil on .*Check again on/).waitFor();
    assert.equal(await soil.isVisible(), false);
    await take(page, 'soil-damp');
    await page.reload();
    await chip.getByText('All set').waitFor();
    await page.locator('.back').click();
    await page.locator('#settled .row').waitFor();
    await page.locator('.row a').click();
    // The check before it isn't known after leaving the page.
    await page.getByText('Remove soil check').click();
    await ask.click();
    await answer(/^Wet/).click();
    await page.getByText(/You found wet soil.*make sure the pot drains/).waitFor();
    await page.getByText('Undo soil check').click();
    await ask.click();
    // The second tap must not reach "I watered it", which takes the same place.
    await answer(/^Dry/).dblclick();
    await soil.getByText('Time to water').waitFor();
    await take(page, 'soil-dry');
    await answer('I’ll do it later').click();
    await chip.getByText('Water today').waitFor();
    assert.deepEqual((await saved()).waterings, []);
    await page.getByText('Undo soil check').click();
    await ask.click();
    // A failed save keeps the question open and the label unchanged.
    await page.evaluate(() => {
      window.realPut = IDBObjectStore.prototype.put;
      IDBObjectStore.prototype.put = function () {
        this.transaction.abort();
      };
    });
    await answer(/^Dry/).click();
    await soil.getByText(/Couldn’t save this change/).waitFor();
    await ask.waitFor();
    await page.evaluate(() => {
      IDBObjectStore.prototype.put = window.realPut;
    });
    await answer(/^Dry/).click();
    await answer('I watered it').dblclick();
    await chip.getByText('All set').waitFor();
    assert.equal((await saved()).waterings.length, 1);
    assert.equal((await saved()).soilCheck, undefined);
    await page.locator('#water').click();
    await page.getByText('Already logged just now.').waitFor();
    // A plant that is due offers the same check, and it can be closed without an answer.
    const { waterings } = await saved();
    await saved({ waterings: [Date.now() - 11 * 86400000] });
    await page.reload();
    await chip.getByText('Needs water, 1 day late').waitFor();
    await chip.getByText(/^Due .* Last watered /).waitFor();
    await take(page, 'due');
    await chip.getByRole('button', { name: 'I watered it' }).dblclick();
    await chip.getByText('All set').waitFor();
    assert.equal((await saved()).waterings.length, 2);
    await saved({ waterings: [Date.now() - 11 * 86400000] });
    await page.reload();
    await page.getByText('Check the soil first').click();
    await page.getByText('Close soil check').click();
    assert.equal(await soil.isVisible(), false);
    await page.getByText('Check the soil first').click();
    await answer(/^Damp/).click();
    await chip.getByText('All set').waitFor();
    // Due at the end of today: it needs water from the start of the day.
    const tonight = await page.evaluate(() => {
      const date = new Date();
      return +new Date(date.getFullYear(), date.getMonth(), date.getDate(), 23, 59, 59, 999);
    });
    await saved({ waterings: [tonight - 10 * 86400000], soilCheck: undefined });
    await page.reload();
    await chip.getByText('Water today').waitFor();
    // Waiting for the date we suggested is not late.
    const now = Date.now();
    await saved({
      waterings: [now - 13 * 86400000],
      soilCheck: { feel: 'damp', at: now - 3 * 86400000 - 1000 },
    });
    await page.reload();
    await ask.click();
    await answer(/^Dry/).click();
    await soil.getByText('Time to water').waitFor();
    await answer('I’ll do it later').click();
    await chip.getByText('Water today').waitFor();
    await page.getByText('Undo soil check').click();
    await ask.waitFor();
    assert.equal((await saved()).soilCheck.feel, 'damp');
    // A species without a schedule rests after watering.
    const { species } = await saved();
    await saved({ species: 'aloe_vera', waterings: [], soilCheck: undefined });
    await page.reload();
    await ask.waitFor();
    await page.locator('#water').click();
    await chip.getByText('All set').waitFor();
    await page.getByText(/No preset schedule for this species\. Check the soil again on /).waitFor();
    await take(page, 'resting');
    await saved({ species });
    await saved({ waterings, soilCheck: undefined });
    await page.reload();
    assert.equal(await page.locator('#history li').count(), 1);
    await take(page, 'detail');
    // Edit the name and schedule. Cancel and a failed save change nothing.
    const unedited = await saved();
    const openEdit = () => page.getByRole('link', { name: 'Edit Fern & Fig' }).click();
    await openEdit();
    assert.equal(await page.locator('#name').inputValue(), 'Fern & Fig');
    assert.equal(await page.locator('#days').isVisible(), false);
    await page.getByText('Every 10 days for Pothos, adjusted for rain and heat.').waitFor();
    await take(page, 'edit');
    await page.fill('#name', 'Nobody');
    await page.getByRole('link', { name: 'Cancel' }).click();
    await openEdit();
    await page.fill('#name', ' Fig <i> ');
    await page.getByLabel('My own').check();
    assert.equal(await page.locator('#interval').inputValue(), '10');
    await page.getByText('Rain and heat won’t change it. Counts from the last watering.').waitFor();
    for (const wrong of ['', '0', '2.5', '91']) {
      await page.fill('#interval', wrong);
      await page.click('#save');
      assert.equal(await page.locator('#interval').evaluate((field) => field.validity.valid), false);
    }
    await page.fill('#interval', '12');
    await take(page, 'edit-own');
    await page.evaluate(() => {
      window.realPut = IDBObjectStore.prototype.put;
      IDBObjectStore.prototype.put = function () {
        this.transaction.abort();
      };
    });
    await page.click('#save');
    await page.getByText(/Couldn’t save on this device/).waitFor();
    assert.equal(await page.locator('#name').inputValue(), ' Fig <i> ');
    await page.evaluate(() => {
      IDBObjectStore.prototype.put = window.realPut;
    });
    assert.deepEqual(await saved(), unedited);
    await page.click('#save');
    await page.getByRole('heading', { name: 'Fig <i>', exact: true }).waitFor();
    await page.getByText('Your schedule: every 12 days.').waitFor();
    await take(page, 'edited');
    await page.reload();
    await page.getByRole('heading', { name: 'Fig <i>', exact: true }).waitFor();
    assert.deepEqual(await saved(), { ...unedited, name: 'Fig <i>', interval: 12 });
    // Back to the automatic schedule and the old name.
    await page.getByRole('link', { name: 'Edit Fig <i>' }).click();
    assert.equal(await page.locator('#interval').inputValue(), '12');
    await page.getByLabel('Automatic').check();
    await page.fill('#name', 'Fern & Fig');
    await page.click('#save');
    await page.getByRole('heading', { name: 'Fern & Fig', exact: true }).waitFor();
    assert.deepEqual(await saved(), unedited);
    // Without a name, the plant goes by its species, and the page doesn't say it twice.
    await openEdit();
    await page.fill('#name', '   ');
    await page.click('#save');
    await page.getByRole('heading', { name: 'Pothos', exact: true }).waitFor();
    assert.deepEqual(await saved(), { ...unedited, name: 'Pothos' });
    assert.equal(await page.locator('.detail p.species').textContent(), 'Outdoors');
    await page.getByRole('link', { name: 'Edit Pothos' }).click();
    await page.fill('#name', 'Fern & Fig');
    await page.click('#save');
    await page.getByRole('heading', { name: 'Fern & Fig', exact: true }).waitFor();
    assert.deepEqual(await saved(), unedited);
    await page.locator('.back').click();
    await page.locator('.row').waitFor();
    await take(page, 'list');
    // Quick updates from the garden page, with three more plants.
    const DAY = 86400000;
    const restore = await saved();
    await page.evaluate(
      ([day, first]) =>
        new Promise((resolve) => {
          const open = indexedDB.open('plantcare-web', 1);
          open.onsuccess = () => {
            const tx = open.result.transaction('plants', 'readwrite');
            const add = (id, name, ago) =>
              tx.objectStore('plants').put({ ...first, id, name, waterings: [Date.now() - ago * day] });
            add('zz-late', 'Zed <b>', 13);
            add('zz-due', 'Basil', 11);
            add('zz-check', 'Alba', 6);
            tx.oncomplete = () => {
              open.result.close();
              resolve();
            };
          };
        }),
      [DAY, restore],
    );
    await page.reload();
    const names = (section) => page.locator(section + ' .row h3').allTextContents();
    const row = (name) => page.locator('.row', { hasText: name });
    const sheet = page.locator('#sheet');
    const label = (name) => row(name).locator('button.chip');
    const settle = () => page.waitForTimeout(600);
    const toast = page.locator('#undo');
    const entries = (id) =>
      page.evaluate(
        (id) =>
          new Promise((resolve) => {
            const open = indexedDB.open('plantcare-web', 1);
            open.onsuccess = () => {
              open.result.transaction('plants').objectStore('plants').get(id).onsuccess = (event) => {
                open.result.close();
                resolve(event.target.result);
              };
            };
          }),
        id,
      );
    await label('Zed').getByText('Water · 3 days late').waitFor();
    assert.deepEqual(await names('#watering'), ['Zed <b>', 'Basil']);
    assert.deepEqual(await names('#checking'), ['Alba']);
    assert.deepEqual(await names('#settled'), ['Fern & Fig']);
    const due = page.locator('#due');
    await due.getByText('2 plants need water').waitFor();
    await due.getByText('Zed <b> is 3 days late. Basil is 1 day late.').waitFor();
    assert.ok((await label('Zed').boundingBox()).height >= 44);
    assert.equal(await label('Zed').getAttribute('aria-label'), 'Water · 3 days late, Zed <b>');
    await take(page, 'urgent');
    // One plant, from its label. Closing changes nothing.
    await label('Zed').click();
    await sheet.getByText(/^3 days late\. Due .* Last watered /).waitFor();
    await take(page, 'sheet');
    await sheet.getByRole('button', { name: 'Close' }).click();
    await label('Zed').click();
    await page.mouse.click(195, 20);
    assert.equal(await sheet.isVisible(), false);
    assert.equal((await entries('zz-late')).waterings.length, 1);
    await label('Zed').click();
    // The sheet closes and rows move. The second tap must not reach another plant.
    await sheet.getByRole('button', { name: 'I watered it' }).dblclick();
    await toast.getByText('Zed <b> marked watered.').waitFor();
    assert.equal((await entries('zz-late')).waterings.length, 2);
    assert.equal((await entries('zz-due')).waterings.length, 1);
    assert.equal((await saved()).waterings.length, restore.waterings.length);
    assert.equal(new URL(page.url()).hash.startsWith('#/plant'), false);
    assert.deepEqual(await names('#watering'), ['Basil']);
    await due.getByText('1 plant needs water').waitFor();
    assert.equal(await due.getByRole('button').count(), 0);
    await settle();
    await toast.getByRole('button', { name: 'Undo' }).click();
    await label('Zed').waitFor();
    assert.equal((await entries('zz-late')).waterings.length, 1);
    await settle();
    // Every plant that needs water, and only those.
    await due.getByRole('button', { name: 'I watered all 2' }).dblclick();
    await toast.getByText('2 plants marked watered.').waitFor();
    assert.equal(await page.locator('#watering').isVisible(), false);
    assert.equal((await entries('zz-late')).waterings.length, 2);
    assert.equal((await entries('zz-due')).waterings.length, 2);
    assert.equal((await entries('zz-check')).waterings.length, 1);
    await take(page, 'watered-all');
    await settle();
    await toast.getByRole('button', { name: 'Undo' }).click();
    await due.getByText('2 plants need water').waitFor();
    assert.equal((await entries('zz-due')).waterings.length, 1);
    await settle();
    // The soil question, one plant at a time.
    await label('Alba').click();
    await take(page, 'garden-soil');
    await sheet.getByRole('button', { name: /^Damp/ }).click();
    await toast.getByText(/Alba: damp soil\. Check again on/).waitFor();
    assert.ok((await names('#settled')).includes('Alba'));
    await settle();
    await toast.getByRole('button', { name: 'Undo' }).click();
    await label('Alba').waitFor();
    assert.equal((await entries('zz-check')).soilCheck, undefined);
    await settle();
    await label('Alba').click();
    await sheet.getByRole('button', { name: /^Dry/ }).dblclick();
    await sheet.getByText('Time to water').waitFor();
    assert.equal((await entries('zz-check')).waterings.length, 1);
    await settle();
    await page.keyboard.press('Escape');
    assert.deepEqual(await names('#watering'), ['Zed <b>', 'Basil', 'Alba']);
    // If one plant can't be saved, none of them are.
    await page.evaluate(() => {
      window.realPut = IDBObjectStore.prototype.put;
      let count = 0;
      IDBObjectStore.prototype.put = function (...args) {
        if (++count === 2) this.transaction.abort();
        else return window.realPut.apply(this, args);
      };
    });
    await due.getByRole('button', { name: 'I watered all 3' }).click();
    await toast.getByText(/Couldn’t save this change/).waitFor();
    assert.equal((await entries('zz-late')).waterings.length, 1);
    assert.equal((await names('#watering')).length, 3);
    await page.evaluate(
      () =>
        new Promise((resolve) => {
          IDBObjectStore.prototype.put = window.realPut;
          const open = indexedDB.open('plantcare-web', 1);
          open.onsuccess = () => {
            const tx = open.result.transaction('plants', 'readwrite');
            tx.objectStore('plants').delete('zz-late');
            tx.objectStore('plants').delete('zz-due');
            tx.objectStore('plants').delete('zz-check');
            tx.oncomplete = () => {
              open.result.close();
              resolve();
            };
          };
        }),
    );
    await page.reload();
    await page.locator('.row').waitFor();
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
    await page.locator('#verdict').getByText('All set').waitFor();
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
    // iPhone Safari sizes a native date box wider than its space, so it must not look native.
    assert.equal(await page.locator('#day').evaluate((el) => getComputedStyle(el).appearance), 'none');
    const dayBox = await page.locator('#day').boundingBox();
    const saveBox = await page.locator('#saveDay').boundingBox();
    assert.ok(
      dayBox.x + dayBox.width <= saveBox.x || dayBox.y + dayBox.height <= saveBox.y,
      'Save watering overlaps the date box',
    );
    await page.click('#saveDay');
    await page.getByText(/Watering saved for/).waitFor();
    assert.equal(await page.locator('#history li').count(), 2);
    await page.getByText('Last watered today').waitFor();
    await page.reload();
    await page.locator('#verdict').getByText('All set').waitFor();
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
