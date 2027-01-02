import StoredFile from '../../models/StoredFile.js';
import WarrantyClaim from '../../models/WarrantyClaim.js';
import WarrantyRun from '../../models/WarrantyRun.js';
import WarrantyUnit, { NOT_DISPATCHED, NOT_STARTED } from '../../models/WarrantyUnit.js';
import { sniffImageType } from '../../middleware/upload.js';
import ApiError from '../../utils/ApiError.js';
import asyncHandler from '../../utils/asyncHandler.js';
import { paginate } from '../../utils/queryBuilder.js';
import { isDateKey, parseCode, randomText, statusOf, today } from './warrantyDates.js';
import { replacementProblem, sendClaimSteps } from './warrantyOdoo.js';
import { findUnit, isLateStart, text } from './warrantyUnitController.js';

// Products that come back under warranty (managers only).
//
//   1. receive   the piece is put in Returns; in warranty or not is decided by the day it arrived
//   2. decide    replace (another piece goes out), repair (same piece, to rework) or reject (goes back)
//   3. place     the returned piece goes to rework, scrap or, once it is good again, back to stock
//
// A replacement keeps the sale date and the end date of the first piece: no extra warranty.
// Every step also moves the stock in Odoo; that runs in the background (warrantyOdoo.js).

export const MAX_PHOTOS = 4;

const findClaim = async (id) => {
  const claim = await WarrantyClaim.findById(id);
  if (!claim) throw ApiError.notFound('Claim not found');
  return claim;
};

const inBackground = (claim) => sendClaimSteps(claim._id).catch((err) => console.error(`[warranty] stock of claim ${claim.reference} not sent:`, err.message));

const noteFrom = (body, required) => {
  const note = text(body?.note, 500, 'Note');
  if (required && note.length < 3) throw ApiError.badRequest(required);
  return note;
};

// GET /api/warranty-units/claims?open=true|false&search=&page=
export const listClaims = asyncHandler(async (req, res) => {
  // A scanned QR link still finds its piece
  const code = parseCode(req.query.search);
  const search = code && (await WarrantyUnit.exists({ code })) ? code : req.query.search;
  const { items, pagination } = await paginate(WarrantyClaim, { ...req.query, search }, {
    searchFields: ['reference', 'code', 'replacementCode', 'productName', 'dealer', 'customerName', 'customerPhone'],
    filterFields: ['open'],
  });
  const open = await WarrantyClaim.countDocuments({ open: true });
  res.json({ success: true, data: items, counts: { open }, pagination });
});

// GET /api/warranty-units/claims/:id
// sale: how the warranty was started, so the staff can compare it with the customer's bill. A start made
// after the sale day always has the invoice (GET /u/:code/invoice)
export const getClaim = asyncHandler(async (req, res) => {
  const claim = await findClaim(req.params.id);
  const unit = await WarrantyUnit.findById(claim.unit).select('code saleDate warrantyEnd startedAt startedByName invoiceNo invoiceFile replacementOf customerName customerPhone');
  const sale = unit && {
    saleDate: unit.saleDate,
    warrantyEnd: unit.warrantyEnd,
    startedAt: unit.startedAt,
    startedByName: unit.startedByName,
    invoiceNo: unit.invoiceNo,
    customerName: unit.customerName,
    customerPhone: unit.customerPhone,
    hasInvoice: Boolean(unit.invoiceFile),
    lateStart: isLateStart(unit),
  };
  res.json({ success: true, data: { ...claim.toJSON(), sale } });
});

// POST /api/warranty-units/claims (multipart: code, receivedDate, problem, customerName?, customerPhone?, photos[])
export const createClaim = asyncHandler(async (req, res) => {
  const unit = await findUnit(req.body?.code);
  const status = statusOf(unit);
  if (status === 'none') throw ApiError.badRequest(`${unit.productName} is sold without warranty`);
  if (status === 'replaced') throw new ApiError(409, `${unit.code} was already replaced by ${unit.replacedBy}`);
  if (status === 'not_started') throw ApiError.badRequest('The warranty of this piece has not started. Start it first with the sale date and a photo of the bill.');
  const existing = await WarrantyClaim.findOne({ unit: unit._id, open: true });
  if (existing) throw new ApiError(409, `This piece already has the open claim ${existing.reference}`);

  const { receivedDate } = req.body;
  if (!isDateKey(receivedDate) || receivedDate > today()) throw ApiError.badRequest('Choose the day the product was received');
  if (receivedDate < unit.saleDate) throw ApiError.badRequest(`The product cannot be received before it was sold (${unit.saleDate})`);
  const problem = text(req.body.problem, 1000, 'Problem');
  if (problem.length < 3) throw ApiError.badRequest('Write what is wrong with the product');

  const files = (req.files || []).map((f) => ({ data: f.buffer, size: f.size, contentType: sniffImageType(f.buffer), purpose: 'warranty/claim-photo' }));
  if (files.some((f) => !f.contentType)) throw ApiError.badRequest('Photos must be JPG, PNG or WEBP images');
  const photos = (await StoredFile.create(files)).map((f) => f._id);
  let claim;
  try {
    claim = await WarrantyClaim.create({
      reference: `WCL-${today().slice(2).replace(/-/g, '')}-${randomText(6)}`,
      unit: unit._id,
      code: unit.code,
      productName: unit.productName,
      dealer: unit.dealer,
      receivedDate,
      warrantyEnd: unit.warrantyEnd,
      covered: receivedDate <= unit.warrantyEnd,
      problem,
      customerName: text(req.body.customerName, 100, 'Customer name') || unit.customerName,
      customerPhone: text(req.body.customerPhone, 20, 'Phone number') || unit.customerPhone,
      photos,
      steps: [{ code: unit.code, to: 'returns' }],
      history: [{ action: 'received', byName: req.admin.name }],
    });
  } catch (err) {
    StoredFile.deleteMany({ _id: { $in: photos } }).catch(() => {});
    throw err.code === 11000 ? new ApiError(409, 'This piece already has an open claim') : err;
  }
  inBackground(claim);
  res.status(201).json({ success: true, message: `Claim ${claim.reference} created`, data: claim });
});

// GET /api/warranty-units/claims/:id/photos/:fileId: customers' photos are not public
export const getClaimPhoto = asyncHandler(async (req, res) => {
  const claim = await findClaim(req.params.id);
  const file = claim.photos.some((p) => String(p) === req.params.fileId) ? await StoredFile.findById(req.params.fileId) : null;
  if (!file) throw ApiError.notFound('Photo not found');
  res.set({ 'Content-Type': file.contentType, 'Cache-Control': 'private, max-age=3600', 'X-Content-Type-Options': 'nosniff' });
  res.send(file.data);
});

// ---------- Replacement ----------

const sameProduct = async (...units) => {
  const [a, b] = await Promise.all(units.map((u) => WarrantyRun.findById(u.run).select('product odooProductId')));
  return Boolean((a.odooProductId && a.odooProductId === b.odooProductId) || (a.product && a.product.equals(b.product)));
};

// Gives the new piece the rest of the old piece's warranty, and closes the old one. Safe to repeat.
const replaceUnit = async ({ claim, old, body, admin }) => {
  const fresh = await findUnit(body.replacementCode);
  if (fresh._id.equals(old._id)) throw ApiError.badRequest('Scan the new piece, not the returned one');
  if (body.otherProduct !== true && !(await sameProduct(fresh, old))) {
    throw ApiError.badRequest(`${fresh.code} is another product (${fresh.productName}). Tick "Another product" if the customer agreed to it.`);
  }
  const unused = { saleDate: null, replacedBy: null, replacementOf: null, odooPickingId: null };
  if (fresh.replacementOf !== old.code) {
    if (fresh.saleDate || fresh.replacedBy || fresh.odooPickingId) throw new ApiError(409, `${fresh.code} was already sold, dispatched or replaced. Choose another piece.`);
    const why = await replacementProblem(fresh);
    if (why) throw new ApiError(409, why);
  }
  const taken = await WarrantyUnit.findOneAndUpdate(
    { _id: fresh._id, $or: [unused, { replacementOf: old.code }] },
    {
      $set: {
        replacementOf: old.code,
        saleDate: old.saleDate,
        warrantyEnd: old.warrantyEnd,
        warranty: old.warranty,
        customerName: claim.customerName,
        customerPhone: claim.customerPhone,
        invoiceNo: old.invoiceNo,
        invoiceFile: old.invoiceFile, // the same bill covers the replacement
        startedBy: admin._id,
        startedByName: admin.name,
        startedAt: new Date(),
        dispatchDate: today(),
        dealer: old.dealer,
        referenceNo: claim.reference,
        odooPartnerId: old.odooPartnerId,
      },
      ...(fresh.replacementOf !== old.code && { $push: { history: { action: 'replacement', byName: admin.name, saleDate: old.saleDate, reason: `${claim.reference}, for ${old.code}` } } }),
    }
  );
  if (!taken) throw new ApiError(409, `${fresh.code} was just used by someone else. Choose another piece.`);
  const closed = await WarrantyUnit.findOneAndUpdate(
    { _id: old._id, replacedBy: null },
    { $set: { replacedBy: fresh.code }, $push: { history: { action: 'replaced', byName: admin.name, reason: `${claim.reference}, by ${fresh.code}` } } }
  );
  if (!closed && old.replacedBy !== fresh.code) {
    // Another manager replaced it in this moment: free the piece again
    await WarrantyUnit.updateOne(
      { _id: fresh._id, replacementOf: old.code },
      {
        $set: { ...NOT_STARTED, ...NOT_DISPATCHED, replacementOf: null, warranty: fresh.warranty },
        $pop: { history: 1 },
      }
    );
    throw new ApiError(409, 'This piece was just replaced by someone else. Open the claim again.');
  }
  return fresh.code;
};

// POST /api/warranty-units/claims/:id/decision  { decision, replacementCode?, otherProduct?, note? }
export const decideClaim = asyncHandler(async (req, res) => {
  const claim = await findClaim(req.params.id);
  const { decision } = req.body || {};
  if (!['replace', 'repair', 'reject'].includes(decision)) throw ApiError.badRequest('Choose replace, repair or reject');
  // A piece that could not be repaired can still be replaced
  const giveUpRepair = claim.decision === 'repair' && claim.place === 'rework' && decision === 'replace';
  if (!claim.open || (claim.decision && !giveUpRepair)) throw new ApiError(409, 'This claim is already decided');
  const note = noteFrom(
    req.body,
    (decision === 'reject' && 'Write the reason for the rejection') || (decision === 'replace' && !claim.covered && 'This piece was out of warranty when it came back. Write why it is replaced anyway.')
  );

  const change = { decision };
  let step;
  if (decision === 'replace') {
    const old = await findUnit(claim.code);
    change.replacementCode = await replaceUnit({ claim, old, body: req.body, admin: req.admin });
    step = { code: change.replacementCode, to: 'customer' };
  } else if (decision === 'repair') {
    change.place = 'rework';
    step = { code: claim.code, to: 'rework' };
  } else {
    Object.assign(change, { place: 'given_back', open: false });
    step = { code: claim.code, to: 'customer' };
  }
  const updated = await WarrantyClaim.findOneAndUpdate(
    { _id: claim._id, open: true, decision: claim.decision, place: claim.place },
    { $set: change, $push: { steps: step, history: { action: decision, byName: req.admin.name, note } } },
    { new: true }
  );
  if (!updated) throw new ApiError(409, 'This claim was just changed by someone else. Open it again.');
  inBackground(updated);
  res.json({ success: true, message: 'Decision saved', data: updated });
});

// ---------- Returned piece ----------

// Where the returned piece can go next, by decision and present place
const NEXT = {
  replace: { returns: ['rework', 'scrapped'], rework: ['stock', 'scrapped'] },
  repair: { rework: ['given_back'] },
};
const ODOO_PLACE = { rework: 'rework', scrapped: 'scrap', stock: 'stock', given_back: 'customer' };

// POST /api/warranty-units/claims/:id/place  { place, note? }
export const placePiece = asyncHandler(async (req, res) => {
  const claim = await findClaim(req.params.id);
  const { place } = req.body || {};
  if (!claim.open || !NEXT[claim.decision]?.[claim.place]?.includes(place)) throw new ApiError(409, 'The returned piece cannot go there now');
  const note = noteFrom(req.body);
  const updated = await WarrantyClaim.findOneAndUpdate(
    { _id: claim._id, open: true, decision: claim.decision, place: claim.place },
    { $set: { place, open: place === 'rework' }, $push: { steps: { code: claim.code, to: ODOO_PLACE[place] }, history: { action: place, byName: req.admin.name, note } } },
    { new: true }
  );
  if (!updated) throw new ApiError(409, 'This claim was just changed by someone else. Open it again.');
  if (place === 'stock') {
    // Good again: it can be sold or given as a replacement, with the warranty of its own set
    const unit = await WarrantyUnit.findById(claim.unit);
    const { period, unit: length } = (await WarrantyRun.findById(unit.run).select('warranty')).warranty;
    await WarrantyUnit.updateOne(
      { _id: unit._id, replacedBy: claim.replacementCode },
      {
        $set: { ...NOT_STARTED, ...NOT_DISPATCHED, replacedBy: null, replacementOf: null, warranty: { period, unit: length } },
        $push: { history: { action: 'restocked', byName: req.admin.name, previousSaleDate: unit.saleDate, reason: `${claim.reference}, replaced by ${claim.replacementCode}` } },
      }
    );
  }
  inBackground(updated);
  res.json({ success: true, message: 'Saved', data: updated });
});

// POST /api/warranty-units/claims/:id/retry: sends the waiting stock movements to Odoo now
export const retryClaim = asyncHandler(async (req, res) => {
  const claim = await findClaim(req.params.id);
  await WarrantyClaim.updateOne({ _id: claim._id }, { $set: { 'steps.$[waiting].nextRetryAt': null } }, { arrayFilters: [{ 'waiting.status': 'pending' }] });
  await sendClaimSteps(claim._id);
  res.json({ success: true, message: 'Tried again', data: await findClaim(req.params.id) });
});
