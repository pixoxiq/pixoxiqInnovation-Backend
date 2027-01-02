import { Router } from 'express';
import { protect, authorize } from '../../middleware/auth.js';
import { createUploader } from '../../middleware/upload.js';
import { createBrand, deleteBrand, listBrands, updateBrand } from './brandController.js';
import { MAX_PHOTOS, createClaim, decideClaim, getClaim, getClaimPhoto, listClaims, placePiece, retryClaim } from './claimController.js';
import {
  createStation,
  deleteStation,
  downloadLaserFile,
  downloadProgram,
  getLaser,
  listStations,
  putBack,
  scanPiece,
  sendToLaser,
  stopLaser,
} from './laserController.js';
import { getSetup, syncNow, updateSetup } from './setupController.js';
import {
  INVOICE_TYPES,
  cancelWarranty,
  correctSaleDate,
  createRun,
  deleteRun,
  getInvoice,
  getRun,
  getUnit,
  listCustomers,
  listProducts,
  listRuns,
  listUnits,
  manageOnly,
  sendRunToOdoo,
  setDispatch,
  startWarranty,
} from './warrantyUnitController.js';

// Warranty portal API, mounted at /api/warranty-units. Open to superadmins, older admin accounts, and
// accounts with "Warranty Portal" (check an ID, start its warranty) or "Warranty IDs" ticked.
// Everything after manageOnly (creating and marking IDs, corrections, brands, returns, setup) needs "Warranty IDs".
const router = Router();

router.use(protect, authorize('superadmin', 'admin'));

router.get('/', listUnits);
router.get('/u/:code', getUnit);
// Invoice (photo or PDF) required when the sale date is before today; kept in the database, never public
const invoice = createUploader('warranty', { databaseFields: ['invoice'], databaseTypes: INVOICE_TYPES }).single('invoice');
router.post('/u/:code/start', invoice, startWarranty);

router.use(manageOnly);

router.get('/u/:code/invoice', getInvoice);
router.patch('/u/:code/sale-date', invoice, correctSaleDate);
router.post('/u/:code/cancel', cancelWarranty);
router.get('/products', listProducts);
router.get('/customers', listCustomers);

router.get('/runs', listRuns);
router.post('/runs', createRun);
router.get('/runs/:id', getRun);
router.patch('/runs/:id/dispatch', setDispatch);
router.post('/runs/:id/odoo', sendRunToOdoo);
router.delete('/runs/:id', deleteRun);

// Laser marking of a set
router.get('/runs/:id/laser', getLaser);
router.post('/runs/:id/laser', sendToLaser);
router.post('/runs/:id/laser/stop', stopLaser);
router.post('/runs/:id/laser/put-back', putBack);
router.get('/runs/:id/laser.xlsx', downloadLaserFile);
router.post('/runs/:id/scan', scanPiece);
router.get('/stations', listStations);
router.post('/stations', createStation);
router.post('/stations/:id/program', downloadProgram);
router.delete('/stations/:id', deleteStation);

// Kept in the database (not on disk) so images survive restarts and redeploys
const logo = createUploader('brands', { databaseFields: ['logo'] }).single('logo');
router.get('/brands', listBrands);
router.post('/brands', logo, createBrand);
router.put('/brands/:id', logo, updateBrand);
router.delete('/brands/:id', deleteBrand);

router.get('/claims', listClaims);
router.post('/claims', createUploader('claims', { databaseFields: ['photos'] }).array('photos', MAX_PHOTOS), createClaim);
router.get('/claims/:id', getClaim);
router.get('/claims/:id/photos/:fileId', getClaimPhoto);
router.post('/claims/:id/decision', decideClaim);
router.post('/claims/:id/place', placePiece);
router.post('/claims/:id/retry', retryClaim);

router.get('/setup', getSetup);
router.put('/setup', updateSetup);
router.post('/sync', syncNow);

export default router;
