const mongoose = require('mongoose');

const { ObjectId } = mongoose.Schema.Types;

// What the site achieved, kept for good: nothing here is deleted when a binôme
// leaves, a house goes back online or an account is deleted. No name is kept,
// only ids: someone who deleted their account can't be found again.
// Written by utils/history.js, read by controllers/success.Controller.js.
const Schema = new mongoose.Schema({
    // 'contact': a contact request was accepted.
    // 'colocation': someone became the binôme of a house's owner.
    // 'complete': every place of a house was taken.
    // 'archive': what the owner answered when archiving a house that wasn't full.
    // 'filled': the past was added (once, see fillFromPast).
    type: { type: String, enum: ['contact', 'colocation', 'complete', 'archive', 'filled'], required: true },
    // The same thing is never counted twice.
    key: { type: String, required: true, unique: true },
    people: [ObjectId],
    owner: ObjectId,
    room: ObjectId,
    // The house as it was, for when it no longer exists.
    house: { type: { _id: false, kind: String, region: String, ville: String, places: Number }, default: undefined },
    date: { type: Date, required: true },
    // From before the history, when the real date is not known.
    dateUnknown: { type: Boolean },
    // 'colocation' only.
    endedAt: Date,
    // 'archive' only.
    found: { type: String, enum: ['binomy', 'elsewhere', 'no'] }
});

Schema.index({ type: 1, date: 1 });
Schema.index({ people: 1, type: 1 });
Schema.index({ room: 1, type: 1 });

module.exports = mongoose.model('History', Schema);
