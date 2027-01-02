import mongoose from 'mongoose';
import { toJSONPlugin } from './plugins.js';

// A PC next to a laser machine. The small program on it (laser-station/) fetches the next serial
// number for the laser software. Its secret code is inside the downloaded program and is kept here
// only as a SHA-256 hash; downloading the program again makes a new code and stops the old copy.
const warrantyStationSchema = new mongoose.Schema(
  {
    name: { type: String, required: [true, 'Give the laser PC a name'], trim: true, maxlength: [60, 'Name is too long'], unique: true },
    tokenHash: { type: String, default: null, select: false },
    downloadedAt: { type: Date, default: null },
    lastSeenAt: { type: Date, default: null },
  },
  { timestamps: true }
);

warrantyStationSchema.index({ tokenHash: 1 });

warrantyStationSchema.plugin(toJSONPlugin);

export default mongoose.model('WarrantyStation', warrantyStationSchema);
