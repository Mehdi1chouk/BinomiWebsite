const ReportModel = require("../models/Report.model");
//const BannedEmailModel = require("../models/BannedEmail.model");
const BannedEmailModel=require("../models/BannedEmail.model")
const UserModel = require("../models/User.model");
const RoomModel = require('../models/Room.model');
const ChatModel = require('../models/Chat.model');
const mongoose = require('mongoose');
const { decodeRoomId } = require('./room.Controller');

const MAX_REASON = 1000;
const MAX_MESSAGES = 20;

// The chosen messages, copied from the conversation between these two people.
// Null if one of them isn't in it: nobody can invent what someone wrote, nor
// show a message from another conversation.
const copyMessages = async (messageIds, reporterId, reportedUserId) => {
    if (messageIds === undefined) return [];
    if (!Array.isArray(messageIds) || messageIds.length > MAX_MESSAGES) return null;
    const ids = [...new Set(messageIds)];
    if (!ids.every((id) => typeof id === 'string' && mongoose.isValidObjectId(id))) return null;

    const messages = await ChatModel.find({
        _id: { $in: ids },
        $or: [
            { sender: reporterId, receiver: reportedUserId },
            { sender: reportedUserId, receiver: reporterId }
        ]
    }).sort({ createdAt: 1 }).lean();
    if (messages.length !== ids.length) return null;

    return messages.map((message) => ({
        fromReporter: String(message.sender) === String(reporterId),
        text: message.message,
        sentAt: message.createdAt
    }));
};

// The reported house, or null.
const findRoom = async (encodedId) => {
    try {
        return await RoomModel.findById(decodeRoomId(encodedId)).select('type ville user_id lastOwner').lean();
    } catch {
        return null; // not a house address
    }
};

// Reports a person (reportedUserId) or a house (roomId, as in its address).
exports.reportUser = async (req, res) => {
    try {
        const { reason, category, roomId, messageIds } = req.body;
        const validCategories = ['harassment', 'fake-profile', 'inappropriate-photo', 'scam', 'spam', 'other'];
        const reportCategory = validCategories.includes(category) ? category : 'other';
        const reporterId = req.user._id;

        const room = roomId ? await findRoom(roomId) : null;
        if (roomId && !room) {
            return res.status(404).send({ message: 'Logement introuvable' });
        }

        const reportedUserId = room ? (room.user_id || room.lastOwner) : req.body.reportedUserId;
        const reportedUser = mongoose.isValidObjectId(reportedUserId) && await UserModel.exists({ _id: reportedUserId });
        if (!reportedUser) {
            return res.status(404).send({ message: 'Utilisateur non trouvé' });
        }
        if (String(reportedUserId) === String(reporterId)) {
            return res.status(400).send({ message: 'Vous ne pouvez pas vous signaler vous-même' });
        }

        if (typeof reason !== 'string' || !reason.trim()) {
            return res.status(400).send({ message: 'Veuillez préciser la raison du signalement' });
        }
        if (reason.trim().length > MAX_REASON) {
            return res.status(400).send({ message: `La raison est trop longue (${MAX_REASON} caractères maximum)` });
        }

        const existingReport = await ReportModel.findOne({ reporterId, reportedUserId, roomId: room?._id ?? null });
        if (existingReport && !['handled', 'dismissed'].includes(existingReport.status)) {
            return res.status(400).send({ message: room ? 'Vous avez déjà signalé ce logement' : 'Vous avez déjà signalé cet utilisateur' });
        }

        const messages = await copyMessages(messageIds, reporterId, reportedUserId);
        if (!messages) {
            return res.status(400).send({ message: `Messages invalides (${MAX_MESSAGES} maximum)` });
        }

        const content = {
            reason: reason.trim(),
            category: reportCategory,
            messages,
            ...(room && { roomId: room._id, roomLabel: `${room.type} à ${room.ville}` })
        };
        if (existingReport) {
            // Their earlier report was closed, and there is something new: it
            // comes back as a new one.
            await ReportModel.updateOne(
                { _id: existingReport._id },
                { $set: { ...content, status: 'open', createdAt: new Date() } },
                { overwriteImmutable: true }
            );
        } else {
            await ReportModel.create({ reporterId, reportedUserId, ...content });
        }

        // Banning is an admin decision made from the moderation dashboard
        // (based on reviewing the actual reasons), not an automatic threshold.
        res.send({ message: 'Signalement envoyé' });
    } catch (err) {
        console.error('Report error:', err);
        res.status(500).send({ message: 'Erreur interne du serveur' });
    }
};

exports.checkBannedEmail = async (email) => {
    try {
        const bannedEmail = await BannedEmailModel.findOne({ email });
        return bannedEmail !== null;
    } catch (err) {
        console.error('Error checking banned email:', err);
        return false;
    }
};