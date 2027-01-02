import mongoose from 'mongoose';
import { toJSONPlugin } from './plugins.js';

/** Values of a piece whose warranty has not started, and of a piece that is not dispatched */
export const NOT_STARTED = { saleDate: null, warrantyEnd: null, customerName: '', customerPhone: '', invoiceNo: '', invoiceFile: null, startedBy: null, startedByName: '', startedAt: null };
export const NOT_DISPATCHED = { dispatchDate: null, dealer: '', referenceNo: '', odooPickingId: null, odooPartnerId: null };

// Every change to a warranty after the ID was created
const eventSchema = new mongoose.Schema(
  {
    action: {
      type: String,
      // auto_started: only in old records, from when a warranty began by itself after the dispatch;
      // replaced: the customer got another piece;
      // replacement: given for a returned piece; restocked: repaired and back in good stock
      enum: ['started', 'auto_started', 'corrected', 'cancelled', 'replaced', 'replacement', 'restocked'],
      required: true,
    },
    at: { type: Date, default: Date.now },
    byName: { type: String, default: '' },
    saleDate: { type: String, default: null }, // sale date after the change
    previousSaleDate: { type: String, default: null },
    reason: { type: String, default: '' },
  },
  { _id: false }
);

// One physical product piece with its own warranty ID: the serial number engraved on the piece as text
// and QR, and its serial number in Odoo.
// Dates are calendar dates in India stored as "YYYY-MM-DD", so they compare and sort as text.
// The status (not started / in / out of warranty) is never stored: it follows from warrantyEnd and
// today's date (see modules/warrantyUnits/warrantyDates.js).
const warrantyUnitSchema = new mongoose.Schema(
  {
    code: { type: String, required: true, unique: true }, // "PX-7K4M-92QD"
    run: { type: mongoose.Schema.Types.ObjectId, ref: 'WarrantyRun', required: true, index: true },
    // Copied from the run, so lists can be searched without a join
    productName: { type: String, required: true },
    sku: { type: String, default: '' },
    batchNo: { type: String, default: '' },
    brand: { type: mongoose.Schema.Types.ObjectId, ref: 'Brand', default: null }, // null = Pixoxiq
    warranty: {
      period: { type: Number, required: true }, // 0 = sold without warranty
      unit: { type: String, enum: ['days', 'months', 'years'], required: true },
    },
    dispatchDate: { type: String, default: null },
    dealer: { type: String, default: '' }, // shown as "Customer" of the shipment
    referenceNo: { type: String, default: '' }, // invoice / PO number of the shipment
    // Set when the shipment was read from an Odoo delivery
    odooPickingId: { type: Number, default: null },
    odooPartnerId: { type: Number, default: null },

    odooLotId: { type: Number, default: null }, // this serial number in Odoo (stock.lot)
    markedAt: { type: Date, default: null }, // given to the laser machine
    markRequest: { type: String, default: null }, // request of the laser PC, so a repeated request gets the same number
    checkedAt: { type: Date, default: null }, // QR scanned on the finished piece

    // Set when the warranty is started at the sale
    saleDate: { type: String, default: null },
    warrantyEnd: { type: String, default: null }, // last day covered
    customerName: { type: String, default: '' },
    customerPhone: { type: String, default: '' },
    invoiceNo: { type: String, default: '' },
    // Photo or PDF of the bill (StoredFile, private). Required when the start was given a sale date before
    // its own day; compared by the returns staff when the piece comes back
    invoiceFile: { type: mongoose.Schema.Types.ObjectId, ref: 'StoredFile', default: null },
    startedBy: { type: mongoose.Schema.Types.ObjectId, ref: 'Admin', default: null },
    startedByName: { type: String, default: '' },
    startedAt: { type: Date, default: null },

    // Warranty replacement (serial numbers). The new piece keeps the sale date and the end date of the old one
    replacedBy: { type: String, default: null },
    replacementOf: { type: String, default: null },
    history: { type: [eventSchema], default: [] },
  },
  { timestamps: true }
);

warrantyUnitSchema.index({ warrantyEnd: 1 });
warrantyUnitSchema.index({ startedBy: 1, startedAt: -1 });

warrantyUnitSchema.plugin(toJSONPlugin);

export default mongoose.model('WarrantyUnit', warrantyUnitSchema);
