import mongoose from 'mongoose';
import env from '../config/env.js';
import { toJSONPlugin } from './plugins.js';

// A customer's brand whose products are made here (for example Ostik). Its warranty page is on the
// brand's own website, and every piece of the brand is marked with <warrantyUrl>?id=<serial number>.
// Pieces without a brand are Pixoxiq's own and open pixoxiq.com/warranty/<serial number>.
const brandSchema = new mongoose.Schema(
  {
    name: { type: String, required: [true, 'Enter the brand name'], trim: true, maxlength: [80, 'Brand name is too long'], unique: true },
    // https address without "?" and without "/" at the end, e.g. "https://ostik.com/warranty".
    // It is engraved on the products, so the brand must keep it working for as long as they are used.
    warrantyUrl: { type: String, required: [true, 'Enter the warranty page address'] },
    // Shown on the brand's warranty page
    logo: { type: String, default: '' }, // id of a StoredFile
    supportPhone: { type: String, trim: true, maxlength: [30, 'Support phone is too long'], default: '' },
    supportEmail: { type: String, trim: true, lowercase: true, maxlength: 120, match: [/^(\S+@\S+\.\S+)?$/, 'Enter a valid support email'], default: '' },
    // The brand's company in Odoo: receives a replacement when the dealer of the old piece is not known
    odooPartnerId: { type: Number, default: null },
    odooPartnerName: { type: String, trim: true, maxlength: 200, default: '' },
    // Inactive: no new serial numbers; pieces already sold keep their warranty page
    isActive: { type: Boolean, default: true },
  },
  { timestamps: true }
);

brandSchema.virtual('logoUrl').get(function logoUrl() {
  return this.logo ? `${env.apiPublicUrl}/api/public/files/${this.logo}` : null;
});

brandSchema.plugin(toJSONPlugin);

export default mongoose.model('Brand', brandSchema);
