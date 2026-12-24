const mongoose = require('mongoose');

const ReportSchema = mongoose.Schema({
    reporterId: {
        type: mongoose.Schema.Types.ObjectId,
        ref: 'User',
        required: true
    },
    reportedUserId: {
        type: mongoose.Schema.Types.ObjectId,
        ref: 'User',
        required: true
    },
    reason: {
        type: String,
        default: 'Inappropriate behavior'
    },
    category: {
        type: String,
        enum: ['harassment', 'fake-profile', 'inappropriate-photo', 'scam', 'spam', 'other'],
        default: 'other'
    },
    // 'open' until an admin closes it: 'handled' (something was done) or
    // 'dismissed' (nothing to do). Older reports have no status: they are open.
    status: {
        type: String,
        enum: ['open', 'handled', 'dismissed'],
        default: 'open'
    },
    // Only for a report about a house; reportedUserId is then its owner. The
    // label stays readable once the house is deleted.
    roomId: { type: mongoose.Schema.Types.ObjectId, ref: 'Room' },
    roomLabel: { type: String },
    // The chat messages that the reporter chose to show. Copies: the admin
    // never reads the conversation itself.
    messages: [{
        _id: false,
        fromReporter: { type: Boolean, required: true },
        text: { type: String, required: true },
        sentAt: { type: Date, required: true }
    }]
}, {
    timestamps: true
});

// One report per person, and one per house of that person.
ReportSchema.index({ reporterId: 1, reportedUserId: 1, roomId: 1 }, { unique: true });

module.exports = mongoose.model('Report', ReportSchema);