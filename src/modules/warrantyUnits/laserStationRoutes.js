import { Router } from 'express';
import { laserLimiter } from '../../middleware/rateLimit.js';
import { getJob, requireStation, takeNext } from './laserController.js';

// Program on the laser PC (laser-station/), mounted at /api/laser. No admin login: the PC sends its own
// secret code. It can only read its current set and take the next serial number of it.
const router = Router();

router.use(laserLimiter, requireStation);
router.get('/job', getJob);
router.post('/next', takeNext);

export default router;
