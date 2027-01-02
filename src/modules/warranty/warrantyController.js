import ApiError from '../../utils/ApiError.js';
import asyncHandler from '../../utils/asyncHandler.js';
import { isOdooEnabled } from '../../services/odoo.js';
import { modelFields, pick, m2o, hrCall as odoo, cached } from '../hr/hrOdoo.js';
import { daysLeft as daysLeftOf, parseCode, statusOf } from '../warrantyUnits/warrantyDates.js';
import WarrantySettings from '../../models/WarrantySettings.js';
import WarrantyUnit from '../../models/WarrantyUnit.js';

// Warranty / serial number tracking (admin panel > Warranty). Read only against Odoo Inventory.
//
// Source of truth: Odoo delivery orders (stock.picking, type "outgoing", state "done").
// Every delivered unit is a stock.move.line; when the product is tracked by serial number in
// Odoo, that line carries the serial (stock.lot).
//
// One warranty per piece: a serial number made in the Warranty Portal has the warranty shown there
// (sale date, replacement). Any other serial starts on the delivery date and lasts the months set in
// WarrantySettings (default, or a per-product override). Nothing from Odoo is copied into MongoDB.

const MAX_LINES = 5000; // delivered lines read per refresh (newest first)
const DAY = 86400000;

const requireInventory = async () => {
  if (!isOdooEnabled()) throw new ApiError(503, 'Odoo is not connected');
  if (!(await modelFields('stock.move.line'))) throw ApiError.notFound('The Odoo Inventory app is not installed');
};

const addMonths = (date, months) => {
  const d = new Date(date);
  const day = d.getUTCDate();
  d.setUTCDate(1);
  d.setUTCMonth(d.getUTCMonth() + months);
  const last = new Date(Date.UTC(d.getUTCFullYear(), d.getUTCMonth() + 1, 0)).getUTCDate();
  d.setUTCDate(Math.min(day, last));
  return d;
};

const parseOdoo = (s) => (s ? new Date(`${String(s).replace(' ', 'T')}Z`) : null);

// Delivered lines from Odoo, newest first
const readLines = async (filter = []) => {
  const fields = await modelFields('stock.move.line');
  const lines = await odoo('stock.move.line', 'search_read', {
    domain: [['picking_code', '=', 'outgoing'], ['state', '=', 'done'], ...filter],
    fields: pick(fields, ['lot_id', 'lot_name', 'product_id', 'picking_id', 'picking_partner_id', 'move_partner_id', 'date', 'quantity', 'qty_done']),
    order: 'date desc, id desc',
    limit: MAX_LINES,
  });
  return lines.map((l) => ({
    id: l.id,
    serial: Array.isArray(l.lot_id) ? l.lot_id[1] : l.lot_name || null,
    lotId: Array.isArray(l.lot_id) ? l.lot_id[0] : null,
    product: m2o(l.product_id),
    delivery: m2o(l.picking_id),
    customer: m2o(l.move_partner_id) || m2o(l.picking_partner_id),
    dispatchedAt: l.date || null,
    quantity: l.quantity ?? l.qty_done ?? 0,
  }));
};

// Shaped once and cached briefly (Odoo Online rate-limits bursts)
const deliveredLines = () => cached('warranty:lines', 60_000, () => readLines());

// Warranty of a piece with our own serial number, in the words of this page
const portalWarranty = (unit, settings) => {
  const daysLeft = daysLeftOf(unit);
  const status = { in: daysLeft <= settings.expiringDays ? 'expiring' : 'active', out: 'expired' }[statusOf(unit)] || statusOf(unit);
  return {
    portalCode: unit.code,
    warranty: { period: unit.warranty.period, unit: unit.warranty.unit },
    warrantyStart: unit.saleDate,
    warrantyEnd: unit.warrantyEnd,
    daysLeft,
    status,
  };
};

/** Our own pieces among these serial numbers, by serial number */
const portalUnits = async (serials) => {
  const units = await WarrantyUnit.find({ code: { $in: serials.filter(Boolean) } }).select('code warranty saleDate warrantyEnd replacedBy history.action history.at').lean();
  return new Map(units.map((u) => [u.code, u]));
};

// One of our pieces that came back to good stock after this delivery is no longer with that customer
const isBack = (line, unit) => {
  const restocked = unit?.history?.findLast((h) => h.action === 'restocked');
  return Boolean(restocked) && parseOdoo(line.dispatchedAt) < restocked.at;
};

const withWarranty = (line, settings, unit, now = Date.now()) => {
  if (unit) return { ...line, ...portalWarranty(unit, settings) };
  const override = settings.overrides.find((o) => o.productId === line.product?.id);
  const months = override ? override.months : settings.defaultMonths;
  const start = parseOdoo(line.dispatchedAt);
  const end = start ? addMonths(start, months) : null;
  const daysLeft = end ? Math.ceil((end.getTime() - now) / DAY) : null;
  let status = 'unknown';
  if (end) status = daysLeft < 0 ? 'expired' : daysLeft <= settings.expiringDays ? 'expiring' : 'active';
  return {
    ...line,
    warrantyMonths: months,
    warrantyStart: start ? start.toISOString() : null,
    warrantyEnd: end ? end.toISOString() : null,
    daysLeft,
    status,
  };
};

const STATUSES = ['active', 'expiring', 'expired', 'unknown', 'not_started', 'replaced', 'none'];

// GET /api/warranty/dispatches?search=&status=&serial=with|without&page=&limit=
export const listDispatches = asyncHandler(async (req, res) => {
  await requireInventory();
  const settings = await WarrantySettings.get();
  const lines = await deliveredLines();
  const units = await portalUnits(lines.map((l) => l.serial));
  // One row for each piece of ours, its last delivery: after a claim the same piece can go out again
  const shown = new Set();
  const all = [];
  for (const line of lines) {
    const unit = units.get(line.serial);
    if (unit && (shown.has(unit.code) || isBack(line, unit))) continue;
    if (unit) shown.add(unit.code);
    all.push(withWarranty(line, settings, unit));
  }

  const summary = { total: all.length, serialised: 0, ...Object.fromEntries(STATUSES.map((s) => [s, 0])) };
  for (const r of all) {
    summary[r.status] += 1;
    if (r.serial) summary.serialised += 1;
  }

  const term = String(req.query.search || '').trim().toLowerCase().slice(0, 80);
  const status = STATUSES.includes(req.query.status) ? req.query.status : '';
  const serialFilter = req.query.serial;
  let rows = all;
  if (status) rows = rows.filter((r) => r.status === status);
  if (serialFilter === 'with') rows = rows.filter((r) => r.serial);
  if (serialFilter === 'without') rows = rows.filter((r) => !r.serial);
  if (term) {
    rows = rows.filter((r) =>
      [r.serial, r.product?.name, r.customer?.name, r.delivery?.name].some((v) => v && v.toLowerCase().includes(term))
    );
  }

  const limit = Math.min(Math.max(Number(req.query.limit) || 25, 1), 100);
  const pageNo = Math.max(Number(req.query.page) || 1, 1);
  res.json({
    success: true,
    data: rows.slice((pageNo - 1) * limit, pageNo * limit),
    summary,
    truncated: all.length >= MAX_LINES,
    pagination: { page: pageNo, limit, total: rows.length, pages: Math.max(Math.ceil(rows.length / limit), 1) },
  });
});

// GET /api/warranty/lookup?serial=XYZ  — exact serial check (case-insensitive); a scanned QR link works too
export const lookupSerial = asyncHandler(async (req, res) => {
  await requireInventory();
  const typed = String(req.query.serial || '').trim().slice(0, 300);
  if (!typed) throw ApiError.badRequest('Enter a serial number');
  const settings = await WarrantySettings.get();
  const unit = (await portalUnits([parseCode(typed)])).values().next().value;
  const serial = unit ? unit.code : typed.slice(0, 80);
  // Asked from Odoo for this serial only: the list above holds just the newest deliveries
  const lots = (await odoo('stock.lot', 'search_read', { domain: [['name', '=ilike', serial]], fields: ['name', 'product_id', 'location_id'], limit: 50 }))
    .filter((l) => l.name.toLowerCase() === serial.toLowerCase());
  const lines = lots.length ? (await readLines([['lot_id', 'in', lots.map((l) => l.id)]])).filter((l) => !isBack(l, unit)) : [];
  if (lines.length) {
    // The newest delivery of that serial is the one in the customer's hands
    return res.json({ success: true, data: { found: true, dispatched: true, ...withWarranty(lines[0], settings, unit), history: lines.length } });
  }
  // Known but not delivered in Odoo (in stock, or not sent to Odoo)
  if (lots.length || unit) {
    const [lot] = lots;
    return res.json({
      success: true,
      data: { found: true, dispatched: false, serial: lot?.name || serial, product: m2o(lot?.product_id), location: m2o(lot?.location_id), ...(unit && portalWarranty(unit, settings)) },
    });
  }
  res.json({ success: true, data: { found: false, serial } });
});

// Warranty period settings
const settingsView = (s) => ({ defaultMonths: s.defaultMonths, expiringDays: s.expiringDays, overrides: s.overrides });

export const getSettings = asyncHandler(async (req, res) => {
  res.json({ success: true, data: settingsView(await WarrantySettings.get()) });
});

const intIn = (v, min, max, name) => {
  const n = Number(v);
  if (!Number.isInteger(n) || n < min || n > max) throw new ApiError(400, `${name} must be a whole number from ${min} to ${max}`);
  return n;
};

export const updateSettings = asyncHandler(async (req, res) => {
  const s = await WarrantySettings.get();
  const { defaultMonths, expiringDays, overrides } = req.body || {};
  if (defaultMonths !== undefined) s.defaultMonths = intIn(defaultMonths, 0, 240, 'Default warranty');
  if (expiringDays !== undefined) s.expiringDays = intIn(expiringDays, 1, 365, 'Expiring-soon days');
  if (overrides !== undefined) {
    if (!Array.isArray(overrides) || overrides.length > 500) throw new ApiError(400, 'Invalid product overrides');
    const seen = new Set();
    s.overrides = overrides
      .map((o) => ({
        productId: intIn(o.productId, 1, Number.MAX_SAFE_INTEGER, 'Product'),
        productName: String(o.productName || '').slice(0, 200),
        months: intIn(o.months, 0, 240, 'Warranty months'),
      }))
      .filter((o) => !seen.has(o.productId) && seen.add(o.productId));
  }
  await s.save();
  res.json({ success: true, message: 'Warranty settings saved', data: settingsView(s) });
});

// Products for the override picker (Odoo products that were delivered at least once)
export const listProducts = asyncHandler(async (req, res) => {
  await requireInventory();
  const map = new Map();
  for (const l of await deliveredLines()) if (l.product && !map.has(l.product.id)) map.set(l.product.id, l.product);
  res.json({ success: true, data: [...map.values()].sort((a, b) => a.name.localeCompare(b.name)) });
});
