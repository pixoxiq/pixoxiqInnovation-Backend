import Brand from '../../models/Brand.js';
import StoredFile from '../../models/StoredFile.js';
import WarrantyRun from '../../models/WarrantyRun.js';
import WarrantyUnit from '../../models/WarrantyUnit.js';
import { sniffImageType } from '../../middleware/upload.js';
import ApiError from '../../utils/ApiError.js';
import asyncHandler from '../../utils/asyncHandler.js';
import { text } from './warrantyUnitController.js';

// Brands whose products are made here, each with the warranty page on its own website (managers only).

// The address is engraved as a QR: a long one needs more, smaller dots than a laser can mark well
const MAX_URL = 60;

const warrantyUrlFrom = (value) => {
  const typed = text(value, 300, 'Warranty page address');
  const url = URL.parse(/^[a-z]+:\/\//i.test(typed) ? typed : `https://${typed}`);
  if (!url || url.protocol !== 'https:' || url.username || url.search || url.hash || !url.hostname.includes('.')) {
    throw ApiError.badRequest('Enter the address of the warranty page, for example https://ostik.com/warranty');
  }
  const address = `${url.origin}${url.pathname}`.replace(/\/+$/, '');
  if (address.length > MAX_URL) throw ApiError.badRequest(`The warranty page address can have ${MAX_URL} characters at most, or the QR code becomes too fine to engrave`);
  return address;
};

const fieldsFrom = (body = {}) => ({
  name: text(body.name, 80, 'Brand name'),
  warrantyUrl: warrantyUrlFrom(body.warrantyUrl),
  supportPhone: text(body.supportPhone, 30, 'Support phone'),
  supportEmail: text(body.supportEmail, 120, 'Support email'),
  odooPartnerId: Number(body.odooPartnerId) || null,
  odooPartnerName: Number(body.odooPartnerId) ? text(body.odooPartnerName, 200, 'Odoo customer') : '',
  isActive: body.isActive !== 'false' && body.isActive !== false,
});

const storeLogo = async (file) => {
  if (!file) return null;
  const contentType = sniffImageType(file.buffer);
  if (!contentType) throw ApiError.badRequest('The logo must be a JPG, PNG or WEBP image');
  return (await StoredFile.create({ data: file.buffer, contentType, size: file.size, purpose: 'warranty/brand-logo' })).id;
};
const removeLogo = (id) => id && StoredFile.deleteOne({ _id: id }).catch(() => {});

// GET /api/warranty-units/brands: with the number of pieces already engraved with the brand's address
export const listBrands = asyncHandler(async (req, res) => {
  const [brands, marked] = await Promise.all([
    Brand.find().sort('name'),
    WarrantyUnit.aggregate([{ $match: { brand: { $ne: null }, markedAt: { $ne: null } } }, { $group: { _id: '$brand', n: { $sum: 1 } } }]),
  ]);
  const byBrand = new Map(marked.map((m) => [String(m._id), m.n]));
  res.json({ success: true, data: brands.map((b) => ({ ...b.toJSON(), marked: byBrand.get(b.id) || 0 })) });
});

const save = async (brand, req) => {
  brand.set(fieldsFrom(req.body));
  await brand.validate();
  const previous = brand.logo;
  const logo = await storeLogo(req.file);
  if (logo) brand.logo = logo;
  else if (req.body.removeLogo === 'true') brand.logo = '';
  try {
    await brand.save();
  } catch (err) {
    removeLogo(logo);
    throw err;
  }
  if (previous !== brand.logo) removeLogo(previous);
  return brand;
};

// POST /api/warranty-units/brands (multipart, optional file "logo")
export const createBrand = asyncHandler(async (req, res) => {
  res.status(201).json({ success: true, message: 'Brand added', data: await save(new Brand(), req) });
});

const findBrand = async (id) => {
  const brand = await Brand.findById(id);
  if (!brand) throw ApiError.notFound('Brand not found');
  return brand;
};

// PUT /api/warranty-units/brands/:id (multipart)
export const updateBrand = asyncHandler(async (req, res) => {
  res.json({ success: true, message: 'Brand saved', data: await save(await findBrand(req.params.id), req) });
});

// DELETE /api/warranty-units/brands/:id
export const deleteBrand = asyncHandler(async (req, res) => {
  const brand = await findBrand(req.params.id);
  if (await WarrantyRun.exists({ brand: brand._id })) {
    throw new ApiError(409, `${brand.name} already has serial numbers, so it cannot be deleted. Make it inactive instead.`);
  }
  await brand.deleteOne();
  removeLogo(brand.logo);
  res.json({ success: true, message: 'Brand deleted', data: { id: brand.id } });
});
