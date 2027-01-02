import Brand from '../../models/Brand.js';
import WarrantyClaim from '../../models/WarrantyClaim.js';
import WarrantyRun from '../../models/WarrantyRun.js';
import WarrantySettings from '../../models/WarrantySettings.js';
import WarrantyUnit, { NOT_DISPATCHED, NOT_STARTED } from '../../models/WarrantyUnit.js';
import { isOdooEnabled, odooCall } from '../../services/odoo.js';
import { safeError } from '../../services/production.js';
import { cached, m2o, odooDateTime } from '../hr/hrOdoo.js';
import { today } from './warrantyDates.js';

// Warranty Portal <-> Odoo 19 Inventory. Odoo owns the stock, this portal owns the warranty; the
// serial number (stock.lot name = warranty ID) is the link between them.
//
//  Out: serial numbers of a new set, and the stock movements of a warranty claim (return, replacement,
//       rework, scrap).
//  In:  deliveries and returns of our serial numbers, for the dispatch date and the customer.
//
// Safe to repeat: serial numbers are looked up by name before they are created, and every stock
// document carries the claim reference as its source, so a lost answer never creates a second one.
// Whatever fails stays pending with its reason and is tried again (warrantyJobs.js).

const LEASE_MS = 3 * 60 * 1000;
const CLAIM_PREFIX = 'WCL-';
const fromOdoo = (s) => new Date(`${String(s).replace(' ', 'T')}Z`); // Odoo's UTC "YYYY-MM-DD HH:MM:SS"
const problem = (message) => Object.assign(new Error(message), { status: 422 });
const free = (field) => ({ $or: [{ [field]: null }, { [field]: { $lt: new Date() } }] });
const lease = () => new Date(Date.now() + LEASE_MS);

// ---------- Serial numbers of a set ----------

const LOTS_PER_CALL = 200;

const lotsFor = async (productId, codes) => {
  const found = await odooCall('stock.lot', 'search_read', { domain: [['product_id', '=', productId], ['name', 'in', codes]], fields: ['name'] });
  const lots = new Map(found.map((l) => [l.name, l.id]));
  const missing = codes.filter((code) => !lots.has(code));
  if (missing.length) {
    const ids = await odooCall('stock.lot', 'create', { vals_list: missing.map((name) => ({ name, product_id: productId })) });
    missing.forEach((code, i) => lots.set(code, ids[i]));
  }
  if (codes.some((code) => !lots.get(code))) throw new Error('Odoo did not return every serial number');
  return lots;
};

/** Creates the serial numbers of a set in Odoo. Never throws: the reason is kept on the set. */
export const pushSerials = async (runId) => {
  if (!isOdooEnabled()) return;
  const run = await WarrantyRun.findOneAndUpdate(
    { _id: runId, 'odoo.status': 'pending', ...free('odoo.leaseUntil') },
    { $set: { 'odoo.leaseUntil': lease(), 'odoo.triedAt': new Date() } },
    { new: true }
  );
  if (!run) return;
  let result = { 'odoo.status': 'done', 'odoo.error': '' };
  try {
    const [product] = await odooCall('product.product', 'read', { ids: [run.odooProductId], fields: ['tracking'] });
    if (product?.tracking !== 'serial') {
      throw problem('This product is not tracked by serial number in Odoo. Open it in Odoo and set tracking to "By Unique Serial Number".');
    }
    for (;;) {
      const units = await WarrantyUnit.find({ run: run._id, odooLotId: null }).select('code').limit(LOTS_PER_CALL).lean();
      if (!units.length) break;
      const lots = await lotsFor(run.odooProductId, units.map((u) => u.code));
      await WarrantyUnit.bulkWrite(units.map((u) => ({ updateOne: { filter: { _id: u._id }, update: { $set: { odooLotId: lots.get(u.code) } } } })));
    }
  } catch (err) {
    result = { 'odoo.error': safeError(err) };
  }
  await WarrantyRun.updateOne({ _id: run._id }, { $set: { ...result, 'odoo.leaseUntil': null } });
};

export const pushPendingSerials = async () => {
  const runs = await WarrantyRun.find({ 'odoo.status': 'pending' }).sort('odoo.triedAt').limit(20).select('_id');
  for (const run of runs) await pushSerials(run._id);
};

/** Takes the unused serial numbers of a set out of Odoo. Throws when Odoo already used one of them. */
export const removeSerials = async (run) => {
  const codes = await WarrantyUnit.distinct('code', { run: run._id });
  const lots = await odooCall('stock.lot', 'search_read', { domain: [['product_id', '=', run.odooProductId], ['name', 'in', codes]], fields: ['name'] });
  if (lots.length) await odooCall('stock.lot', 'unlink', { ids: lots.map((l) => l.id) });
};

// ---------- Dispatch (deliveries in Odoo) ----------

const LINES_PER_CALL = 500;
// Lines are read again from this long before the last one seen: a long transfer in Odoo can be saved late
const OVERLAP_MS = 60 * 60 * 1000;

// What one stock movement in Odoo changes on our piece, or null when it changes nothing
const changeFor = (unit, line, picking) => {
  // Old records only: a warranty that began by itself (no longer done) was never a real sale
  const auto = unit.history.at(-1)?.action === 'auto_started';
  if (unit.replacedBy || unit.replacementOf) return null; // the claim sets these itself
  const date = today(fromOdoo(line.date));
  if (line.picking_code === 'outgoing') {
    if (unit.odooPickingId === picking.id || (unit.saleDate && unit.saleDate < date)) return null;
    return {
      $set: {
        dispatchDate: date,
        dealer: (m2o(picking.partner_id)?.name || '').slice(0, 150),
        referenceNo: String(picking.origin || picking.name).slice(0, 60),
        odooPickingId: picking.id,
        odooPartnerId: m2o(picking.partner_id)?.id ?? null,
      },
    };
  }
  // Came back unsold: it waits for its next dispatch, and a warranty that began by itself is taken back
  if (!unit.odooPickingId || (unit.saleDate && !auto)) return null;
  return {
    $set: { ...NOT_DISPATCHED, ...(auto && NOT_STARTED) },
    ...(auto && {
      $push: { history: { action: 'cancelled', at: new Date(), byName: 'Odoo', previousSaleDate: unit.saleDate, reason: `Returned unsold (${picking.name})` } },
    }),
  };
};

/** Copies new deliveries and returns of our serial numbers from Odoo. Returns how many pieces changed. */
export const pullDispatches = async () => {
  const settings = await WarrantySettings.get();
  // The very first run begins with the deliveries of this moment. Older ones are left alone, so years
  // of Odoo history are not read in one go
  if (!settings.dispatchSyncedTo) {
    settings.dispatchSyncedTo = new Date();
    await settings.save();
  }
  if (!(await WarrantyRun.exists({}))) return 0;
  const since = new Date(settings.dispatchSyncedTo.getTime() - OVERLAP_MS);
  let changed = 0;
  for (let offset = 0; ; offset += LINES_PER_CALL) {
    const lines = await odooCall('stock.move.line', 'search_read', {
      domain: [['picking_code', 'in', ['outgoing', 'incoming']], ['state', '=', 'done'], ['lot_id', '!=', false], ['date', '>=', odooDateTime(since)]],
      fields: ['lot_id', 'picking_id', 'picking_code', 'date'],
      order: 'date, id',
      limit: LINES_PER_CALL,
      offset,
    });
    const latest = new Map(lines.filter((l) => l.picking_id).map((l) => [l.lot_id[1], l])); // the last movement counts
    const units = await WarrantyUnit.find({ code: { $in: [...latest.keys()] } });
    if (units.length) {
      const ids = [...new Set(units.map((u) => latest.get(u.code).picking_id[0]))];
      const pickings = new Map((await odooCall('stock.picking', 'read', { ids, fields: ['name', 'origin', 'partner_id'] })).map((p) => [p.id, p]));
      for (const unit of units) {
        const line = latest.get(unit.code);
        const picking = pickings.get(line.picking_id[0]);
        if (String(picking.origin || '').startsWith(CLAIM_PREFIX)) continue; // our own claim documents
        const update = changeFor(unit, line, picking);
        // saleDate in the filter: a warranty started in this moment is not overwritten
        if (update) changed += (await WarrantyUnit.updateOne({ _id: unit._id, saleDate: unit.saleDate }, update)).modifiedCount;
      }
    }
    if (lines.length) await WarrantySettings.updateOne({ _id: settings._id }, { $set: { dispatchSyncedTo: fromOdoo(lines.at(-1).date) } });
    if (lines.length < LINES_PER_CALL) return changed;
  }
};

// ---------- Stock movements of a claim ----------

// Where Odoo has a serial number now; null when Odoo never had it in stock
const whereIs = async (lotId) => {
  const [quant] = await odooCall('stock.quant', 'search_read', { domain: [['lot_id', '=', lotId], ['quantity', '>', 0]], fields: ['location_id'], limit: 1 });
  if (!quant) return null;
  const [location] = await odooCall('stock.location', 'read', { ids: [quant.location_id[0]], fields: ['usage'] });
  return { id: location.id, name: quant.location_id[1], usage: location.usage };
};

// Warehouse of the Returns location, and the location Odoo uses for customers
const stockSetup = (returnsId) =>
  cached(`warrantyUnits:stock:${returnsId}`, 10 * 60_000, async () => {
    const fields = ['lot_stock_id', 'in_type_id', 'out_type_id', 'int_type_id'];
    const [returns] = await odooCall('stock.location', 'read', { ids: [returnsId], fields: ['warehouse_id'] });
    const [warehouse] = await odooCall('stock.warehouse', 'search_read', {
      domain: returns?.warehouse_id ? [['id', '=', returns.warehouse_id[0]]] : [],
      fields,
      limit: 1,
    });
    const [customers] = await odooCall('stock.location', 'search_read', { domain: [['usage', '=', 'customer']], fields: ['name'], order: 'id', limit: 1 });
    if (!warehouse || !customers) throw problem('Odoo has no warehouse or customer location');
    return { warehouse, customers: { id: customers.id, usage: 'customer' } };
  });

const ready = (settings) => settings.odooReturns?.id && settings.odooRework?.id;

/** Why this piece cannot be given as a replacement from good stock; '' when it can, or when Odoo cannot tell */
export const replacementProblem = async (unit) => {
  const settings = await WarrantySettings.get();
  if (!isOdooEnabled() || !unit.odooLotId) return '';
  let at;
  try {
    at = await whereIs(unit.odooLotId);
  } catch {
    return '';
  }
  if (!at || at.usage !== 'internal') return `Odoo does not show ${unit.code} in stock. Add it to the stock in Odoo first, or choose another piece.`;
  if ([settings.odooReturns?.id, settings.odooRework?.id].includes(at.id)) return `${unit.code} is in ${at.name}, not in good stock. Choose another piece.`;
  return '';
};

// The Odoo document that moves one piece: a stock.scrap, or a stock.picking (receipt, delivery, internal transfer)
const documentValues = async ({ unit, productId, from, to, warehouse }) => {
  if (to.usage === 'inventory') return { product_id: productId, lot_id: unit.odooLotId, location_id: from.id, scrap_qty: 1 };
  const [product] = await odooCall('product.product', 'read', { ids: [productId], fields: ['uom_id'] });
  const uomId = product.uom_id[0];
  const kind = to.usage === 'customer' ? 'out' : from.usage === 'internal' ? 'int' : 'in';
  const brand = unit.odooPartnerId ? null : await Brand.findById(unit.brand).select('odooPartnerId');
  const partnerId = kind === 'int' ? null : unit.odooPartnerId || brand?.odooPartnerId;
  const places = { location_id: from.id, location_dest_id: to.id };
  const line = { product_id: productId, product_uom_id: uomId, quantity: 1, lot_id: unit.odooLotId, ...places };
  const move = { product_id: productId, product_uom: uomId, product_uom_qty: 1, picked: true, ...places, move_line_ids: [[0, 0, line]] };
  return { picking_type_id: warehouse[`${kind}_type_id`][0], partner_id: partnerId || false, ...places, move_ids: [[0, 0, move]] };
};

const isThere = (now, step, to, faulty) => {
  if (!now) return false;
  if (step.to === 'stock') return now.usage === 'internal' && !faulty.includes(now.id);
  if (step.to === 'returns' || step.to === 'rework') return now.id === to.id;
  return now.usage === to.usage; // customer, scrap
};

// Moves the piece of one step in Odoo. Answers what to save on the step; throws the reason when it cannot.
const sendStep = async (claim, step) => {
  const unit = await WarrantyUnit.findOne({ code: step.code });
  const run = unit && (await WarrantyRun.findById(unit.run));
  if (!run?.odooProductId) throw problem('The product is not linked to an Odoo product. Link it in Admin panel > Products, then send the serial numbers of this set to Odoo.');
  if (!unit.odooLotId) throw problem('This serial number is not in Odoo yet. Send the serial numbers of this set to Odoo first.');
  const settings = await WarrantySettings.get();
  if (!ready(settings)) throw problem('Choose the Returns and Rework locations in Warranty Portal > Setup.');

  const { warehouse, customers } = await stockSetup(settings.odooReturns.id);
  const faulty = [settings.odooReturns.id, settings.odooRework.id];
  const to = {
    returns: { id: faulty[0], usage: 'internal' },
    rework: { id: faulty[1], usage: 'internal' },
    stock: { id: warehouse.lot_stock_id[0], usage: 'internal' },
    customer: customers,
    scrap: { usage: 'inventory' },
  }[step.to];
  const origin = `${claim.reference}/${claim.steps.indexOf(step) + 1}`;
  const scrap = step.to === 'scrap';
  const model = scrap ? 'stock.scrap' : 'stock.picking';
  const saved = (doc) => ({ odooModel: model, odooId: doc.id, odooName: doc.name });

  // An earlier try can have created or even finished the document although its answer was lost
  const [existing] = await odooCall(model, 'search_read', { domain: [['origin', '=', origin], ['state', '!=', 'cancel']], fields: ['name', 'state'], limit: 1 });
  if (existing?.state === 'done') return saved(existing);
  const now = await whereIs(unit.odooLotId);
  if (isThere(now, step, to, faulty)) return {}; // somebody moved it in Odoo by hand

  let id = existing?.id;
  if (!id) {
    // A piece Odoo never had in stock can only come from a customer
    const from = now || (step.to === 'returns' ? customers : null);
    if (!from) throw problem(`Odoo does not show ${step.code} in stock. Correct the stock in Odoo, then try again.`);
    const values = await documentValues({ unit, productId: run.odooProductId, from, to, warehouse });
    [id] = await odooCall(model, 'create', { vals_list: [{ ...values, origin }] });
  }
  // Never sent for a finished document: validating a scrap twice scraps a second piece.
  // The context answers Odoo's questions: nothing remains to deliver, no text message to the customer
  if (scrap) await odooCall(model, 'action_validate', { ids: [id] });
  else await odooCall(model, 'button_validate', { ids: [id], context: { skip_backorder: true, skip_sms: true } });

  // Odoo may answer with another question instead of finishing, so only its own state counts
  const [after] = await odooCall(model, 'read', { ids: [id], fields: ['name', 'state'] });
  if (after.state !== 'done') throw problem(`${after.name} was created in Odoo but is not finished. Open it in Odoo and validate it there.`);
  return saved(after);
};

const retryDelay = (attempts) => Math.min(10 * 60 * 1000 * 2 ** Math.max(attempts - 1, 0), 12 * 60 * 60 * 1000);

// First step that may run now: a piece moves in order, different pieces do not wait for each other
const nextStep = (claim) => {
  const waiting = new Set();
  return claim.steps.find((s) => {
    if (s.status === 'done' || waiting.has(s.code)) return false;
    waiting.add(s.code);
    return !s.nextRetryAt || s.nextRetryAt <= new Date();
  });
};

/** Sends the stock movements of a claim to Odoo. Never throws: the reason is kept on the step. */
export const sendClaimSteps = async (claimId) => {
  if (!isOdooEnabled()) return;
  const mine = await WarrantyClaim.findOneAndUpdate({ _id: claimId, 'steps.status': 'pending', ...free('leaseUntil') }, { $set: { leaseUntil: lease() } });
  if (!mine) return;
  try {
    for (;;) {
      const claim = await WarrantyClaim.findByIdAndUpdate(claimId, { $set: { leaseUntil: lease() } }, { new: true });
      const step = nextStep(claim);
      if (!step) break;
      let result;
      try {
        result = { ...(await sendStep(claim, step)), status: 'done', error: '', doneAt: new Date(), nextRetryAt: null };
      } catch (err) {
        const attempts = step.attempts + 1;
        result = { error: safeError(err), attempts, nextRetryAt: new Date(Date.now() + retryDelay(attempts)) };
      }
      const values = Object.fromEntries(Object.entries(result).map(([k, v]) => [`steps.$.${k}`, v]));
      await WarrantyClaim.updateOne({ _id: claimId, 'steps._id': step._id }, { $set: values });
    }
  } finally {
    await WarrantyClaim.updateOne({ _id: claimId }, { $set: { leaseUntil: null } });
  }
};

export const sendPendingClaims = async () => {
  const due = { status: 'pending', $or: [{ nextRetryAt: null }, { nextRetryAt: { $lte: new Date() } }] };
  const claims = await WarrantyClaim.find({ steps: { $elemMatch: due } }).sort('updatedAt').limit(20).select('_id');
  for (const claim of claims) await sendClaimSteps(claim._id);
};
