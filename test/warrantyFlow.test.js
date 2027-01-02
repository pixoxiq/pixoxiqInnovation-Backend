// Integration tests for the whole life of a serial number: brand, Odoo, laser, dispatch, sale, return.
// Real Express app, throwaway MongoDB, fake Odoo with stock (test/fakeOdoo.js).

import { after, before, describe, test } from 'node:test';
import assert from 'node:assert/strict';
import { spawn } from 'node:child_process';
import fs from 'node:fs';
import net from 'node:net';
import os from 'node:os';
import path from 'node:path';
import { inflateRawSync } from 'node:zlib';
import { createFakeOdoo } from './fakeOdoo.js';

const freePort = () =>
  new Promise((resolve, reject) => {
    const srv = net.createServer();
    srv.unref();
    srv.on('error', reject);
    srv.listen(0, '127.0.0.1', () => {
      const { port } = srv.address();
      srv.close(() => resolve(port));
    });
  });

const findMongod = () => {
  if (process.env.MONGOD_PATH) return process.env.MONGOD_PATH;
  if (process.platform === 'win32') {
    const root = 'C:\\Program Files\\MongoDB\\Server';
    if (fs.existsSync(root)) {
      for (const v of fs.readdirSync(root).sort().reverse()) {
        const exe = path.join(root, v, 'bin', 'mongod.exe');
        if (fs.existsSync(exe)) return exe;
      }
    }
  }
  return 'mongod';
};

let mongodProc = null;
let mongoDir = null;
let mongoUri = process.env.TEST_MONGO_URI;
if (!mongoUri) {
  const port = await freePort();
  mongoDir = fs.mkdtempSync(path.join(os.tmpdir(), 'pxq-warranty-flow-'));
  mongodProc = spawn(findMongod(), ['--dbpath', mongoDir, '--port', String(port), '--bind_ip', '127.0.0.1', '--quiet'], { stdio: 'ignore' });
  mongoUri = `mongodb://127.0.0.1:${port}/pxq_warranty_flow_test`;
}
const CLIENT = 'https://www.pixoxiq.example';
const ODOO_KEY = 'test-odoo-warranty-key-0123456789';
const fakeOdoo = createFakeOdoo({ apiKey: ODOO_KEY, db: 'pixoxiq-test' });
const odooPort = await freePort();
await new Promise((r) => fakeOdoo.server.listen(odooPort, '127.0.0.1', r));
Object.assign(process.env, {
  MONGO_URI: mongoUri,
  JWT_SECRET: 'test-secret-for-warranty-tests-only-0123456789',
  AI_ENCRYPTION_KEY: '33'.repeat(32),
  NODE_ENV: 'test',
  CLIENT_URLS: CLIENT,
  SITE_URL: 'https://www.pixoxiq.com',
  ODOO_URL: `http://127.0.0.1:${odooPort}`,
  ODOO_DB: 'pixoxiq-test',
  ODOO_API_KEY: ODOO_KEY,
  ODOO_RETRY_DELAY_MS: '10',
  ODOO_TIMEOUT_MS: '1000',
});

const { default: mongoose } = await import('mongoose');
const { default: app } = await import('../src/app.js');
const { default: Admin } = await import('../src/models/Admin.js');
const { default: Product } = await import('../src/models/Product.js');
const { default: Brand } = await import('../src/models/Brand.js');
const { default: WarrantyClaim } = await import('../src/models/WarrantyClaim.js');
const { default: WarrantyRun } = await import('../src/models/WarrantyRun.js');
const { default: WarrantySettings } = await import('../src/models/WarrantySettings.js');
const { default: StoredFile } = await import('../src/models/StoredFile.js');
const { default: WarrantyStation } = await import('../src/models/WarrantyStation.js');
const { default: WarrantyUnit } = await import('../src/models/WarrantyUnit.js');
const { today, warrantyEndFor } = await import('../src/modules/warrantyUnits/warrantyDates.js');
const { runWarrantyJobs } = await import('../src/modules/warrantyUnits/warrantyJobs.js');
const { sendClaimSteps } = await import('../src/modules/warrantyUnits/warrantyOdoo.js');

const { state, warehouse } = fakeOdoo;
const EARBUDS = 910; // Odoo product, tracked by serial number
const WARRANTY = { period: 6, unit: 'months' };
const PNG = Buffer.from('iVBORw0KGgoAAAANSUhEUgAAAAEAAAABCAYAAAAfFcSJAAAADUlEQVR42mNkYPhfDwAChwGA60e6kgAAAABJRU5ErkJggg==', 'base64');

let server;
let baseUrl;
let manager;
let sales;
let products;
let earbuds;
let brand;

const request = async (method, p, { body, form, auth, headers } = {}) => {
  const res = await fetch(`${baseUrl}/api${p}`, {
    method,
    headers: { ...(auth && { Authorization: `Bearer ${auth}` }), ...(body && { 'Content-Type': 'application/json' }), ...headers },
    body: form || (body ? JSON.stringify(body) : undefined),
  });
  const json = res.headers.get('content-type')?.includes('application/json');
  return { status: res.status, headers: res.headers, body: json ? await res.json() : Buffer.from(await res.arrayBuffer()) };
};
// A start or a correction with a sale date before today needs the bill: it is attached here unless `bill: false`
const withBill = (body) => {
  const f = new FormData();
  for (const [k, v] of Object.entries(body)) f.append(k, String(v));
  f.append('invoice', new Blob([PNG], { type: 'image/png' }), 'bill.png');
  return f;
};
const isLate = (p, body) => /\/(start|sale-date)$/.test(p) && typeof body?.saleDate === 'string' && body.saleDate < today();
const call = (method, p, { bill = true, ...options } = {}) =>
  request(method, `/warranty-units${p}`, { auth: manager, ...options, ...(bill && isLate(p, options.body) && { body: undefined, form: withBill(options.body) }) });
const ok = async (promise) => {
  const res = await promise;
  assert.ok(res.status < 300, `${res.status} ${JSON.stringify(res.body)}`);
  return res.body.data;
};
const addDays = (key, n) => new Date(Date.parse(`${key}T00:00:00Z`) + n * 86400000).toISOString().slice(0, 10);
const unitOf = async (code) => ok(call('GET', `/u/${code}`));
const until = async (check, message) => {
  for (let i = 0; i < 100; i += 1) {
    const value = await check();
    if (value) return value;
    await new Promise((r) => setTimeout(r, 50));
  }
  throw new Error(`Timed out: ${message}`);
};
const form = (values, files = {}) => {
  const f = new FormData();
  for (const [k, v] of Object.entries(values)) f.append(k, v);
  for (const [k, list] of Object.entries(files)) list.forEach((data, i) => f.append(k, new Blob([data], { type: 'image/png' }), `${i}.png`));
  return f;
};

const createRun = async (extra = {}) => {
  const run = await ok(call('POST', '/runs', { body: { productId: earbuds.id, quantity: 3, batchNo: 'B-1', ...extra } }));
  const { codes, linkPrefix } = await ok(call('GET', `/runs/${run.id}`));
  return { id: run.id, codes, linkPrefix };
};
// A set whose serial numbers are in Odoo's main stock
const stockedRun = async (extra) => {
  const run = await createRun(extra);
  await until(async () => (await WarrantyUnit.countDocuments({ run: run.id, odooLotId: null })) === 0, 'serial numbers in Odoo');
  warehouse.addToStock(run.codes);
  return run;
};
const daysAgo = (n) => new Date(Date.now() - n * 86400000);
// "Get from Odoo now". Reads old deliveries again, because these tests use dates in the past.
const syncOdoo = async () => {
  await WarrantySettings.updateOne({}, { $set: { dispatchSyncedTo: daysAgo(200) } });
  return ok(call('POST', '/sync'));
};
const sell = (code, saleDate) => ok(call('POST', `/u/${code}/start`, { body: { saleDate, customerName: 'Anu', customerPhone: '9847000000' } }));

// Returns
const claimOf = (id) => WarrantyClaim.findById(id);
const settled = (id) => until(async () => {
  const claim = await claimOf(id);
  return !claim.leaseUntil && claim.steps.every((s) => s.status === 'done' || s.error) && claim;
}, 'claim sent to Odoo');
const receive = async (code, extra = {}, files) => ok(call('POST', '/claims', { form: form({ code, receivedDate: today(), problem: 'No sound on the left side', ...extra }, files) }));
const decide = (claim, body) => call('POST', `/claims/${claim.id}/decision`, { body });
const put = (claim, place) => ok(call('POST', `/claims/${claim.id}/place`, { body: { place } }));

before(async () => {
  await mongoose.connect(mongoUri, { serverSelectionTimeoutMS: 30000 });
  await mongoose.connection.dropDatabase();
  await Promise.all([Brand, WarrantyClaim, WarrantyRun, WarrantyStation, WarrantyUnit].map((m) => m.syncIndexes()));
  server = app.listen(0, '127.0.0.1');
  await new Promise((r) => server.once('listening', r));
  baseUrl = `http://127.0.0.1:${server.address().port}`;
  const account = async (email, permissions) => (await Admin.create({ name: email.split('@')[0], email, password: 'password123', role: 'Staff', permissions })).generateToken();
  [manager, sales, products] = await Promise.all([account('manager@example.com', ['warrantyIds', 'warranty']), account('sales@example.com', ['warrantyPortal']), account('products@example.com', ['products'])]);
  earbuds = await Product.create({ name: 'Ostik Earbuds', sku: 'EB-1', warranty: { ...WARRANTY, terms: 'Water damage is not covered.' }, odooProductId: EARBUDS, odooProductName: 'Earbuds' });
  brand = await ok(call('POST', '/brands', { form: form({ name: 'Ostik', warrantyUrl: 'https://ostik.example/warranty/', supportPhone: '+91 98470 11111', supportEmail: 'help@ostik.example', odooPartnerId: 602, odooPartnerName: 'Metro Traders' }, { logo: [PNG] }) }));
  await ok(call('PUT', '/setup', { body: { returnsId: 31, reworkId: 32 } }));
});

after(async () => {
  await new Promise((r) => server?.close(r));
  await new Promise((r) => fakeOdoo.server.close(r));
  await mongoose.disconnect();
  if (mongodProc) {
    mongodProc.kill();
    await new Promise((r) => setTimeout(r, 500));
    fs.rmSync(mongoDir, { recursive: true, force: true, maxRetries: 5, retryDelay: 200 });
  }
});

describe('brands and their warranty page', () => {
  const pub = (method, p, { origin = 'https://ostik.example', ...options } = {}) => request(method, `/public/warranty/${p}`, { headers: { Origin: origin, 'X-Forwarded-For': '10.50.0.1' }, ...options });

  test('the QR of a brand opens the page on its own website, other products open pixoxiq.com', async () => {
    assert.equal(brand.warrantyUrl, 'https://ostik.example/warranty');
    const own = await createRun({ quantity: 1 });
    const ostik = await createRun({ quantity: 1, brandId: brand.id });
    assert.equal(own.linkPrefix, 'https://www.pixoxiq.com/warranty/');
    assert.equal(ostik.linkPrefix, 'https://ostik.example/warranty?id=');
    const unit = await unitOf(`${ostik.linkPrefix}${ostik.codes[0]}`.replace(/.*id=/, ''));
    assert.equal(unit.brand.name, 'Ostik');
    assert.equal(unit.link, `https://ostik.example/warranty?id=${ostik.codes[0]}`);
  });

  test('only a clean https address is accepted, and a used brand cannot be deleted', async () => {
    for (const warrantyUrl of ['', 'http://ostik.example/warranty', 'https://ostik.example/warranty?x=1', 'ostik', `https://ostik.example/${'x'.repeat(60)}`]) {
      assert.equal((await call('POST', '/brands', { form: form({ name: 'Bad', warrantyUrl }) })).status, 400, warrantyUrl);
    }
    assert.equal((await call('POST', '/brands', { form: form({ name: 'Ostik', warrantyUrl: 'ostik.example/warranty' }) })).status, 409);
    assert.equal((await call('GET', '/brands', { auth: sales })).status, 403);
    await createRun({ quantity: 1, brandId: brand.id });
    assert.equal((await call('DELETE', `/brands/${brand.id}`)).status, 409);

    const other = await ok(call('POST', '/brands', { form: form({ name: 'Other', warrantyUrl: 'other.example/w', isActive: 'false' }) }));
    assert.equal(other.warrantyUrl, 'https://other.example/w');
    assert.equal((await call('POST', '/runs', { body: { productId: earbuds.id, quantity: 1, brandId: other.id } })).status, 400);
    assert.equal((await call('DELETE', `/brands/${other.id}`)).status, 200);
  });

  test('the brand website can read and start a warranty; the admin API stays closed to it', async () => {
    const { codes } = await createRun({ quantity: 1, brandId: brand.id, dealer: 'Secret Dealer' });
    const res = await pub('GET', codes[0]);
    assert.equal(res.headers.get('access-control-allow-origin'), '*');
    assert.equal(res.body.data.warranty.terms, 'Water damage is not covered.');
    assert.equal(res.body.data.brand.supportPhone, '+91 98470 11111');
    assert.ok(res.body.data.brand.logoUrl);
    assert.equal(JSON.stringify(res.body).includes('Secret Dealer') || JSON.stringify(res.body).includes('Metro Traders'), false);

    const preflight = await fetch(`${baseUrl}/api/public/warranty/${codes[0]}/start`, { method: 'OPTIONS', headers: { Origin: 'https://ostik.example', 'Access-Control-Request-Method': 'POST', 'Access-Control-Request-Headers': 'content-type' } });
    assert.equal(preflight.headers.get('access-control-allow-origin'), '*');
    assert.match(preflight.headers.get('access-control-allow-methods'), /POST/);
    const started = await pub('POST', `${codes[0]}/start`, { body: { shopName: 'City Mobiles', saleDate: today() }, headers: { Origin: 'https://ostik.example', 'Content-Type': 'application/json' } });
    assert.equal(started.body.data.status, 'in');

    const mine = await pub('GET', codes[0], { origin: CLIENT });
    assert.equal(mine.headers.get('access-control-allow-origin'), CLIENT);
    assert.equal(mine.headers.get('access-control-allow-credentials'), 'true');
    for (const p of ['/warranty-units', '/public/vacancies']) {
      assert.equal((await request('GET', p, { headers: { Origin: 'https://ostik.example' } })).headers.get('access-control-allow-origin'), null, p);
    }
  });

  test('the page is served as a script for the brand website', async () => {
    const res = await request('GET', '/public/warranty-widget.js');
    assert.equal(res.status, 200);
    assert.match(res.headers.get('content-type'), /javascript/);
    assert.equal(res.headers.get('cross-origin-resource-policy'), 'cross-origin');
  });
});

describe('serial numbers in Odoo', () => {
  test('a product is linked by choosing a stocked Odoo product', async () => {
    const list = await ok(request('GET', '/products/odoo?search=ear', { auth: products }));
    assert.deepEqual(list, [{ id: EARBUDS, name: '[EB-1] Earbuds', sku: 'EB-1', serialTracked: true }]);
    assert.equal((await ok(request('GET', '/products/odoo', { auth: products }))).some((p) => p.name === 'Installation'), false);
    assert.equal((await request('GET', '/products/odoo', { auth: sales })).status, 403);
  });

  test('IDs are created for a product chosen from Odoo, and do not change its stock', async () => {
    const list = await ok(call('GET', '/products?search=EB-1'));
    assert.deepEqual(list.map((p) => [p.id, p.name, p.sku, p.serialTracked, p.warranty.period]), [[EARBUDS, '[EB-1] Earbuds', 'EB-1', true, WARRANTY.period]]);
    const all = await ok(call('GET', '/products'));
    assert.equal(all.find((p) => p.id === 900).warranty, null); // not in our catalogue
    assert.equal((await call('GET', '/products', { auth: sales })).status, 403);

    const before = JSON.stringify(state.quants);
    const run = await createRun({ productId: undefined, odooProductId: EARBUDS, quantity: 10, warranty: { period: 6, unit: 'months' } });
    assert.equal(new Set(run.codes).size, 10);
    await until(() => run.codes.every((c) => warehouse.lot(c)), 'serial numbers in Odoo');
    assert.ok(state.lots.filter((l) => run.codes.includes(l.name)).every((l) => l.product_id[0] === EARBUDS));
    assert.equal(JSON.stringify(state.quants), before);
    const unit = await unitOf(run.codes[0]);
    assert.deepEqual([unit.productName, unit.sku, unit.warranty.period], ['Earbuds', 'EB-1', 6]);
    await until(async () => (await WarrantyRun.findById(run.id)).odoo.status === 'done', 'set finished');
    await ok(call('POST', `/runs/${run.id}/odoo`));

    for (const odooProductId of [911, 99999, '910', null, { $ne: null }]) {
      assert.equal((await call('POST', '/runs', { body: { odooProductId, quantity: 1 } })).status, 400, String(odooProductId));
    }
  });

  test('every ID becomes a serial number of the Odoo product, once', async () => {
    const run = await stockedRun({ quantity: 450 });
    assert.equal(state.lots.filter((l) => run.codes.includes(l.name) && l.product_id[0] === EARBUDS).length, 450);
    await ok(call('POST', `/runs/${run.id}/odoo`));
    assert.equal(state.lots.filter((l) => run.codes.includes(l.name)).length, 450);
    const [row] = (await call('GET', '/runs?limit=1')).body.data;
    assert.equal(row.odoo.status, 'done');
  });

  test('a lost answer from Odoo does not create a serial number twice', async () => {
    Object.assign(state, { delayMs: 1500, delayOnly: 'stock.lot.create' });
    const run = await createRun({ quantity: 5 });
    const waiting = await until(async () => (await ok(call('GET', '/runs?limit=1')))[0].odoo.error && (await ok(call('GET', '/runs?limit=1')))[0], 'timeout noticed');
    assert.equal(waiting.odoo.status, 'pending');
    assert.equal(state.lots.filter((l) => run.codes.includes(l.name)).length, 5);
    Object.assign(state, { delayMs: 0, delayOnly: null });
    await ok(call('POST', `/runs/${run.id}/odoo`));
    assert.equal(state.lots.filter((l) => run.codes.includes(l.name)).length, 5);
  });

  test('the set waits with the reason until the product is tracked by serial number', async () => {
    const scale = await Product.create({ name: 'Scale', warranty: WARRANTY });
    const run = await createRun({ productId: scale.id, quantity: 2 });
    assert.equal((await call('POST', `/runs/${run.id}/odoo`)).status, 400); // not linked
    await Product.updateOne({ _id: scale._id }, { odooProductId: 900 });
    const refused = await call('POST', `/runs/${run.id}/odoo`);
    assert.equal(refused.status, 502);
    assert.match(refused.body.message, /By Unique Serial Number/);
    state.products.find((p) => p.id === 900).tracking = 'serial';
    await runWarrantyJobs();
    assert.equal(state.lots.filter((l) => run.codes.includes(l.name)).length, 2);
  });

  test('deleting a set removes its serial numbers from Odoo, unless Odoo used one', async () => {
    const unused = await createRun({ quantity: 2 });
    await until(() => unused.codes.every((c) => warehouse.lot(c)), 'serial numbers in Odoo');
    await until(async () => (await call('DELETE', `/runs/${unused.id}`)).status === 200, 'set deleted');
    assert.equal(unused.codes.some((c) => warehouse.lot(c)), false);
    const used = await stockedRun({ quantity: 2 });
    warehouse.deliver([used.codes[0]], { partnerId: 601 });
    assert.equal((await call('DELETE', `/runs/${used.id}`)).status, 409);
    assert.ok(warehouse.lot(used.codes[1]));
  });
});

describe('dispatch from Odoo deliveries', () => {
  test('each piece gets the customer and the date of its own delivery', async () => {
    const run = await stockedRun({ quantity: 4 });
    const [a, b, c, d] = run.codes;
    const date = addDays(today(), -3);
    warehouse.deliver([a, b], { partnerId: 601, origin: 'S00012', date: new Date(`${date}T10:00:00Z`) });
    warehouse.deliver([c], { partnerId: 602, date: new Date(`${date}T20:00:00Z`) }); // next day in India
    await syncOdoo();

    const first = await unitOf(a);
    assert.deepEqual([first.dispatchDate, first.dealer, first.referenceNo, first.status], [date, 'City Mobiles', 'S00012', 'not_started']);
    const third = await unitOf(c);
    assert.deepEqual([third.dispatchDate, third.dealer], [addDays(date, 1), 'Metro Traders']);
    assert.equal((await unitOf(d)).dispatchDate, null);
    assert.equal((await ok(call('GET', '/runs?limit=1')))[0].dispatched, 3);

    // Typed for the whole set afterwards: only the piece Odoo does not know takes it
    await ok(call('PATCH', `/runs/${run.id}/dispatch`, { body: { dispatchDate: today(), dealer: 'Typed Dealer' } }));
    assert.equal((await unitOf(a)).dealer, 'City Mobiles');
    assert.equal((await unitOf(d)).dealer, 'Typed Dealer');
  });

  test('a piece that came back unsold waits for its next dispatch; a sold piece keeps its dispatch', async () => {
    const run = await stockedRun({ quantity: 2 });
    const [unsold, sold] = run.codes;
    warehouse.deliver(run.codes, { partnerId: 601, date: daysAgo(120) });
    await syncOdoo();
    assert.equal((await unitOf(unsold)).status, 'not_started'); // 120 days at the dealer: still not started, no fake sale
    await sell(sold, addDays(today(), -100)); // started late, with the bill

    warehouse.takeBack([unsold], { partnerId: 601, date: daysAgo(5) });
    warehouse.takeBack([sold], { partnerId: 601, date: daysAgo(5) });
    await syncOdoo();
    const back = await unitOf(unsold);
    assert.deepEqual([back.status, back.dispatchDate, back.dealer], ['not_started', null, '']);
    assert.equal((await unitOf(sold)).saleDate, addDays(today(), -100));

    warehouse.deliver([unsold], { partnerId: 602, date: daysAgo(1) });
    await syncOdoo();
    assert.equal((await unitOf(unsold)).dealer, 'Metro Traders');
  });

  test('deliveries from before the very first run stay as they are', async () => {
    const [old, fresh] = (await stockedRun({ quantity: 2 })).codes;
    warehouse.deliver([old], { partnerId: 601, date: daysAgo(100) });
    await WarrantySettings.updateOne({}, { $set: { dispatchSyncedTo: null } });
    await ok(call('POST', '/sync'));
    const untouched = await unitOf(old);
    assert.deepEqual([untouched.status, untouched.dispatchDate], ['not_started', null]);

    warehouse.deliver([fresh], { partnerId: 601, date: new Date() });
    await ok(call('POST', '/sync'));
    assert.equal((await unitOf(fresh)).dispatchDate, today());
  });
});

describe('late start with the bill (no automatic start)', () => {
  test('a warranty nobody started stays not started, however old the dispatch', async () => {
    const { codes } = await createRun({ quantity: 1, dispatchDate: addDays(today(), -400) });
    await runWarrantyJobs();
    const unit = await unitOf(codes[0]);
    assert.deepEqual([unit.status, unit.saleDate, unit.history.length], ['not_started', null, 0]);
    const seen = (await request('GET', `/public/warranty/${codes[0]}`, { headers: { 'X-Forwarded-For': '10.50.0.2' } })).body.data;
    assert.deepEqual([seen.status, seen.saleDate, 'autoStartOn' in seen], ['not_started', null, false]);
  });

  test('a sale date before today needs the bill; the bill is private and only managers open it', async () => {
    const saleDate = addDays(today(), -20);
    const { codes } = await createRun({ quantity: 2, dispatchDate: addDays(today(), -30) });

    const refused = await call('POST', `/u/${codes[0]}/start`, { body: { saleDate }, auth: sales, bill: false });
    assert.equal(refused.status, 400);
    assert.match(refused.body.message, /invoice/);
    assert.equal((await unitOf(codes[0])).status, 'not_started');

    // A text file named as a photo is not a bill
    const fake = new FormData();
    fake.append('saleDate', saleDate);
    fake.append('invoice', new Blob(['not a picture'], { type: 'image/png' }), 'bill.png');
    const files = await StoredFile.countDocuments();
    assert.equal((await call('POST', `/u/${codes[0]}/start`, { form: fake, auth: sales })).status, 400);
    assert.equal(await StoredFile.countDocuments(), files);

    const started = await ok(call('POST', `/u/${codes[0]}/start`, { body: { saleDate, invoiceNo: 'INV-77' }, auth: sales }));
    assert.deepEqual([started.status, started.saleDate, started.hasInvoice, started.lateStart], ['in', saleDate, true, true]);
    const unit = await unitOf(codes[0]);
    assert.equal(unit.history[0].reason, 'Started after the sale day, with the invoice');

    const bill = await call('GET', `/u/${codes[0]}/invoice`);
    assert.equal(bill.status, 200);
    assert.equal(bill.headers.get('content-type'), 'image/png');
    assert.ok(bill.body.equals(PNG));
    assert.equal((await call('GET', `/u/${codes[0]}/invoice`, { auth: sales })).status, 403);
    const { invoiceFile } = await WarrantyUnit.findOne({ code: codes[0] });
    assert.equal((await request('GET', `/public/files/${invoiceFile}`)).status, 404);

    // Sold today: no bill needed
    const now = await ok(call('POST', `/u/${codes[1]}/start`, { body: { saleDate: today() }, auth: sales }));
    assert.deepEqual([now.hasInvoice, now.lateStart], [false, false]);
    assert.equal((await call('GET', `/u/${codes[1]}/invoice`)).status, 404);
  });

  test('the public page asks for the bill too', async () => {
    const { codes } = await createRun({ quantity: 1 });
    const headers = { 'X-Forwarded-For': '10.50.0.3' };
    const body = { shopName: 'City Mobiles', saleDate: addDays(today(), -2) };
    assert.equal((await request('POST', `/public/warranty/${codes[0]}/start`, { body, headers })).status, 400);
    const started = await request('POST', `/public/warranty/${codes[0]}/start`, { form: withBill(body), headers });
    assert.equal(started.status, 200, JSON.stringify(started.body));
    assert.equal((await WarrantyUnit.findOne({ code: codes[0] })).invoiceFile !== null, true);
  });

  test('a sale date cannot be moved to the past without the bill either', async () => {
    const { codes } = await createRun({ quantity: 1 });
    const url = `/u/${codes[0]}/sale-date`;
    const body = { saleDate: addDays(today(), -5), reason: 'Bill shows another date' };
    await ok(call('POST', `/u/${codes[0]}/start`, { body: { saleDate: today() }, auth: sales }));
    const refused = await call('PATCH', url, { body, bill: false });
    assert.equal(refused.status, 400);
    assert.match(refused.body.message, /invoice/);
    assert.equal((await unitOf(codes[0])).saleDate, today());

    const fixed = await ok(call('PATCH', url, { body }));
    assert.deepEqual([fixed.saleDate, fixed.hasInvoice, fixed.lateStart], [body.saleDate, true, true]);
    const first = (await WarrantyUnit.findOne({ code: codes[0] })).invoiceFile;
    // It has a bill now, so the next correction can go without one; a new bill takes the place of the old one
    await ok(call('PATCH', url, { body: { ...body, saleDate: addDays(today(), -6) }, bill: false }));
    assert.ok((await WarrantyUnit.findOne({ code: codes[0] })).invoiceFile.equals(first));
    await ok(call('PATCH', url, { body }));
    assert.equal(await StoredFile.exists({ _id: first }), null);
    assert.equal((await unitOf(codes[0])).hasInvoice, true);
  });

  test('a cancelled start removes its bill', async () => {
    const { codes } = await createRun({ quantity: 1 });
    await sell(codes[0], addDays(today(), -3));
    const { invoiceFile } = await WarrantyUnit.findOne({ code: codes[0] });
    assert.ok(await StoredFile.exists({ _id: invoiceFile }));
    const cancelled = await ok(call('POST', `/u/${codes[0]}/cancel`, { body: { reason: 'Wrong ID entered' } }));
    assert.deepEqual([cancelled.status, cancelled.hasInvoice], ['not_started', false]);
    assert.equal(await StoredFile.exists({ _id: invoiceFile }), null);
  });

  test('the return shows how the warranty was started, with its bill', async () => {
    const { codes } = await createRun({ quantity: 1 });
    const saleDate = addDays(today(), -10);
    await sell(codes[0], saleDate);
    const claim = await ok(call('POST', '/claims', { form: form({ code: codes[0], receivedDate: today(), problem: 'No sound' }) }));
    const { sale } = await ok(call('GET', `/claims/${claim.id}`));
    assert.deepEqual([sale.saleDate, sale.hasInvoice, sale.lateStart, sale.customerName], [saleDate, true, true, 'Anu']);
  });
});

describe('laser marking', () => {
  // Reads one file out of a ZIP made by utils/zip.js
  const unzip = (buffer, name) => {
    let at = 0;
    while (buffer.readUInt32LE(at) === 0x04034b50) {
      const [packed, nameLength] = [buffer.readUInt32LE(at + 18), buffer.readUInt16LE(at + 26)];
      const data = at + 30 + nameLength;
      if (buffer.toString('utf8', at + 30, data) === name) return inflateRawSync(buffer.subarray(data, data + packed)).toString();
      at = data + packed;
    }
    return null;
  };
  const laser = (code, method, p, body) => request(method, `/laser${p}`, { body, headers: { 'X-Laser-Station': code, 'X-Forwarded-For': '10.60.0.1' } });
  const register = async (name) => {
    const station = await ok(call('POST', '/stations', { body: { name } }));
    const program = await call('POST', `/stations/${station.id}/program`);
    return { ...station, zip: program.body, code: JSON.parse(unzip(program.body, 'laser-station/station.json')).code };
  };
  const requestId = () => crypto.randomUUID();

  test('the downloaded program is ready for one laser PC; downloading again stops the old copy', async () => {
    const station = await register('Laser A');
    assert.match(unzip(station.zip, 'laser-station/laser-station.ps1'), /TcpListener/);
    assert.match(unzip(station.zip, 'laser-station/start.cmd'), /\r\n/);
    assert.equal(JSON.parse(unzip(station.zip, 'laser-station/station.json')).name, 'Laser A');
    assert.equal((await laser(station.code, 'GET', '/job')).body.data, null);
    assert.equal(JSON.stringify((await call('GET', '/stations')).body).includes('tokenHash'), false);
    await call('POST', `/stations/${station.id}/program`);
    for (const code of [station.code, '', 'laser_x']) assert.equal((await laser(code, 'GET', '/job')).status, 401);
    assert.equal((await call('GET', '/stations', { auth: sales })).status, 403);
  });

  test('each number goes to one product only, and a repeated request gets its number again', async () => {
    const station = await register('Laser B');
    const run = await createRun({ quantity: 12, brandId: brand.id });
    await ok(call('POST', `/runs/${run.id}/laser`, { body: { stationId: station.id } }));
    const job = await ok(laser(station.code, 'GET', '/job'));
    assert.deepEqual([job.id, job.brand, job.total, job.marked], [run.id, 'Ostik', 12, 0]);

    const requests = Array.from({ length: 10 }, requestId);
    const given = await Promise.all(requests.map((r) => ok(laser(station.code, 'POST', '/next', { job: run.id, request: r }))));
    assert.equal(new Set(given.map((g) => g.serial)).size, 10);
    assert.equal(given[0].url, `https://ostik.example/warranty?id=${given[0].serial}`);
    const again = await ok(laser(station.code, 'POST', '/next', { job: run.id, request: requests[3] }));
    assert.equal(again.serial, given[3].serial);
    assert.equal((await ok(call('GET', `/runs/${run.id}/laser`))).counts.marked, 10);

    // A spoiled product: its number goes on the next one
    await ok(call('POST', `/runs/${run.id}/laser/put-back`, { body: { code: given[4].serial } }));
    const rest = [];
    for (let i = 0; i < 3; i += 1) rest.push((await ok(laser(station.code, 'POST', '/next', { job: run.id, request: requestId() }))).serial);
    assert.ok(rest.includes(given[4].serial));
    assert.equal(new Set([...given.map((g) => g.serial), ...rest]).size, 12);
    assert.equal((await laser(station.code, 'POST', '/next', { job: run.id, request: requestId() })).status, 409);
    assert.equal((await call('DELETE', `/runs/${run.id}`)).status, 409); // the numbers are on products
  });

  test('a laser PC marks one set at a time, and stopping it stops the numbers', async () => {
    const station = await register('Laser C');
    const [first, second] = [await createRun({ quantity: 2 }), await createRun({ quantity: 2 })];
    await ok(call('POST', `/runs/${first.id}/laser`, { body: { stationId: station.id } }));
    assert.equal((await call('POST', `/runs/${second.id}/laser`, { body: { stationId: station.id } })).status, 409);
    assert.equal((await call('GET', `/runs/${first.id}/laser.xlsx`)).status, 409);
    assert.equal((await laser(station.code, 'POST', '/next', { job: second.id, request: requestId() })).status, 409);
    await ok(call('POST', `/runs/${first.id}/laser/stop`));
    assert.equal((await laser(station.code, 'POST', '/next', { job: first.id, request: requestId() })).status, 409);
    await ok(call('POST', `/runs/${second.id}/laser`, { body: { stationId: station.id } }));
    for (let i = 0; i < 2; i += 1) await ok(laser(station.code, 'POST', '/next', { job: second.id, request: requestId() }));
    // The finished set makes room for the next one without a click
    await ok(call('POST', `/runs/${first.id}/laser`, { body: { stationId: station.id } }));
    assert.equal((await ok(laser(station.code, 'GET', '/job'))).id, first.id);
  });

  test('scanning a finished piece finds two products with one number and a wrong QR', async () => {
    const run = await createRun({ quantity: 2, brandId: brand.id });
    const other = await createRun({ quantity: 1 });
    const scan = async (code) => ok(call('POST', `/runs/${run.id}/scan`, { body: { code } }));
    const link = `${run.linkPrefix}${run.codes[0]}`;
    assert.equal((await scan(link)).ok, true);
    assert.match((await scan(link)).message, /already scanned/);
    assert.match((await scan(other.codes[0])).message, /another set/);
    assert.match((await scan(`https://www.pixoxiq.com/warranty/${run.codes[1]}`)).message, /must open https:\/\/ostik\.example/);
    assert.match((await scan('https://ostik.example/warranty')).message, /not one of our/);
    const { counts } = await ok(call('GET', `/runs/${run.id}/laser`));
    assert.deepEqual([counts.marked, counts.checked, counts.left], [1, 1, 1]);
  });

  test('the Excel file holds the address and number of the pieces still to mark', async () => {
    const run = await createRun({ quantity: 3, brandId: brand.id });
    await ok(call('POST', `/runs/${run.id}/scan`, { body: { code: run.codes[0] } }));
    const res = await call('GET', `/runs/${run.id}/laser.xlsx`);
    const cells = [...unzip(res.body, 'xl/sharedStrings.xml').matchAll(/<t>(.*?)<\/t>/g)].map((m) => m[1]);
    assert.deepEqual(cells, ['URL', 'SERIAL', ...run.codes.slice(1).flatMap((c) => [`https://ostik.example/warranty?id=${c}`, c])]);
    assert.match(unzip(res.body, 'xl/worksheets/sheet1.xml'), /<c r="B3" t="s"><v>5<\/v><\/c>/);
    assert.equal((await ok(call('GET', `/runs/${run.id}/laser`))).laser.fileByName, 'manager');
  });
});

describe('returns under warranty', () => {
  const good = () => state.quants.filter((q) => q.location_id[1] === 'WH/Stock').length;

  // Two pieces delivered to City Mobiles and sold, the rest in stock
  const soldRun = async (saleDate = addDays(today(), -160), extra = {}) => {
    const run = await stockedRun({ quantity: 4, ...extra });
    warehouse.deliver(run.codes.slice(0, 2), { partnerId: 601, origin: 'S00077', date: daysAgo(170) });
    await syncOdoo();
    for (const code of run.codes.slice(0, 2)) {
      const unit = await unitOf(code);
      if (unit.saleDate) await ok(call('PATCH', `/u/${code}/sale-date`, { body: { saleDate, reason: 'Date on the bill' } }));
      else await sell(code, saleDate);
    }
    return run;
  };

  test('replacement: stock goes down by one, the new piece keeps the old end date, the old piece is scrapped', async () => {
    const saleDate = addDays(today(), -160);
    const { codes } = await soldRun(saleDate);
    const [old, , fresh] = codes;
    const before_ = good();
    const claim = await receive(old, {}, { photos: [PNG, PNG] });
    assert.equal(claim.covered, true);
    await settled(claim.id);
    assert.equal(warehouse.where(old), 'WH/Returns');
    assert.equal(good(), before_);

    await ok(decide(claim, { decision: 'replace', replacementCode: fresh }));
    await settled(claim.id);
    assert.equal(good(), before_ - 1);
    assert.equal(warehouse.where(fresh), 'Partners/Customers');
    const delivery = state.pickings.find((p) => p.origin === `${claim.reference}/2`);
    assert.deepEqual([delivery.partner_id[1], delivery.state], ['City Mobiles', 'done']);

    const given = await unitOf(fresh);
    assert.deepEqual([given.saleDate, given.warrantyEnd, given.replacementOf, given.status], [saleDate, warrantyEndFor(saleDate, WARRANTY), old, 'in']);
    const returned = await unitOf(old);
    assert.deepEqual([returned.status, returned.replacedBy, returned.dispatchDate], ['replaced', fresh, addDays(today(), -170)]);

    // Neither piece can get a new period
    assert.equal((await call('POST', `/u/${fresh}/start`, { body: { saleDate: today() } })).status, 409);
    assert.equal((await call('POST', `/u/${fresh}/cancel`, { body: { reason: 'Start again' } })).status, 409);
    assert.equal((await call('POST', `/u/${old}/start`, { body: { saleDate: today() } })).status, 409);
    assert.equal((await call('POST', '/claims', { form: form({ code: old, receivedDate: today(), problem: 'Again' }) })).status, 409);

    await put(claim, 'scrapped');
    const done = await settled(claim.id);
    assert.equal(warehouse.where(old), 'Virtual Locations/Scrap');
    assert.deepEqual([done.open, done.steps.map((s) => s.status).join()], [false, 'done,done,done']);
    assert.equal(good(), before_ - 1);

    // Our own documents do not change the dispatch of a piece
    await syncOdoo();
    assert.equal((await unitOf(old)).dispatchDate, addDays(today(), -170));
    assert.equal((await unitOf(fresh)).saleDate, saleDate);
  });

  test('a piece that is good again after rework goes back to stock and can be sold', async () => {
    const { codes } = await soldRun();
    const [old, , fresh] = codes;
    const claim = await receive(old);
    await ok(decide(claim, { decision: 'replace', replacementCode: fresh }));
    assert.equal((await call('POST', `/claims/${claim.id}/place`, { body: { place: 'stock' } })).status, 409); // not checked in rework yet
    await put(claim, 'rework');
    await settled(claim.id);
    assert.equal(warehouse.where(old), 'WH/Rework');
    await put(claim, 'stock');
    await settled(claim.id);
    assert.equal(warehouse.where(old), 'WH/Stock');
    const unit = await unitOf(old);
    assert.deepEqual([unit.status, unit.replacedBy, unit.dispatchDate, unit.customerName], ['not_started', null, null, '']);
    assert.equal(unit.history.at(-1).action, 'restocked');
    assert.equal((await sell(old, today())).warrantyEnd, warrantyEndFor(today(), WARRANTY));
    assert.equal((await unitOf(fresh)).replacementOf, old);
  });

  test('repair: the customer gets the same piece back with the same end date; if it fails, a replacement', async () => {
    const { codes } = await soldRun();
    const [repaired, hopeless, fresh] = codes;
    const end = (await unitOf(repaired)).warrantyEnd;
    const claim = await receive(repaired);
    await ok(decide(claim, { decision: 'repair' }));
    await put(claim, 'given_back');
    await settled(claim.id);
    assert.equal(warehouse.where(repaired), 'Partners/Customers');
    assert.deepEqual([(await unitOf(repaired)).status, (await unitOf(repaired)).warrantyEnd], ['in', end]);

    const second = await receive(hopeless);
    await ok(decide(second, { decision: 'repair' }));
    await ok(decide(second, { decision: 'replace', replacementCode: fresh }));
    await put(second, 'scrapped');
    await settled(second.id);
    assert.deepEqual([warehouse.where(hopeless), warehouse.where(fresh)], ['Virtual Locations/Scrap', 'Partners/Customers']);
  });

  test('out of warranty: rejected with a reason and given back, or replaced with a reason', async () => {
    const { codes } = await soldRun(addDays(today(), -169), { warranty: { period: 90, unit: 'days' } });
    const [rejected, goodwill, fresh] = codes;
    const claim = await receive(rejected);
    assert.equal(claim.covered, false);
    assert.equal((await decide(claim, { decision: 'reject' })).status, 400);
    await ok(decide(claim, { decision: 'reject', note: 'Warranty ended' }));
    await settled(claim.id);
    assert.equal(warehouse.where(rejected), 'Partners/Customers');
    assert.equal((await unitOf(rejected)).replacedBy, null);

    const second = await receive(goodwill);
    assert.equal((await decide(second, { decision: 'replace', replacementCode: fresh })).status, 400);
    await ok(decide(second, { decision: 'replace', replacementCode: fresh, note: 'Regular customer' }));
    assert.equal((await unitOf(fresh)).status, 'out'); // no new warranty
  });

  test('the day it was received counts, not the day it is decided', async () => {
    const { codes } = await soldRun(addDays(today(), -95), { warranty: { period: 90, unit: 'days' } });
    assert.equal((await receive(codes[0], { receivedDate: addDays(today(), -5) })).covered, true);
    assert.equal((await receive(codes[1], { receivedDate: addDays(today(), -4) })).covered, false);
  });

  test('a wrong new piece is refused', async () => {
    const { codes } = await soldRun();
    const [old, sold] = codes;
    const notInStock = await createRun({ quantity: 1 });
    await until(() => warehouse.lot(notInStock.codes[0]), 'serial number in Odoo');
    await until(async () => (await WarrantyUnit.findOne({ code: notInStock.codes[0] })).odooLotId, 'serial number linked');
    const cable = await Product.create({ name: `Cable ${Date.now()}`, warranty: WARRANTY });
    const other = await createRun({ quantity: 1, productId: cable.id });
    const claim = await receive(old);
    const refusals = [[old, 400, /new piece/], [sold, 409, /already sold/], [notInStock.codes[0], 409, /in stock/], [other.codes[0], 400, /another product/], ['PX-2222-2222', 404, /not found/]];
    for (const [replacementCode, status, reason] of refusals) {
      const res = await decide(claim, { decision: 'replace', replacementCode });
      assert.equal(res.status, status, replacementCode);
      assert.match(res.body.message, reason);
    }
    assert.equal((await unitOf(old)).replacedBy, null);
    await ok(decide(claim, { decision: 'replace', replacementCode: other.codes[0], otherProduct: true }));

    // The same Odoo product is the same product, chosen from our catalogue or from Odoo
    const fromOdoo = await stockedRun({ productId: undefined, odooProductId: EARBUDS, quantity: 1, warranty: WARRANTY });
    await ok(decide(await receive(sold), { decision: 'replace', replacementCode: fromOdoo.codes[0] }));
  });

  test('two managers deciding together: one replacement, the other piece stays free', async () => {
    const { codes } = await soldRun();
    const claim = await receive(codes[0]);
    const results = await Promise.all([codes[2], codes[3]].map((replacementCode) => decide(claim, { decision: 'replace', replacementCode })));
    assert.deepEqual(results.map((r) => r.status).sort(), [200, 409]);
    const winner = codes[results[0].status === 200 ? 2 : 3];
    const loser = codes[results[0].status === 200 ? 3 : 2];
    assert.equal((await unitOf(codes[0])).replacedBy, winner);
    const free = await unitOf(loser);
    assert.deepEqual([free.status, free.replacementOf, free.history.length], ['not_started', null, 0]);
  });

  test('a claim needs a started warranty, a reason and a possible date, and is open once', async () => {
    const { codes } = await soldRun();
    const attempt = (values) => call('POST', '/claims', { form: form({ code: codes[0], receivedDate: today(), problem: 'Broken', ...values }) });
    assert.equal((await attempt({ code: codes[2] })).status, 400);
    for (const bad of [{ problem: '' }, { receivedDate: addDays(today(), 1) }, { receivedDate: addDays(today(), -161) }, { receivedDate: '' }]) assert.equal((await attempt(bad)).status, 400, JSON.stringify(bad));
    await ok(attempt({}));
    assert.equal((await attempt({})).status, 409);
    assert.equal((await call('POST', `/u/${codes[0]}/cancel`, { body: { reason: 'Wrong ID' } })).status, 409);
    assert.equal((await call('GET', '/claims', { auth: sales })).status, 403);
    assert.equal((await call('GET', `/claims?open=true&search=${encodeURIComponent(`https://ostik.example/warranty?id=${codes[0]}`)}`)).body.data.length, 1);
  });

  test('photos of returned products are for managers only', async () => {
    const { codes } = await soldRun();
    const claim = await receive(codes[0], {}, { photos: [PNG] });
    const photo = await call('GET', `/claims/${claim.id}/photos/${claim.photos[0]}`);
    assert.deepEqual([photo.status, photo.body.equals(PNG)], [200, true]);
    assert.equal((await request('GET', `/public/files/${claim.photos[0]}`)).status, 404);
    assert.equal((await call('GET', `/claims/${claim.id}/photos/${claim.photos[0]}`, { auth: sales })).status, 403);
    assert.equal((await call('POST', '/claims', { form: form({ code: codes[1], receivedDate: today(), problem: 'Broken' }, { photos: [Buffer.from('not an image at all')] }) })).status, 400);
  });

  test('a lost answer from Odoo never moves a piece twice', async () => {
    const { codes } = await soldRun();
    const [old, , fresh] = codes;
    for (const method of ['stock.picking.create', 'stock.picking.button_validate']) {
      Object.assign(state, { delayMs: 1500, delayOnly: method });
      const before_ = good();
      const claim = method.endsWith('create') ? await receive(old) : await WarrantyClaim.findOne({ code: old });
      if (method.endsWith('validate')) await ok(decide(claim, { decision: 'replace', replacementCode: fresh }));
      const waiting = await settled(claim.id);
      assert.match(waiting.steps.at(-1).error, /Cannot reach Odoo/);
      Object.assign(state, { delayMs: 0, delayOnly: null });
      const retried = await ok(call('POST', `/claims/${claim.id}/retry`));
      assert.ok(retried.steps.every((s) => s.status === 'done' && s.odooName));
      const origins = state.pickings.filter((p) => p.origin && p.origin.startsWith(claim.reference)).map((p) => p.origin);
      assert.equal(new Set(origins).size, origins.length);
      assert.equal(good(), method.endsWith('validate') ? before_ - 1 : before_);
    }
    // Scrap: Odoo itself would scrap again when a finished scrap is validated twice
    const claim = await WarrantyClaim.findOne({ code: old });
    Object.assign(state, { delayMs: 1500, delayOnly: 'stock.scrap.action_validate' });
    await put(claim, 'scrapped');
    await settled(claim.id);
    Object.assign(state, { delayMs: 0, delayOnly: null });
    const calls = state.calls.filter((c) => c === 'stock.scrap.action_validate').length;
    await ok(call('POST', `/claims/${claim.id}/retry`));
    assert.equal(state.calls.filter((c) => c === 'stock.scrap.action_validate').length, calls);
    assert.equal(warehouse.where(old), 'Virtual Locations/Scrap');
  });

  test('a step waits with its reason while Odoo is down, asks a question or is not set up', async () => {
    const { codes } = await soldRun();
    state.mode = 'down';
    const claim = await receive(codes[0]);
    assert.match((await settled(claim.id)).steps[0].error, /503/);
    state.mode = 'ok';
    state.askOnValidate = true;
    await call('POST', `/claims/${claim.id}/retry`);
    assert.match((await claimOf(claim.id)).steps[0].error, /not finished\. Open it in Odoo/);
    state.askOnValidate = false;
    await call('POST', `/claims/${claim.id}/retry`);
    assert.equal((await claimOf(claim.id)).steps[0].status, 'done');

    // Without an Odoo product the claim itself still works
    const plain = await Product.create({ name: `Plain ${Date.now()}`, warranty: WARRANTY });
    const run = await createRun({ productId: plain.id, quantity: 2 });
    await sell(run.codes[0], today());
    const second = await receive(run.codes[0]);
    await ok(decide(second, { decision: 'replace', replacementCode: run.codes[1] }));
    assert.match((await settled(second.id)).steps[1].error, /not linked to an Odoo product/);
    // The background job does not hammer Odoo with a step that just failed
    const { length } = state.calls;
    await sendClaimSteps(second.id);
    assert.equal(state.calls.length, length);
  });

  test('a piece somebody already moved in Odoo is not moved again', async () => {
    const { codes } = await soldRun();
    warehouse.transfer({ codes: [codes[0]], type: 1, from: 5, to: 31 });
    const claim = await receive(codes[0]);
    const [step] = (await settled(claim.id)).steps;
    assert.deepEqual([step.status, step.odooId], ['done', null]);
    assert.equal(state.pickings.some((p) => p.origin === `${claim.reference}/1`), false);
  });

  test('returned pieces may not be kept inside the main stock', async () => {
    const setup = await ok(call('GET', '/setup'));
    assert.deepEqual([setup.odooReturns.name, setup.odooRework.name, 'autoStartDays' in setup], ['WH/Returns', 'WH/Rework', false]);
    assert.ok(setup.locations.every((l) => l.name.startsWith('WH/')));
    for (const body of [{ returnsId: 30, reworkId: 32 }, { returnsId: 8, reworkId: 32 }, { returnsId: 31, reworkId: 31 }, { returnsId: 31 }, { returnsId: 5, reworkId: 32 }, {}, { autoStartDays: 90 }]) {
      assert.equal((await call('PUT', '/setup', { body })).status, 400, JSON.stringify(body));
    }
    assert.equal((await call('GET', '/setup', { auth: sales })).status, 403);
  });
});

describe('one warranty for one piece', () => {
  test('the Warranty page shows the sale date warranty of our pieces and the delivery rule for others', async () => {
    const run = await stockedRun({ quantity: 6 });
    const [sold, waiting, inStock, repaired, restocked, fresh] = run.codes;
    const delivered = addDays(today(), -60);
    state.lots.push({ id: 99001, name: 'OLD-SERIAL-1', product_id: [EARBUDS, 'Earbuds'], location_id: false });
    warehouse.addToStock(['OLD-SERIAL-1']);
    warehouse.deliver([sold, waiting, 'OLD-SERIAL-1', repaired, restocked], { partnerId: 601, date: new Date(`${delivered}T10:00:00Z`) });
    const saleDate = addDays(today(), -10);
    for (const code of [sold, repaired, restocked]) await sell(code, saleDate);
    // One piece goes out a second time after its repair, another one is good again and back in stock
    const repair = await receive(repaired);
    await ok(decide(repair, { decision: 'repair' }));
    await put(repair, 'given_back');
    const replaced = await receive(restocked);
    await ok(decide(replaced, { decision: 'replace', replacementCode: fresh }));
    await put(replaced, 'rework');
    await put(replaced, 'stock');
    for (const { id } of [repair, replaced]) assert.ok((await settled(id)).steps.every((s) => s.status === 'done'));

    const rows = (await request('GET', '/warranty/dispatches?limit=100&search=-', { auth: manager })).body;
    const row = (serial) => rows.data.find((r) => r.serial === serial);
    assert.deepEqual([row(sold).warrantyStart, row(sold).warrantyEnd, row(sold).status], [saleDate, warrantyEndFor(saleDate, WARRANTY), 'active']);
    assert.equal(row(waiting).status, 'not_started');
    assert.equal(row('OLD-SERIAL-1').warrantyStart.slice(0, 10), delivered);
    assert.ok(rows.summary.not_started >= 1);
    assert.deepEqual(rows.data.filter((r) => r.serial === repaired).map((r) => [r.dispatchedAt.slice(0, 10), r.status]), [[new Date().toISOString().slice(0, 10), 'active']]);
    assert.equal(row(restocked), undefined);

    const look = (serial) => ok(request('GET', `/warranty/lookup?serial=${encodeURIComponent(serial)}`, { auth: manager }));
    assert.equal((await look(`https://ostik.example/warranty?id=${sold}`)).warrantyEnd, warrantyEndFor(saleDate, WARRANTY));
    assert.equal((await look('old-serial-1')).dispatched, true);
    for (const code of [inStock, restocked]) assert.deepEqual([(await look(code)).dispatched, (await look(code)).status], [false, 'not_started']);
    assert.equal((await look('NOPE-1')).found, false);
  });
});
