import mongoose from 'mongoose';
import { toJSONPlugin } from './plugins.js';

// One set of warranty IDs created together (same product, batch and shipment). The IDs themselves
// are WarrantyUnit documents. Product details are copied and the warranty period is set at creation, so a
// later change to the product does not change the warranty of pieces already labelled.
const warrantyRunSchema = new mongoose.Schema(
  {
    product: { type: mongoose.Schema.Types.ObjectId, ref: 'Product', default: null }, // null = chosen from Odoo (odooProductId)
    productName: { type: String, required: true },
    sku: { type: String, default: '' },
    batchNo: { type: String, trim: true, maxlength: [60, 'Batch number is too long'], default: '' },
    quantity: { type: Number, required: true },
    // Whose warranty page the QR opens (null = Pixoxiq). Fixed at creation: it gets engraved
    brand: { type: mongoose.Schema.Types.ObjectId, ref: 'Brand', default: null, index: true },
    warranty: {
      period: { type: Number, required: true }, // 0 = sold without warranty
      unit: { type: String, enum: ['days', 'months', 'years'], required: true },
      terms: { type: String, default: '' }, // shown on the warranty page
    },
    // Calendar date in India, "YYYY-MM-DD"
    dispatchDate: { type: String, default: null },
    // Shown as "Customer": who the shipment was sold to (a dealer, a shop or a company)
    dealer: { type: String, trim: true, maxlength: [150, 'Customer name is too long'], default: '' },
    referenceNo: { type: String, trim: true, maxlength: [60, 'Invoice / PO number is too long'], default: '' },
    // The same serial numbers in Odoo (stock.lot). "none": the product is not linked to an Odoo product.
    // "pending" is tried again until Odoo has all of them; `error` tells why it is still waiting.
    odooProductId: { type: Number, default: null },
    odoo: {
      status: { type: String, enum: ['none', 'pending', 'done'], default: 'none' },
      error: { type: String, default: '' },
      triedAt: { type: Date, default: null },
      leaseUntil: { type: Date, default: null },
    },
    laser: {
      // The laser PC that gets the serial numbers of this set now (one set per PC at a time)
      station: { type: mongoose.Schema.Types.ObjectId, ref: 'WarrantyStation', default: null },
      sentAt: { type: Date, default: null },
      sentByName: { type: String, default: '' },
      // Last Excel download: pieces marked from a file are only known here once they are scanned
      fileAt: { type: Date, default: null },
      fileByName: { type: String, default: '' },
    },
    createdBy: { type: mongoose.Schema.Types.ObjectId, ref: 'Admin' },
    createdByName: { type: String, default: '' },
  },
  { timestamps: true }
);

warrantyRunSchema.index({ createdAt: -1 });
warrantyRunSchema.index({ 'laser.station': 1 }, { unique: true, partialFilterExpression: { 'laser.station': { $type: 'objectId' } } });

warrantyRunSchema.plugin(toJSONPlugin);

export default mongoose.model('WarrantyRun', warrantyRunSchema);
