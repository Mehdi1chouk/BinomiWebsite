const mongoose = require('mongoose');

// A one-time permission to send one liveness test, with the head moves the
// server picked for it. One per user: starting a new test replaces the old
// ticket, and checking a test deletes it (see verification.Controller.js).
const Schema = mongoose.Schema({
    user: { type: mongoose.Schema.Types.ObjectId, ref: 'User', required: true, unique: true },
    ticket: { type: String, required: true },
    moves: { type: [String], required: true },
    // Version of the pending photo being tested, or null for the current photo.
    newPhoto: { type: String, default: null },
    expiresAt: { type: Date, required: true }
});

// MongoDB removes expired tickets by itself, but only about once a minute:
// the controller still checks expiresAt.
Schema.index({ expiresAt: 1 }, { expireAfterSeconds: 0 });

module.exports = mongoose.model('LivenessTicket', Schema);
