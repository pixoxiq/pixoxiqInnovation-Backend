import Brand from '../../models/Brand.js';
import Product from '../../models/Product.js';
import WarrantyClaim from '../../models/WarrantyClaim.js';
import StoredFile from '../../models/StoredFile.js';
import WarrantyRun from '../../models/WarrantyRun.js';
import WarrantyUnit, { NOT_STARTED } from '../../models/WarrantyUnit.js';
import { usesPermissions } from '../../middleware/auth.js';
import { sniffFileType } from '../../middleware/upload.js';
import { isOdooEnabled } from '../../services/odoo.js';
import ApiError from '../../utils/ApiError.js';
import asyncHandler from '../../utils/asyncHandler.js';
import { buildListQuery, paginate } from '../../utils/queryBuilder.js';
import { cached, hrCall as odoo, requireModel } from '../hr/hrOdoo.js';
import { STATUSES, daysLeft, isDateKey, linkFor, newCode, parseCode, statusFilter, statusOf, today, warrantyEndFor } from './warrantyDates.js';
import { findOdooProducts } from './odooProducts.js';
import { pushSerials, removeSerials } from './warrantyOdoo.js';

// Warranty portal: a unique ID per product piece, and the warranty that starts on its sale date.
// The ID is the piece's serial number everywhere: engraved on the product, in the QR and in Odoo.
//
//   manager: creates IDs for a product + batch, marks or prints them, records the dispatch, corrects mistakes
//   sales:   opens an ID (QR scan or typed) and starts its warranty with the sale date, once.
//            A sale date before today (a start that was forgotten) needs a photo or PDF of the invoice.
//            Nobody approves it then: the returns staff compare the invoice when the piece comes back.
//            A warranty never starts by itself, so every sale date is a real sale.
//   public:  shop staff do the same without an account on the brand's own website or pixoxiq.com/warranty
//            (see the end of this file)
//
// Next to this file: brandController (brands and their pages), laserController (marking),
// claimController (returns), setupController (settings), warrantyOdoo (stock), warrantyJobs (background).
// modules/warranty shows all Odoo deliveries; for our own IDs it takes the warranty from here.

const MAX_PER_RUN = 1000;

/** Superadmins, older admin accounts, and accounts with "Warranty IDs" ticked */
export const canManage = (admin) =>
  admin.role === 'superadmin' || (usesPermissions(admin) ? admin.permissions.includes('warrantyIds') : admin.role === 'admin');

export const manageOnly = (req, res, next) =>
  next(canManage(req.admin) ? undefined : ApiError.forbidden('Only a warranty manager can do this'));

export const text = (value, max, name) => {
  const s = typeof value === 'string' ? value.trim() : '';
  if (s.length > max) throw ApiError.badRequest(`${name} is too long`);
  return s;
};

export const reasonFrom = (body) => {
  const reason = text(body?.reason, 300, 'Reason');
  if (reason.length < 3) throw ApiError.badRequest('Write the reason for this change');
  return reason;
};

// Customer details only for managers and for the person who entered them
const view = (unit, admin) => {
  const u = unit.toJSON();
  const day = today();
  const own = u.startedBy && String(u.startedBy) === String(admin._id);
  const full = canManage(admin) || own;
  return {
    id: u.id,
    code: u.code,
    run: u.run,
    brand: u.brand && { id: u.brand.id, name: u.brand.name },
    link: linkFor(u.code, unit.brand),
    productName: u.productName,
    sku: u.sku,
    batchNo: u.batchNo,
    warranty: u.warranty,
    dispatchDate: u.dispatchDate,
    dealer: u.dealer,
    referenceNo: u.referenceNo,
    saleDate: u.saleDate,
    warrantyEnd: u.warrantyEnd,
    startedAt: u.startedAt,
    replacedBy: u.replacedBy,
    replacementOf: u.replacementOf,
    status: statusOf(u, day),
    daysLeft: daysLeft(u, day),
    ...(full && {
      customerName: u.customerName,
      customerPhone: u.customerPhone,
      invoiceNo: u.invoiceNo,
      startedByName: u.startedByName,
      hasInvoice: Boolean(u.invoiceFile),
      lateStart: isLateStart(u),
    }),
    ...(canManage(admin) && { history: u.history, markedAt: u.markedAt, checkedAt: u.checkedAt, inOdoo: Boolean(u.odooLotId) }),
  };
};

export const findUnit = async (param) => {
  const code = parseCode(param);
  if (!code) throw ApiError.badRequest('Enter the full ID, for example PX-7K4M-92QD');
  const unit = await WarrantyUnit.findOne({ code }).populate('brand');
  if (!unit) throw ApiError.notFound(`${code} was not found. Check the letters and numbers on the product.`);
  return unit;
};

// ---------- Invoice of a late start ----------

// Photos from a phone, scans as PDF. Kept in the database and never public (see fileController.js)
export const INVOICE_TYPES = ['image/jpeg', 'image/png', 'image/webp', 'application/pdf'];
export const INVOICE_PURPOSE = 'warranty/invoice';
const INVOICE_EXT = { 'image/jpeg': '.jpg', 'image/png': '.png', 'image/webp': '.webp', 'application/pdf': '.pdf' };

/** Started on a later day than the sale date it was given: the start was forgotten at the sale */
export const isLateStart = (u) => Boolean(u.saleDate && u.startedAt && !u.replacementOf && u.saleDate < today(u.startedAt));

const INVOICE_NEEDED = 'The sale date is before today, so upload the invoice (a photo or PDF of the bill)';

const saveInvoice = async (file, code) => {
  const contentType = sniffFileType(file.buffer);
  if (!INVOICE_TYPES.includes(contentType)) throw ApiError.badRequest('The invoice must be a photo (JPG, PNG or WEBP) or a PDF');
  return StoredFile.create({ data: file.buffer, size: file.size, contentType, purpose: INVOICE_PURPOSE, filename: `invoice-${code}${INVOICE_EXT[contentType]}` });
};

/** Deletes an invoice file no piece points to any more (a replacement keeps the invoice of the first piece) */
const dropInvoice = async (fileId) => {
  if (fileId && !(await WarrantyUnit.exists({ invoiceFile: fileId }))) await StoredFile.deleteOne({ _id: fileId, purpose: INVOICE_PURPOSE });
};

const checkSaleDate = (saleDate, unit) => {
  if (!isDateKey(saleDate)) throw ApiError.badRequest('Choose the sale date');
  if (saleDate > today()) throw ApiError.badRequest('The sale date cannot be in the future');
  // A replacement was dispatched long after the sale it covers
  if (unit.dispatchDate && !unit.replacementOf && saleDate < unit.dispatchDate) {
    throw ApiError.badRequest(`The sale date cannot be before the dispatch date (${unit.dispatchDate})`);
  }
};

// ---------- Units (sales and managers) ----------

// GET /api/warranty-units?search=&status=&run=&page=&limit=
// Managers see every ID; sales accounts see the warranties they started themselves.
export const listUnits = asyncHandler(async (req, res) => {
  const scope = canManage(req.admin) ? {} : { startedBy: req.admin._id };
  const day = today();
  const status = STATUSES.includes(req.query.status) ? req.query.status : '';

  // An ID typed without dashes, or a scanned QR link, still finds its unit
  const code = parseCode(req.query.search);
  const search = code && (await WarrantyUnit.exists({ code })) ? code : req.query.search;
  const { filter, page, limit, skip } = buildListQuery({ ...req.query, search }, {
    searchFields: ['code', 'productName', 'sku', 'batchNo', 'dealer', 'referenceNo', 'customerName', 'customerPhone', 'invoiceNo'],
    filterFields: ['run'],
  });
  const where = { $and: [filter, scope, statusFilter(status, day)] };

  const [items, total, ...counted] = await Promise.all([
    WarrantyUnit.find(where).populate('brand', 'name warrantyUrl').sort('-startedAt -createdAt code').skip(skip).limit(limit),
    WarrantyUnit.countDocuments(where),
    ...STATUSES.map((s) => WarrantyUnit.countDocuments({ $and: [scope, statusFilter(s, day)] })),
  ]);
  res.json({
    success: true,
    data: items.map((u) => view(u, req.admin)),
    counts: Object.fromEntries(STATUSES.map((s, i) => [s, counted[i]])),
    pagination: { page, limit, total, pages: Math.ceil(total / limit) || 1 },
  });
});

// GET /api/warranty-units/u/:code
export const getUnit = asyncHandler(async (req, res) => {
  const unit = await findUnit(req.params.code);
  const claims = canManage(req.admin) ? await WarrantyClaim.find({ unit: unit._id }).sort('-createdAt').select('reference receivedDate decision place open') : undefined;
  res.json({ success: true, data: { ...view(unit, req.admin), claims }, today: today() });
});

// Starts the warranty of one ID. `by`: { id, name } of the account, or only the name of the shop.
// `invoice`: the uploaded bill (multer file in memory), required when the sale date is before today.
const start = async (param, body = {}, by, invoice) => {
  const unit = await findUnit(param);
  if (unit.replacedBy) throw new ApiError(409, `${unit.code} was replaced by another piece. Its warranty has moved to the new piece.`);
  if (!unit.warranty.period) throw ApiError.badRequest(`${unit.productName} is sold without warranty`);
  const { saleDate } = body;
  checkSaleDate(saleDate, unit);
  const customerName = text(body.customerName, 100, 'Customer name');
  const customerPhone = text(body.customerPhone, 20, 'Phone number');
  if (customerPhone && !/^\+?[0-9\s-]{7,20}$/.test(customerPhone)) throw ApiError.badRequest('Enter a valid phone number');
  const invoiceNo = text(body.invoiceNo, 60, 'Invoice number');
  const late = saleDate < today();
  if (late && !invoice) throw ApiError.badRequest(INVOICE_NEEDED);
  // Checked here as well, so no invoice is saved for nothing
  if (unit.saleDate) throw new ApiError(409, `The warranty of ${unit.code} was already started. Only ${unit.brand?.name || 'Pixoxiq'} can change it.`);

  const file = invoice ? await saveInvoice(invoice, unit.code) : null;
  // saleDate: null in the filter makes this work once only, even when two people submit together
  const started = await WarrantyUnit.findOneAndUpdate(
    { _id: unit._id, saleDate: null, replacedBy: null },
    {
      $set: {
        saleDate,
        warrantyEnd: warrantyEndFor(saleDate, unit.warranty),
        customerName,
        customerPhone,
        invoiceNo,
        invoiceFile: file?._id || null,
        startedBy: by.id || null,
        startedByName: by.name,
        startedAt: new Date(),
      },
      $push: { history: { action: 'started', byName: by.name, saleDate, reason: late ? 'Started after the sale day, with the invoice' : '' } },
    },
    { new: true }
  ).populate('brand');
  if (!started) {
    if (file) await StoredFile.deleteOne({ _id: file._id });
    throw new ApiError(409, `The warranty of ${unit.code} was already started. Only ${unit.brand?.name || 'Pixoxiq'} can change it.`);
  }
  return started;
};

// POST /api/warranty-units/u/:code/start  { saleDate, customerName?, customerPhone?, invoiceNo? } + invoice file
// (multipart). The invoice is required when the sale date is before today.
export const startWarranty = asyncHandler(async (req, res) => {
  const started = await start(req.params.code, req.body, { id: req.admin._id, name: req.admin.name }, req.file);
  res.json({ success: true, message: 'Warranty started', data: view(started, req.admin) });
});

// PATCH /api/warranty-units/u/:code/sale-date  { saleDate, reason } + invoice file (multipart)  (manager)
// A date before today needs the invoice here too, unless the piece already has one. Otherwise a warranty
// started with today's date could be moved to the past without a bill.
export const correctSaleDate = asyncHandler(async (req, res) => {
  const unit = await findUnit(req.params.code);
  if (unit.replacedBy) throw new ApiError(409, `This piece was replaced. Correct the date on ${unit.replacedBy} instead.`);
  if (!unit.saleDate) throw ApiError.badRequest('The warranty of this ID has not started yet');
  const { saleDate } = req.body || {};
  checkSaleDate(saleDate, unit);
  const reason = reasonFrom(req.body);
  if (saleDate < today() && !unit.invoiceFile && !req.file) throw ApiError.badRequest(INVOICE_NEEDED);
  const file = req.file ? await saveInvoice(req.file, unit.code) : null;
  const updated = await WarrantyUnit.findOneAndUpdate(
    { _id: unit._id, saleDate: unit.saleDate },
    {
      $set: { saleDate, warrantyEnd: warrantyEndFor(saleDate, unit.warranty), ...(file && { invoiceFile: file._id }) },
      $push: { history: { action: 'corrected', byName: req.admin.name, saleDate, previousSaleDate: unit.saleDate, reason } },
    },
    { new: true }
  ).populate('brand');
  if (!updated) {
    if (file) await StoredFile.deleteOne({ _id: file._id });
    throw new ApiError(409, 'This warranty was just changed by someone else. Open it again.');
  }
  if (file) await dropInvoice(unit.invoiceFile); // the bill it replaces
  // A claim that is not decided yet follows the corrected date
  const claim = await WarrantyClaim.findOne({ unit: unit._id, open: true, decision: null });
  if (claim) {
    claim.set({ warrantyEnd: updated.warrantyEnd, covered: claim.receivedDate <= updated.warrantyEnd });
    await claim.save();
  }
  res.json({ success: true, message: 'Sale date corrected', data: view(updated, req.admin) });
});

// POST /api/warranty-units/u/:code/cancel  { reason }  (manager)
// Wrong ID entered, or the piece came back unsold: the ID can be started again later.
export const cancelWarranty = asyncHandler(async (req, res) => {
  const unit = await findUnit(req.params.code);
  if (!unit.saleDate) throw ApiError.badRequest('The warranty of this ID has not started yet');
  if (unit.replacedBy || unit.replacementOf) throw new ApiError(409, 'This piece belongs to a warranty replacement, so its warranty cannot be cancelled');
  if (await WarrantyClaim.exists({ unit: unit._id, open: true })) throw new ApiError(409, 'This piece has an open warranty claim. Finish the claim first.');
  const reason = reasonFrom(req.body);
  const updated = await WarrantyUnit.findOneAndUpdate(
    { _id: unit._id, saleDate: unit.saleDate },
    {
      $set: NOT_STARTED,
      $push: { history: { action: 'cancelled', byName: req.admin.name, previousSaleDate: unit.saleDate, reason } },
    },
    { new: true }
  ).populate('brand');
  if (!updated) throw new ApiError(409, 'This warranty was just changed by someone else. Open it again.');
  await dropInvoice(unit.invoiceFile);
  res.json({ success: true, message: 'Warranty start cancelled', data: view(updated, req.admin) });
});

// GET /api/warranty-units/u/:code/invoice (manager): the bill uploaded with the start, to compare with a return
export const getInvoice = asyncHandler(async (req, res) => {
  const unit = await findUnit(req.params.code);
  const file = unit.invoiceFile ? await StoredFile.findById(unit.invoiceFile) : null;
  if (!file) throw ApiError.notFound('No invoice was uploaded for this piece');
  res.set({ 'Content-Type': file.contentType, 'Cache-Control': 'private, max-age=3600', 'X-Content-Type-Options': 'nosniff' });
  res.send(file.data);
});

// ---------- Sets of IDs (managers) ----------

// Warranty set for these Odoo products in our own catalogue (Admin panel > Products), by Odoo product id
const warrantiesOf = async (odooIds) => {
  const linked = await Product.find({ odooProductId: { $in: odooIds }, isActive: true }).sort('-order -name').select('warranty odooProductId');
  return new Map(linked.map((p) => [p.odooProductId, p.warranty]));
};

// GET /api/warranty-units/products?search=: Odoo products IDs can be created for.
// warranty: null when the product is not linked in our catalogue; it is then entered with the set
export const listProducts = asyncHandler(async (req, res) => {
  const items = await findOdooProducts({ search: req.query.search });
  const warranties = await warrantiesOf(items.map((p) => p.id));
  res.json({ success: true, data: items.map((p) => ({ ...p, warranty: warranties.get(p.id) || null })) });
});

// GET /api/warranty-units/customers: customer names from Odoo, suggested when IDs are created or dispatched.
// ?ids=true: every customer with its Odoo id, to link a brand to it
export const listCustomers = asyncHandler(async (req, res) => {
  const fields = await requireModel('res.partner', 'Customer list');
  const partners = await cached('warrantyUnits:customers', 60_000, () =>
    odoo('res.partner', 'search_read', {
      // customer_rank comes with Odoo Invoicing; without it customers cannot be told apart from other contacts
      domain: fields.has('customer_rank') ? [['customer_rank', '>', 0]] : [],
      fields: ['name'],
      order: 'name',
      limit: 5000,
    })
  );
  const data = req.query.ids === 'true' ? partners.map((p) => ({ id: p.id, name: p.name || '' })) : [...new Set(partners.map((p) => (p.name || '').trim()).filter(Boolean))];
  res.json({ success: true, data });
});

// GET /api/warranty-units/runs
export const listRuns = asyncHandler(async (req, res) => {
  const { items, pagination } = await paginate(WarrantyRun, { ...req.query, sort: undefined }, {
    searchFields: ['productName', 'sku', 'batchNo', 'dealer', 'referenceNo'],
    filterFields: ['brand'],
    defaultSort: '-createdAt',
    populate: [{ path: 'brand', select: 'name' }, { path: 'laser.station', select: 'name' }],
  });
  const filled = (field) => ({ $sum: { $cond: [{ $gt: [`$${field}`, null] }, 1, 0] } });
  const counts = await WarrantyUnit.aggregate([
    { $match: { run: { $in: items.map((r) => r._id) } } },
    { $group: { _id: '$run', started: filled('saleDate'), dispatched: filled('dispatchDate'), marked: filled('markedAt') } },
  ]);
  const byRun = new Map(counts.map(({ _id, ...c }) => [String(_id), c]));
  res.json({ success: true, data: items.map((r) => ({ ...r.toJSON(), started: 0, dispatched: 0, marked: 0, ...byRun.get(r.id) })), pagination });
});

export const findRun = async (id) => {
  const run = await WarrantyRun.findById(id).populate('brand');
  if (!run) throw ApiError.notFound('This set of IDs was not found');
  return run;
};

// GET /api/warranty-units/runs/:id: the set and all its IDs (for printing). QR of a piece = linkPrefix + ID
export const getRun = asyncHandler(async (req, res) => {
  const run = await findRun(req.params.id);
  const units = await WarrantyUnit.find({ run: run._id }).sort('code').select('code').lean();
  res.json({ success: true, data: { ...run.toJSON(), codes: units.map((u) => u.code), linkPrefix: linkFor('', run.brand) } });
});

const dispatchFrom = (body) => {
  const dispatchDate = body?.dispatchDate || null;
  if (dispatchDate && !isDateKey(dispatchDate)) throw ApiError.badRequest('Enter a valid dispatch date');
  if (dispatchDate && dispatchDate > today()) throw ApiError.badRequest('The dispatch date cannot be in the future');
  return {
    dispatchDate,
    dealer: text(body?.dealer, 150, 'Customer name'),
    referenceNo: text(body?.referenceNo, 60, 'Invoice / PO number'),
  };
};

// The period entered for this set, or the product's own when none is sent. 0 = sold without warranty
const warrantyFrom = (body, product) => {
  const { period, unit } = body.warranty === undefined ? { period: product.warranty?.period || 0, unit: product.warranty?.unit || 'months' } : body.warranty || {};
  if (!Number.isInteger(period) || period < 0 || period > 1200) throw ApiError.badRequest('Warranty must be a whole number from 1 to 1200, or 0 for no warranty');
  if (!['days', 'months', 'years'].includes(unit)) throw ApiError.badRequest('Choose days, months or years');
  return { period, unit, terms: product.warranty?.terms || '' };
};

// What the IDs are for: a product chosen from Odoo, or one of our own catalogue
const productFrom = async ({ odooProductId, productId }) => {
  if (odooProductId !== undefined) {
    const [found] = Number.isInteger(odooProductId) && odooProductId > 0 ? await findOdooProducts({ id: odooProductId }) : [];
    if (!found) throw ApiError.badRequest('Choose a product');
    const code = `[${found.sku}] `; // Odoo puts the code in front of the name
    const name = found.sku && found.name.startsWith(code) ? found.name.slice(code.length) : found.name;
    return { id: null, name, sku: found.sku, warranty: (await warrantiesOf([found.id])).get(found.id), odooProductId: found.id };
  }
  const product = typeof productId === 'string' && productId ? await Product.findById(productId) : null;
  if (!product) throw ApiError.badRequest('Choose a product');
  return product;
};

// POST /api/warranty-units/runs  { odooProductId | productId, quantity, brandId?, batchNo?, dispatchDate?, dealer?, referenceNo?, warranty?: { period, unit } }
// Without brandId the pieces are Pixoxiq's own and their QR opens pixoxiq.com/warranty
export const createRun = asyncHandler(async (req, res) => {
  const quantity = Number(req.body?.quantity);
  if (!Number.isInteger(quantity) || quantity < 1 || quantity > MAX_PER_RUN) {
    throw ApiError.badRequest(`Quantity must be a whole number from 1 to ${MAX_PER_RUN}`);
  }
  const product = await productFrom(req.body);
  const brandId = text(req.body.brandId, 40, 'Brand');
  const brand = brandId ? await Brand.findOne({ _id: brandId, isActive: true }) : null;
  if (brandId && !brand) throw ApiError.badRequest('Choose a brand');

  const shared = {
    productName: product.name,
    sku: product.sku,
    batchNo: text(req.body.batchNo, 60, 'Batch number'),
    brand: brand?._id || null,
    warranty: warrantyFrom(req.body, product),
    ...dispatchFrom(req.body),
  };
  const { odooProductId } = product;
  const run = await WarrantyRun.create({
    ...shared,
    product: product.id,
    quantity,
    odooProductId,
    odoo: { status: odooProductId ? 'pending' : 'none' },
    createdBy: req.admin._id,
    createdByName: req.admin.name,
  });
  try {
    // The unique index refuses an ID that already exists; the missing ones are then drawn again
    let missing = quantity;
    for (let attempt = 0; missing > 0; attempt += 1) {
      if (attempt === 5) throw new ApiError(500, 'Could not create the IDs, please try again');
      const docs = Array.from({ length: missing }, () => ({ ...shared, run: run._id, code: newCode() }));
      await WarrantyUnit.insertMany(docs, { ordered: false }).catch((err) => {
        if (err.code !== 11000) throw err;
      });
      missing = quantity - (await WarrantyUnit.countDocuments({ run: run._id }));
    }
  } catch (err) {
    // Never leave a half-made set behind
    await WarrantyUnit.deleteMany({ run: run._id });
    await run.deleteOne();
    throw err;
  }
  // In the background: the IDs are ready for printing whatever Odoo does
  pushSerials(run._id).catch((err) => console.error('[warranty] serial numbers not sent to Odoo:', err.message));
  res.status(201).json({ success: true, message: `${quantity} warranty ID(s) created`, data: { ...run.toJSON(), started: 0, dispatched: 0, marked: 0 } });
});

// POST /api/warranty-units/runs/:id/odoo: creates the serial numbers of a set in Odoo now (product linked later, or a failed try)
export const sendRunToOdoo = asyncHandler(async (req, res) => {
  const run = await findRun(req.params.id);
  if (!isOdooEnabled()) throw new ApiError(503, 'Odoo is not connected');
  // Until the first serial number exists in Odoo, the present link of a catalogue product counts
  if (run.product && !(await WarrantyUnit.exists({ run: run._id, odooLotId: { $ne: null } }))) {
    const product = await Product.findById(run.product).select('odooProductId');
    if (!product?.odooProductId) throw ApiError.badRequest(`Link "${run.productName}" to its Odoo product first (Admin panel > Products)`);
    await WarrantyRun.updateOne({ _id: run._id }, { $set: { odooProductId: product.odooProductId, 'odoo.status': 'pending' } });
  }
  await pushSerials(run._id);
  const { odoo: state } = await WarrantyRun.findById(run._id);
  if (state.status !== 'done') throw new ApiError(502, state.error || 'This set is being sent to Odoo. Look again in a minute.');
  res.json({ success: true, message: 'The serial numbers are in Odoo' });
});

// PATCH /api/warranty-units/runs/:id/dispatch  { dispatchDate, dealer, referenceNo }
// For the whole set, typed by hand. Pieces delivered in Odoo keep the delivery read from there.
export const setDispatch = asyncHandler(async (req, res) => {
  const run = await findRun(req.params.id);
  const dispatch = dispatchFrom(req.body);
  const typed = { run: run._id, odooPickingId: null, replacementOf: null };
  if (dispatch.dispatchDate) {
    const early = await WarrantyUnit.findOne({ ...typed, saleDate: { $ne: null, $lt: dispatch.dispatchDate } }).sort('saleDate');
    if (early) throw ApiError.badRequest(`${early.code} was already sold on ${early.saleDate}, before this dispatch date`);
  }
  run.set(dispatch);
  await run.save();
  const { matchedCount } = await WarrantyUnit.updateMany(typed, { $set: dispatch });
  const kept = run.quantity - matchedCount;
  res.json({ success: true, message: kept ? `Dispatch saved. ${kept} piece(s) keep their delivery from Odoo.` : 'Dispatch saved', data: run });
});

// DELETE /api/warranty-units/runs/:id: only while no piece was marked by the laser and no warranty was ever started
export const deleteRun = asyncHandler(async (req, res) => {
  const run = await findRun(req.params.id);
  if (await WarrantyUnit.exists({ run: run._id, 'history.0': { $exists: true } })) {
    throw new ApiError(409, 'A warranty in this set was already started, so it cannot be deleted');
  }
  if (await WarrantyUnit.exists({ run: run._id, markedAt: { $ne: null } })) {
    throw new ApiError(409, 'Products already carry serial numbers of this set, so it cannot be deleted');
  }
  if (run.laser.station) throw new ApiError(409, 'This set is at the laser. Stop it there first.');
  if (run.odoo.status !== 'none' && isOdooEnabled()) {
    if (run.odoo.leaseUntil > new Date()) throw new ApiError(409, 'This set is being sent to Odoo. Try again in a minute.');
    await removeSerials(run).catch((err) => {
      throw new ApiError(409, `Odoo did not remove the serial numbers: ${err.message}`);
    });
  }
  await WarrantyUnit.deleteMany({ run: run._id, saleDate: null });
  await run.deleteOne();
  res.json({ success: true, message: 'IDs deleted', data: { id: run.id } });
});

// ---------- Public page (pixoxiq.com/warranty and the brands' own websites, no login) ----------

// Anyone with the ID can read this, so no customer, shop, batch, dealer or replacement details
const publicView = async (u) => {
  const run = await WarrantyRun.findById(u.run).select('warranty');
  const { brand } = u;
  return {
    code: u.code,
    productName: u.productName,
    sku: u.sku,
    brand: brand && { name: brand.name, logoUrl: brand.logoUrl, supportPhone: brand.supportPhone, supportEmail: brand.supportEmail },
    warranty: { period: u.warranty.period, unit: u.warranty.unit, terms: run?.warranty.terms || '' },
    saleDate: u.saleDate,
    warrantyEnd: u.warrantyEnd,
    status: statusOf(u),
    daysLeft: daysLeft(u),
    today: today(),
  };
};

// GET /api/public/warranty/:code
export const getPublicWarranty = asyncHandler(async (req, res) => {
  res.json({ success: true, data: await publicView(await findUnit(req.params.code)) });
});

// POST /api/public/warranty/:code/start  { shopName, saleDate, customerName?, customerPhone?, invoiceNo? } + invoice
// file (multipart), required when the sale date is before today
export const startPublicWarranty = asyncHandler(async (req, res) => {
  const shopName = text(req.body?.shopName, 100, 'Shop name');
  if (shopName.length < 2) throw ApiError.badRequest('Enter the shop or staff name');
  const started = await start(req.params.code, req.body, { name: `${shopName} (public page)` }, req.file);
  res.json({ success: true, message: 'Warranty started', data: await publicView(started) });
});
