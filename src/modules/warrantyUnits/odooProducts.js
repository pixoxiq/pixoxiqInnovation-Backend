import { hrCall as odoo, pick, requireModel } from '../hr/hrOdoo.js';

/**
 * Stocked products in Odoo (product.product), by name or code, or one by its id.
 * serialTracked: Odoo only accepts serial numbers for products tracked "By Unique Serial Number".
 */
export const findOdooProducts = async ({ search, id, limit = 50 }) => {
  const fields = await requireModel('product.product', 'Product list');
  const term = String(search || '').trim().slice(0, 80);
  const rows = await odoo('product.product', 'search_read', {
    domain: [
      ...(fields.has('is_storable') ? [['is_storable', '=', true]] : []),
      ...(id ? [['id', '=', id]] : []),
      ...(term ? ['|', ['name', 'ilike', term], ['default_code', 'ilike', term]] : []),
    ],
    fields: pick(fields, ['display_name', 'default_code', 'tracking']),
    limit,
  });
  return rows.map((p) => ({ id: p.id, name: p.display_name, sku: p.default_code || '', serialTracked: p.tracking === 'serial' }));
};
