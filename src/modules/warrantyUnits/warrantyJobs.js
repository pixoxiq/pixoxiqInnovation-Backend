import env from '../../config/env.js';
import { isOdooEnabled } from '../../services/odoo.js';
import { pullDispatches, pushPendingSerials, sendPendingClaims } from './warrantyOdoo.js';

// Background work of the Warranty Portal with Odoo, every few minutes and on "Get from Odoo now".
// A warranty never starts by itself here: only a start with the real sale date does that.

const work = async () => {
  const errors = [];
  // One failing part must not hold back the others
  const part = (name, run) =>
    run().catch((err) => {
      console.error(`[warranty] ${name} failed:`, err.message);
      errors.push(`${name}: ${err.message}`);
      return 0;
    });
  if (!isOdooEnabled()) return { dispatched: 0, errors };
  await part('Serial numbers', pushPendingSerials);
  const dispatched = await part('Deliveries', pullDispatches);
  await part('Claims', sendPendingClaims);
  return { dispatched, errors };
};

let running = null;
/** One run at a time: a second caller gets the result of the run in progress */
export const runWarrantyJobs = () => {
  running ||= work().finally(() => {
    running = null;
  });
  return running;
};

export const startWarrantyJobs = () => {
  const run = () => runWarrantyJobs().catch((err) => console.error('[warranty] background work failed:', err.message));
  setTimeout(run, 20 * 1000).unref();
  setInterval(run, env.odoo.syncMinutes * 60 * 1000).unref();
};
