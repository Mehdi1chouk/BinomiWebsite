const ReportModel = require("../models/Report.model");
//const BannedEmailModel = require("../models/BannedEmail.model");
const BannedEmailModel=require("../models/BannedEmail.model")
const UserModel = require("../models/User.model");
const jwt = require('jsonwebtoken');

exports.reportUser = async (req, res) => {
    try {
        const { reportedUserId, reason, category } = req.body;
        const validCategories = ['harassment', 'fake-profile', 'inappropriate-photo', 'scam', 'spam', 'other'];
        const reportCategory = validCategories.includes(category) ? category : 'other';
        
        // Get reporter ID from token
        const token = req.headers.authorization?.split(' ')[1];
        if (!token) {
            return res.status(401).send({ message: 'Token manquant' });
        }
        
        const decoded = jwt.verify(token, process.env.SECRET);
        const reporterId = decoded._id;
        
        // Check if reporter already reported this user
        const existingReport = await ReportModel.findOne({
            reporterId,
            reportedUserId
        });
        
        if (existingReport && !['handled', 'dismissed'].includes(existingReport.status)) {
            return res.status(400).send({ message: 'Vous avez déjà signalé cet utilisateur' });
        }
        
        // Check if reported user exists
        const reportedUser = await UserModel.findById(reportedUserId);
        if (!reportedUser) {
            return res.status(404).send({ message: 'Utilisateur non trouvé' });
        }
        
        if (!reason || !reason.trim()) {
            return res.status(400).send({ message: 'Veuillez préciser la raison du signalement' });
        }

        if (existingReport) {
            // Their earlier report was closed, and there is something new: it
            // comes back as a new one (one report per pair of users).
            await ReportModel.updateOne(
                { _id: existingReport._id },
                { $set: { reason: reason.trim(), category: reportCategory, status: 'open', createdAt: new Date() } },
                { overwriteImmutable: true }
            );
        } else {
            await ReportModel.create({
                reporterId,
                reportedUserId,
                reason: reason.trim(),
                category: reportCategory
            });
        }

        // Count total reports for this user
        const reportCount = await ReportModel.countDocuments({ reportedUserId });

        // Banning is now an admin decision made from the moderation dashboard
        // (based on reviewing the actual reasons), not an automatic threshold.
        res.send({
            message: 'Utilisateur signalé avec succès',
            reportCount
        });
        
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