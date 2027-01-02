import { randomBytes } from 'node:crypto';
import fs from 'node:fs/promises';
import { fileURLToPath } from 'node:url';
import { sha256 } from '../../ai/crypto.js';
import env from '../../config/env.js';
import WarrantyRun from '../../models/WarrantyRun.js';
import WarrantyStation from '../../models/WarrantyStation.js';
import WarrantyUnit from '../../models/WarrantyUnit.js';
import ApiError from '../../utils/ApiError.js';
import asyncHandler from '../../utils/asyncHandler.js';
import { xlsx, zip } from '../../utils/zip.js';
import { linkFor, parseCode } from './warrantyDates.js';
import { findRun, text } from './warrantyUnitController.js';

// Laser marking of serial numbers.
//
//   portal (manager): sends a set to a laser PC, follows the progress, checks finished pieces by scanning
//   laser PC:         its program (laser-station/) asks for the next serial number when the operator starts
//                     the laser, and hands it to the laser software
//
// A serial number is given out once: it is marked as used in the same database write that picks it.
// A repeated request (lost answer, restarted program) gets the number it already had.

// Pieces still without a number on them. A sold piece must already carry it (printed label), so it never gets a second one
const toMark = (run) => ({ run: run._id, markedAt: null, saleDate: null, replacedBy: null });
const setName = (run) => `${run.productName}${run.batchNo ? `, batch ${run.batchNo}` : ''}`;
const countsOf = async (run) => {
  const [marked, checked, left] = await Promise.all([
    WarrantyUnit.countDocuments({ run: run._id, markedAt: { $ne: null } }),
    WarrantyUnit.countDocuments({ run: run._id, checkedAt: { $ne: null } }),
    WarrantyUnit.countDocuments(toMark(run)),
  ]);
  return { total: run.quantity, marked, checked, left };
};

// ---------- Laser PCs (managers) ----------

const findStation = async (id) => {
  const station = await WarrantyStation.findById(id);
  if (!station) throw ApiError.notFound('Laser PC not found');
  return station;
};

// GET /api/warranty-units/stations
export const listStations = asyncHandler(async (req, res) => {
  res.json({ success: true, data: await WarrantyStation.find().sort('name') });
});

// POST /api/warranty-units/stations  { name }
export const createStation = asyncHandler(async (req, res) => {
  const station = await WarrantyStation.create({ name: text(req.body?.name, 60, 'Name') });
  res.status(201).json({ success: true, message: 'Laser PC added. Download its program now.', data: station });
});

// DELETE /api/warranty-units/stations/:id
export const deleteStation = asyncHandler(async (req, res) => {
  const station = await findStation(req.params.id);
  const run = await WarrantyRun.findOne({ 'laser.station': station._id });
  if (run && (await WarrantyUnit.exists(toMark(run)))) throw new ApiError(409, `${station.name} is marking ${setName(run)}. Stop it first.`);
  if (run) await WarrantyRun.updateOne({ _id: run._id }, { $set: { 'laser.station': null } });
  await station.deleteOne();
  res.json({ success: true, message: 'Laser PC removed', data: { id: station.id } });
});

const PROGRAM = fileURLToPath(new URL('../../../laser-station/', import.meta.url));
const PROGRAM_PORT = 8901;

// POST /api/warranty-units/stations/:id/program: ZIP with the program, already set up for this laser PC.
// The secret code inside is new every time, so a copy that was downloaded before stops working.
export const downloadProgram = asyncHandler(async (req, res) => {
  const station = await findStation(req.params.id);
  const windowsText = async (name) => (await fs.readFile(`${PROGRAM}${name}`, 'utf8')).replace(/\r?\n/g, '\r\n');
  const code = `laser_${randomBytes(24).toString('base64url')}`;
  const files = [
    { name: 'laser-station/start.cmd', data: await windowsText('start.cmd') },
    { name: 'laser-station/laser-station.ps1', data: await windowsText('laser-station.ps1') },
    { name: 'laser-station/README.txt', data: await windowsText('README.md') },
    { name: 'laser-station/station.json', data: JSON.stringify({ name: station.name, api: `${env.apiPublicUrl}/api/laser`, code, port: PROGRAM_PORT }, null, 2) },
  ];
  station.set({ tokenHash: sha256(code), downloadedAt: new Date(), lastSeenAt: null });
  await station.save();
  res.set({ 'Content-Type': 'application/zip', 'Content-Disposition': 'attachment; filename="laser-station.zip"', 'Cache-Control': 'no-store' });
  res.send(zip(files));
});

// ---------- Marking a set (managers) ----------

// GET /api/warranty-units/runs/:id/laser: progress of a set, and the laser PCs it can go to
export const getLaser = asyncHandler(async (req, res) => {
  const run = await findRun(req.params.id);
  const [counts, stations, recent] = await Promise.all([
    countsOf(run),
    WarrantyStation.find().sort('name'),
    WarrantyUnit.find({ run: run._id, markedAt: { $ne: null } }).sort('-markedAt').limit(15).select('code markedAt checkedAt'),
  ]);
  const { laser, ...set } = run.toJSON();
  res.json({
    success: true,
    data: {
      set: { id: set.id, productName: set.productName, sku: set.sku, batchNo: set.batchNo, quantity: set.quantity, brandName: set.brand?.name || 'Pixoxiq' },
      example: linkFor('PX-7K4M-92QD', run.brand),
      laser: { ...laser, station: stations.find((s) => s._id.equals(laser.station)) || null },
      counts,
      stations,
      recent,
    },
  });
});

// POST /api/warranty-units/runs/:id/laser  { stationId }
export const sendToLaser = asyncHandler(async (req, res) => {
  const run = await findRun(req.params.id);
  if (run.laser.station) throw new ApiError(409, 'This set is already at a laser. Stop it there first.');
  const station = await findStation(text(req.body?.stationId, 40, 'Laser PC'));
  if (!(await WarrantyUnit.exists(toMark(run)))) throw new ApiError(409, 'Every piece of this set is already marked');
  const busy = await WarrantyRun.findOne({ 'laser.station': station._id });
  if (busy) {
    // One set at a time: the next one may be another product and needs another EZCAD file
    if (await WarrantyUnit.exists(toMark(busy))) throw new ApiError(409, `${station.name} is still marking ${setName(busy)}. Stop that set first.`);
    await WarrantyRun.updateOne({ _id: busy._id, 'laser.station': station._id }, { $set: { 'laser.station': null } });
  }
  await WarrantyRun.updateOne(
    { _id: run._id, 'laser.station': null },
    { $set: { 'laser.station': station._id, 'laser.sentAt': new Date(), 'laser.sentByName': req.admin.name } }
  );
  res.json({ success: true, message: `Sent to ${station.name}` });
});

// POST /api/warranty-units/runs/:id/laser/stop: the pieces left can be sent again later
export const stopLaser = asyncHandler(async (req, res) => {
  const run = await findRun(req.params.id);
  await WarrantyRun.updateOne({ _id: run._id }, { $set: { 'laser.station': null } });
  res.json({ success: true, message: 'Stopped' });
});

// POST /api/warranty-units/runs/:id/laser/put-back  { code }: the marked piece was thrown away, the next product gets its number
export const putBack = asyncHandler(async (req, res) => {
  const run = await findRun(req.params.id);
  const unit = await WarrantyUnit.findOneAndUpdate(
    { run: run._id, code: parseCode(req.body?.code), markedAt: { $ne: null }, saleDate: null, odooPickingId: null, replacedBy: null },
    { $set: { markedAt: null, markRequest: null, checkedAt: null } }
  );
  if (!unit) throw new ApiError(409, 'This number cannot be used again: it is not marked yet, or its product was already dispatched or sold');
  res.json({ success: true, message: `${unit.code} goes on the next product` });
});

// POST /api/warranty-units/runs/:id/scan  { code }: checks the QR of a finished piece. Two pieces must never carry one number.
export const scanPiece = asyncHandler(async (req, res) => {
  const run = await findRun(req.params.id);
  const scanned = text(req.body?.code, 300, 'Scanned text');
  const code = parseCode(scanned);
  const unit = code && (await WarrantyUnit.findOne({ code }));
  const answer = (ok, message) => res.json({ success: true, data: { ok, code, message } });

  if (!unit) return answer(false, `"${scanned.slice(0, 80)}" is not one of our serial numbers`);
  if (!unit.run.equals(run._id)) return answer(false, `${code} belongs to another set (${unit.productName}${unit.batchNo ? `, batch ${unit.batchNo}` : ''})`);
  const expected = linkFor(code, run.brand);
  if (/^https?:/i.test(scanned) && scanned.toLowerCase() !== expected.toLowerCase()) return answer(false, `The QR opens ${scanned}, but it must open ${expected}. Check the EZCAD file.`);

  const now = new Date();
  // Marked from the Excel file: this scan is the first time we hear of it
  const first = await WarrantyUnit.updateOne({ _id: unit._id, checkedAt: null }, { $set: { checkedAt: now, markedAt: unit.markedAt || now } });
  if (!first.modifiedCount) return answer(false, `${code} was already scanned. Is it the same product? If not, two products carry one number: keep both aside.`);
  return answer(true, `${code} is correct`);
});

// GET /api/warranty-units/runs/:id/laser.xlsx: pieces not marked yet, for laser software that reads a file
export const downloadLaserFile = asyncHandler(async (req, res) => {
  const run = await findRun(req.params.id);
  if (run.laser.station) throw new ApiError(409, 'This set is at a laser now. Stop it there first, or the same numbers get marked twice.');
  const units = await WarrantyUnit.find(toMark(run)).sort('code').select('code').lean();
  if (!units.length) throw new ApiError(409, 'Every piece of this set is already marked');
  await WarrantyRun.updateOne({ _id: run._id }, { $set: { 'laser.fileAt': new Date(), 'laser.fileByName': req.admin.name } });
  const name = `${run.productName}-${run.batchNo || run.id}`.replace(/[^\w-]+/g, '-').slice(0, 80);
  res.set({ 'Content-Type': 'application/vnd.openxmlformats-officedocument.spreadsheetml.sheet', 'Content-Disposition': `attachment; filename="${name}.xlsx"`, 'Cache-Control': 'no-store' });
  res.send(xlsx([['URL', 'SERIAL'], ...units.map((u) => [linkFor(u.code, run.brand), u.code])]));
});

// ---------- Program on the laser PC (no admin login) ----------

export const requireStation = asyncHandler(async (req, res, next) => {
  const code = req.get('X-Laser-Station') || '';
  const station = code && code.length <= 200 ? await WarrantyStation.findOne({ tokenHash: sha256(code) }) : null;
  if (!station) throw ApiError.unauthorized('This laser PC is not registered any more. Download its program again from Warranty Portal > Setup.');
  await WarrantyStation.updateOne({ _id: station._id }, { $set: { lastSeenAt: new Date() } });
  req.station = station;
  next();
});

const currentSet = (station) => WarrantyRun.findOne({ 'laser.station': station._id }).populate('brand');
const jobView = async (run) => ({ id: run.id, name: setName(run), brand: run.brand?.name || 'Pixoxiq', ...(await countsOf(run)) });

// GET /api/laser/job: the set at this laser PC, or null
export const getJob = asyncHandler(async (req, res) => {
  const run = await currentSet(req.station);
  res.json({ success: true, data: run ? await jobView(run) : null });
});

// POST /api/laser/next  { job, request }: the next serial number. `request` is the PC's own id for this product.
export const takeNext = asyncHandler(async (req, res) => {
  const { job, request } = req.body || {};
  if (typeof request !== 'string' || !/^[\w-]{16,64}$/.test(request)) throw ApiError.badRequest('Invalid request');
  const run = await currentSet(req.station);
  // Stopped or exchanged in the portal since the PC last looked: the operator has to see that first
  if (!run || run.id !== job) throw new ApiError(409, 'This set is no longer at this laser');
  const unit =
    (await WarrantyUnit.findOne({ run: run._id, markRequest: request })) ||
    (await WarrantyUnit.findOneAndUpdate(toMark(run), { $set: { markedAt: new Date(), markRequest: request } }, { new: true, sort: { code: 1 } }));
  if (!unit) throw new ApiError(409, 'Every piece of this set is marked');
  res.json({ success: true, data: { serial: unit.code, url: linkFor(unit.code, run.brand), job: await jobView(run) } });
});
