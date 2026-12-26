const UserModel = require('../models/User.model');
const RoomModel = require('../models/Room.model');
const mongoose = require('mongoose');

const Schema = new mongoose.Schema({
    sender: { type: mongoose.Schema.Types.ObjectId, ref: UserModel, required: true }, // Sender ID
    receiver: { type: mongoose.Schema.Types.ObjectId, ref: UserModel, required: true }, // Receiver ID
    // 2000 is generous for any real notification text (contact/binome
    // messages, alerts) while bounding storage/push-payload size — nothing
    // enforced a limit before.
    message: { type: String, required: true, maxlength: 2000 }, // Notification content
    createdAt: { type: Date, default: Date.now }, // Timestamp
    isRead: { type: Boolean, default: false }, // Notification status (read/unread)
    status: { type: String, enum: ['pending', 'accepted', 'refused'], default: 'pending' },
    type: { type: String, enum: ['contact', 'binome', 'alert', 'binome-accepted', 'binome-removed', 'binome-left', 'contact-accepted', 'rejected', 'house-archived', 'interest', 'interest-verified', 'info', 'match-house', 'match-people'], default: 'contact' },
    // 'interest' only: the sender was told that their name will be shown once
    // the receiver is verified (see utils/convertInterests.js).
    nameWillBeShown: { type: Boolean },
    // 'match-people' only: everyone this one alert is about (see utils/matchAlerts.js).
    people: { type: [mongoose.Schema.Types.ObjectId], default: undefined },
    roomId: { type: mongoose.Schema.Types.ObjectId, ref: RoomModel }
});

module.exports = mongoose.model('Notification', Schema);