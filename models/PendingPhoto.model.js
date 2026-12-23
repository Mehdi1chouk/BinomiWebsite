const mongoose = require('mongoose');

// A verified user's new photo, waiting for the camera test that must prove it
// shows them. Kept here rather than in UsersImages, which is public. At most
// one per user: choosing another photo replaces it.
const PENDING_MINUTES = 15;

const Schema = mongoose.Schema({
    user: { type: mongoose.Schema.Types.ObjectId, ref: 'User', required: true, unique: true },
    image: { type: Buffer, required: true },
    // Changes with each photo, so a test started for one can't validate another.
    version: { type: String, required: true },
    expiresAt: { type: Date, required: true }
});

// MongoDB removes expired photos by itself, but only about once a minute: the
// code still checks expiresAt.
Schema.index({ expiresAt: 1 }, { expireAfterSeconds: 0 });

module.exports = mongoose.model('PendingPhoto', Schema);
module.exports.PENDING_MINUTES = PENDING_MINUTES;
