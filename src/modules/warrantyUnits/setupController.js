import WarrantySettings from '../../models/WarrantySettings.js';
import { isOdooEnabled } from '../../services/odoo.js';
import ApiError from '../../utils/ApiError.js';
import asyncHandler from '../../utils/asyncHandler.js';
import { hrCall as odoo, requireModel } from '../hr/hrOdoo.js';
import { runWarrantyJobs } from './warrantyJobs.js';

// Settings of the Warranty Portal (managers only): the Odoo locations for returned pieces.

const settingsView = (s) => ({ odooReturns: s.odooReturns, odooRework: s.odooRework });

const internalLocations = async () => {
  await requireModel('stock.location', 'Inventory');
  const rows = await odoo('stock.location', 'search_read', { domain: [['usage', '=', 'internal']], fields: ['complete_name'], order: 'complete_name', limit: 500 });
  return rows.map((l) => ({ id: l.id, name: l.complete_name }));
};

// GET /api/warranty-units/setup
export const getSetup = asyncHandler(async (req, res) => {
  const settings = await WarrantySettings.get();
  let locations = [];
  let odooError = '';
  try {
    locations = await internalLocations();
  } catch (err) {
    odooError = err.message;
  }
  res.json({ success: true, data: { ...settingsView(settings), odooConnected: isOdooEnabled(), odooError, locations } });
});

// A faulty piece inside the main stock would be sent to the next customer by Odoo
const checkLocations = async (ids) => {
  const locations = await internalLocations();
  const chosen = ids.map((id) => locations.find((l) => l.id === id));
  if (chosen.some((l) => !l)) throw ApiError.badRequest('Choose both locations from the list');
  if (ids[0] === ids[1]) throw ApiError.badRequest('Returns and Rework must be two different locations');
  const warehouses = await odoo('stock.warehouse', 'search_read', { domain: [], fields: ['lot_stock_id'] });
  const inside = await odoo('stock.location', 'search_read', {
    domain: [['id', 'in', ids], ['id', 'child_of', warehouses.map((w) => w.lot_stock_id[0])]],
    fields: ['complete_name'],
  });
  if (inside.length) {
    throw ApiError.badRequest(`"${inside[0].complete_name}" belongs to the main stock, so Odoo could send a faulty piece to a customer. Create the location next to the stock in Odoo, for example WH/Returns.`);
  }
  return chosen;
};

// PUT /api/warranty-units/setup  { returnsId, reworkId }
export const updateSetup = asyncHandler(async (req, res) => {
  const { returnsId, reworkId } = req.body || {};
  const settings = await WarrantySettings.get();
  [settings.odooReturns, settings.odooRework] = await checkLocations([returnsId, reworkId]);
  await settings.save();
  res.json({ success: true, message: 'Settings saved', data: settingsView(settings) });
});

// POST /api/warranty-units/sync: the background work now (serial numbers, deliveries, claims)
export const syncNow = asyncHandler(async (req, res) => {
  if (!isOdooEnabled()) throw new ApiError(503, 'Odoo is not connected. A superadmin can set it up in the admin panel (Settings > Odoo).');
  const { dispatched, errors } = await runWarrantyJobs();
  if (errors.length) throw new ApiError(502, errors[0]);
  res.json({ success: true, message: dispatched ? `${dispatched} piece(s) updated from Odoo` : 'Nothing new in Odoo', data: { dispatched } });
});
