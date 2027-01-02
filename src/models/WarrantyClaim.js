import mongoose from 'mongoose';
import { toJSONPlugin } from './plugins.js';

// One stock movement of a serial number in Odoo. Steps are sent in order and stay "pending", with
// the reason in `error`, until Odoo has done them (see modules/warrantyUnits/warrantyOdoo.js).
const stepSchema = new mongoose.Schema({
  code: { type: String, required: true }, // serial number that moves
  to: { type: String, enum: ['returns', 'rework', 'stock', 'scrap', 'customer'], required: true },
  status: { type: String, enum: ['pending', 'done'], default: 'pending' },
  error: { type: String, default: '' },
  attempts: { type: Number, default: 0 },
  nextRetryAt: { type: Date, default: null },
  odooModel: { type: String, default: '' }, // stock.picking or stock.scrap
  odooId: { type: Number, default: null },
  odooName: { type: String, default: '' }, // "WH/IN/00012"
  doneAt: { type: Date, default: null },
});

const eventSchema = new mongoose.Schema(
  {
    action: { type: String, enum: ['received', 'replace', 'repair', 'reject', 'rework', 'scrapped', 'stock', 'given_back'], required: true },
    at: { type: Date, default: Date.now },
    byName: { type: String, default: '' },
    note: { type: String, default: '' },
  },
  { _id: false }
);

// A product that came back under warranty. Two separate decisions:
//   decision: what the customer gets (a replacement, the same piece repaired, or nothing)
//   place:    where the returned piece is now (returns, rework, good stock, scrap, back with the customer)
const warrantyClaimSchema = new mongoose.Schema(
  {
    reference: { type: String, required: true, unique: true }, // "WCL-270720-7K4M9Q"
    unit: { type: mongoose.Schema.Types.ObjectId, ref: 'WarrantyUnit', required: true },
    // Copied from the unit, so the list can be searched without a join
    code: { type: String, required: true },
    productName: { type: String, required: true },
    dealer: { type: String, default: '' },

    receivedDate: { type: String, required: true }, // "YYYY-MM-DD" in India
    // In warranty on the day it was received, whatever day it is decided
    warrantyEnd: { type: String, required: true },
    covered: { type: Boolean, required: true },
    problem: { type: String, required: true },
    customerName: { type: String, default: '' },
    customerPhone: { type: String, default: '' },
    photos: { type: [mongoose.Schema.Types.ObjectId], default: [] }, // StoredFile ids, for managers only

    decision: { type: String, enum: ['replace', 'repair', 'reject', null], default: null },
    replacementCode: { type: String, default: null },
    place: { type: String, enum: ['returns', 'rework', 'stock', 'scrapped', 'given_back'], default: 'returns' },
    open: { type: Boolean, default: true }, // until the returned piece has its final place

    steps: { type: [stepSchema], default: [] },
    leaseUntil: { type: Date, default: null }, // one worker at a time sends the steps
    history: { type: [eventSchema], default: [] },
  },
  { timestamps: true }
);

// One open claim per piece
warrantyClaimSchema.index({ unit: 1 }, { unique: true, partialFilterExpression: { open: true } });
warrantyClaimSchema.index({ open: 1, createdAt: -1 });
warrantyClaimSchema.index({ 'steps.status': 1 });

warrantyClaimSchema.plugin(toJSONPlugin);

export default mongoose.model('WarrantyClaim', warrantyClaimSchema);
