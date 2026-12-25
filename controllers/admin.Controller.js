const mongoose = require('mongoose');
const UserModel = require('../models/User.model');
const ReportModel = require('../models/Report.model');
const BannedEmailModel = require('../models/BannedEmail.model');
const NotificationModel = require('../models/Notification.model');
const RoomModel = require('../models/Room.model');
const AdminActionModel = require('../models/AdminAction.model');
const ChatModel = require('../models/Chat.model');
const PushSubscriptionModel = require('../models/PushSubscription.model');
const { getIO } = require('../socketio');
const { convertInterests } = require('../utils/convertInterests');
const { announce } = require('../utils/matchAlerts');
const { API_BASE_URL } = require('../utils/apiBaseUrl');
const { deleteUploadedFile, deleteUploadedFiles } = require('../utils/deleteUploadedFile');
const { sendPushToUser, sendPushToUsers } = require('../utils/sendPushNotification');

const { isSuspended, suspensionEnd } = require('../utils/userAccess');

const resolvePhotoUrl = (photo) => (photo ? `${API_BASE_URL}/${photo.replace(/\\/g, '/')}` : null);

// req.user (from the JWT) only carries _id/role/tokenVersion, not a display
// name, so the admin's own record is looked up here to label the log entry.
const logAdminAction = async (adminId, action, targetType, targetId, details) => {
  try {
    const admin = await UserModel.findById(adminId).select('firstname lastname email');
    const adminName = admin?.firstname ? `${admin.firstname} ${admin.lastname ?? ''}`.trim() : (admin?.email ?? 'Admin');
    await AdminActionModel.create({
      adminId,
      adminName,
      action,
      targetType,
      targetId,
      details
    });
  } catch (error) {
    console.error('Error logging admin action:', error);
  }
};

// Reports from before they could be closed have no status: they are open.
const CLOSED = ['handled', 'dismissed'];
const OPEN_REPORT = { status: { $nin: CLOSED } };

// Small pages, so the lists stay fast however many there are. A page past the
// end (its last item was just deleted) gives the last one.
const PAGE_SIZE = 20;
const pageOf = (asked, total) => Math.min(Math.max(parseInt(asked, 10) || 1, 1), Math.max(Math.ceil(total / PAGE_SIZE), 1));

const searchRegex = (query) => {
  const text = typeof query === 'string' ? query.trim() : '';
  return text ? new RegExp(text.replace(/[.*+?^${}()|[\]\\]/g, '\\$&'), 'i') : null;
};

const readReason = (reason) => {
  const text = typeof reason === 'string' ? reason.trim() : '';
  return text.length <= 500 ? text : '';
};

// A message from the administration: in the app, live, and as a push.
// 'alert' is shown as a warning, 'info' as a neutral message.
const sendAdminMessage = async (adminId, userId, message, title, type = 'alert') => {
  const notification = await NotificationModel.create({
    sender: adminId,
    receiver: userId,
    message,
    type,
    status: 'accepted',
  });

  getIO().to(userId.toString()).emit('receive_notification', {
    _id: notification._id,
    sender: { _id: adminId, firstname: 'Administration' },
    receiverId: userId,
    message,
    createdAt: notification.createdAt,
    type,
  });

  sendPushToUser(userId, { title, body: message, url: '/app/notifications' }).catch(() => {});
};

// One row per reported user, with how many reports they've accumulated —
// this is the admin dashboard's main list. ?status=closed gives the reports
// already dealt with, otherwise those waiting for a decision.
exports.getReportedUsers = async (req, res) => {
  try {
    const grouped = await ReportModel.aggregate([
      { $match: req.query.status === 'closed' ? { status: { $in: CLOSED } } : OPEN_REPORT },
      { $group: { _id: '$reportedUserId', reportCount: { $sum: 1 }, lastReportAt: { $max: '$createdAt' } } },
      { $sort: { reportCount: -1, lastReportAt: -1 } },
    ]);

    const users = await Promise.all(
      grouped.map(async (entry) => {
        const user = await UserModel.findById(entry._id).select('firstname lastname email photo gender isBanned banReason suspendedUntil');
        if (!user) return null;
        return {
          userId: entry._id,
          firstname: user.firstname,
          lastname: user.lastname,
          email: user.email,
          photo: resolvePhotoUrl(user.photo),
          gender: user.gender,
          isBanned: user.isBanned,
          banReason: user.banReason,
          suspendedUntil: isSuspended(user) ? user.suspendedUntil : null,
          reportCount: entry.reportCount,
          lastReportAt: entry.lastReportAt,
        };
      }),
    );

    res.status(200).json({ success: true, data: users.filter(Boolean) });
  } catch (error) {
    res.status(500).json({ success: false, message: 'Error fetching reported users', error: process.env.NODE_ENV === 'production' ? undefined : error.message });
  }
};

// Everything reported about someone, their houses included, latest first.
const reportsAbout = async (userId) => {
  const reports = await ReportModel.find({ reportedUserId: userId })
    .populate('reporterId', 'firstname lastname email photo')
    .sort({ createdAt: -1 })
    .lean();
  const rooms = await RoomModel.find({ _id: { $in: reports.map((report) => report.roomId).filter(Boolean) } }).distinct('_id');
  const existing = new Set(rooms.map(String));

  return reports.map((report) => ({
    _id: report._id,
    reason: report.reason,
    category: report.category,
    status: report.status || 'open',
    createdAt: report.createdAt,
    room: report.roomId
      ? { _id: report.roomId, label: report.roomLabel, exists: existing.has(String(report.roomId)) }
      : null,
    messages: report.messages ?? [],
    reporter: report.reporterId
      ? {
          _id: report.reporterId._id,
          firstname: report.reporterId.firstname,
          lastname: report.reporterId.lastname,
          email: report.reporterId.email,
          photo: resolvePhotoUrl(report.reporterId.photo),
        }
      : null,
  }));
};

exports.getReportsForUser = async (req, res) => {
  try {
    const { userId } = req.params;
    const data = await reportsAbout(userId);

    res.status(200).json({ success: true, data });
  } catch (error) {
    res.status(500).json({ success: false, message: 'Error fetching reports', error: process.env.NODE_ENV === 'production' ? undefined : error.message });
  }
};

// How many reports are waiting: the number on the admin menu.
exports.countOpenReports = async (req, res) => {
  try {
    const reportedUsers = await ReportModel.distinct('reportedUserId', OPEN_REPORT);
    // Someone who deleted their own account can still have reports.
    const existing = await UserModel.find({ _id: { $in: reportedUsers } }).distinct('_id');
    const count = await ReportModel.countDocuments({ reportedUserId: { $in: existing }, ...OPEN_REPORT });
    res.status(200).json({ success: true, count });
  } catch (error) {
    res.status(500).json({ success: false, message: 'Error counting reports', error: process.env.NODE_ENV === 'production' ? undefined : error.message });
  }
};

// Closes the open reports about someone. `upTo` is the date of the last one
// the admin saw: a report that arrived since then stays open.
exports.closeReports = async (req, res) => {
  try {
    const { userId } = req.params;
    const { status, upTo } = req.body;
    const limit = new Date(upTo);
    if (!CLOSED.includes(status) || !upTo || Number.isNaN(limit.getTime())) {
      return res.status(400).json({ success: false, message: 'Demande invalide' });
    }

    const user = await UserModel.findById(userId).select('firstname lastname');
    if (!user) {
      return res.status(404).json({ success: false, message: 'Utilisateur introuvable' });
    }

    const { modifiedCount } = await ReportModel.updateMany(
      { reportedUserId: userId, createdAt: { $lte: limit }, ...OPEN_REPORT },
      { $set: { status } },
    );
    if (modifiedCount > 0) {
      const label = status === 'handled' ? 'Traité' : 'Sans suite';
      await logAdminAction(req.user._id, 'close-reports', 'user', userId, `${label} : ${user.firstname} ${user.lastname} (${modifiedCount})`);
    }

    res.status(200).json({ success: true, closed: modifiedCount });
  } catch (error) {
    res.status(500).json({ success: false, message: 'Erreur lors de la clôture', error: process.env.NODE_ENV === 'production' ? undefined : error.message });
  }
};

exports.sendAlert = async (req, res) => {
  try {
    const { userId } = req.params;
    const user = await UserModel.findById(userId);
    if (!user) {
      return res.status(404).json({ success: false, message: 'Utilisateur introuvable' });
    }

    const type = req.body.type === 'info' ? 'info' : 'alert';
    const written = typeof req.body.message === 'string' ? req.body.message.trim() : '';
    if (written.length > 1000 || (type === 'info' && !written)) {
      return res.status(400).json({ success: false, message: 'Merci d\'écrire un message (1000 caractères maximum)' });
    }

    const message =
      written ||
      "Vous avez reçu un avertissement de la part de l'administration suite à des signalements. En cas de nouveau signalement, votre compte pourra être banni.";

    await sendAdminMessage(req.user._id, userId, message, type === 'info' ? 'Message de Binomy' : 'Avertissement de Binomy', type);
    await logAdminAction(req.user._id, type === 'info' ? 'message' : 'alert', 'user', userId, message);

    res.status(200).json({ success: true, message: 'Message envoyé' });
  } catch (error) {
    res.status(500).json({ success: false, message: "Erreur lors de l'envoi de l'alerte", error: process.env.NODE_ENV === 'production' ? undefined : error.message });
  }
};

// Blocks someone for 7 or 30 days, then they can come back by themselves.
exports.suspendUser = async (req, res) => {
  try {
    const { userId } = req.params;
    const { days } = req.body;
    const reason = readReason(req.body.reason);
    if (![7, 30].includes(days) || !reason) {
      return res.status(400).json({ success: false, message: 'Choisissez 7 ou 30 jours et précisez une raison (500 caractères maximum)' });
    }

    const user = await UserModel.findById(userId).select('role isBanned');
    if (!user) {
      return res.status(404).json({ success: false, message: 'Utilisateur introuvable' });
    }
    if (user.role === 'admin') {
      return res.status(403).json({ success: false, message: 'Impossible de suspendre un compte administrateur' });
    }
    if (user.isBanned) {
      return res.status(409).json({ success: false, message: 'Cette personne est déjà bannie' });
    }

    const suspendedUntil = new Date(Date.now() + days * 24 * 60 * 60 * 1000);
    await UserModel.updateOne({ _id: userId }, { suspendedUntil, suspendReason: reason });
    // Nothing left to decide about them.
    await ReportModel.updateMany({ reportedUserId: userId, ...OPEN_REPORT }, { $set: { status: 'handled' } });
    await logAdminAction(req.user._id, 'suspend', 'user', userId, `${days} jours, jusqu'au ${suspensionEnd(suspendedUntil)} : ${reason}`);

    res.status(200).json({ success: true, suspendedUntil });
  } catch (error) {
    res.status(500).json({ success: false, message: 'Erreur lors de la suspension', error: process.env.NODE_ENV === 'production' ? undefined : error.message });
  }
};

exports.unsuspendUser = async (req, res) => {
  try {
    const { userId } = req.params;
    const user = await UserModel.findByIdAndUpdate(userId, { $unset: { suspendedUntil: '', suspendReason: '' } });
    if (!user) {
      return res.status(404).json({ success: false, message: 'Utilisateur introuvable' });
    }
    if (isSuspended(user)) await logAdminAction(req.user._id, 'unsuspend', 'user', userId, null);

    res.status(200).json({ success: true });
  } catch (error) {
    res.status(500).json({ success: false, message: 'Erreur lors de la levée de la suspension', error: process.env.NODE_ENV === 'production' ? undefined : error.message });
  }
};

exports.banUser = async (req, res) => {
  try {
    const { userId } = req.params;
    const { reason } = req.body;
    const user = await UserModel.findById(userId);
    if (!user) {
      return res.status(404).json({ success: false, message: 'Utilisateur introuvable' });
    }

    const banReason = reason || 'Multiples signalements reçus';

    await UserModel.findByIdAndUpdate(userId, {
      isBanned: true,
      banReason,
      $inc: { tokenVersion: 1 },
      // Replaces a suspension: unbanning must give the access back.
      $unset: { suspendedUntil: '', suspendReason: '' },
    });

    await BannedEmailModel.findOneAndUpdate(
      { email: user.email },
      { email: user.email, userId, reason: banReason },
      { upsert: true },
    );

    // Nothing left to decide about them.
    await ReportModel.updateMany({ reportedUserId: userId, ...OPEN_REPORT }, { $set: { status: 'handled' } });

    await logAdminAction(req.user._id, 'ban', 'user', userId, banReason);

    res.status(200).json({ success: true, message: 'Utilisateur banni' });
  } catch (error) {
    res.status(500).json({ success: false, message: 'Erreur lors du bannissement', error: process.env.NODE_ENV === 'production' ? undefined : error.message });
  }
};

exports.unbanUser = async (req, res) => {
  try {
    const { userId } = req.params;
    const user = await UserModel.findById(userId);
    if (!user) {
      return res.status(404).json({ success: false, message: 'Utilisateur introuvable' });
    }

    await UserModel.findByIdAndUpdate(userId, { isBanned: false, banReason: null });
    await BannedEmailModel.deleteOne({ email: user.email });

    await logAdminAction(req.user._id, 'unban', 'user', userId, null);

    res.status(200).json({ success: true, message: 'Utilisateur débanni' });
  } catch (error) {
    res.status(500).json({ success: false, message: 'Erreur lors du débannissement', error: process.env.NODE_ENV === 'production' ? undefined : error.message });
  }
};

// Permanently removes the account — unlike banUser, this frees the email to
// register again (no BannedEmail entry left behind) and erases the person
// entirely rather than just locking them out. Cascades everything a dangling
// reference to this id could otherwise break or leave stale:
//  - a room they OWN is deleted outright, photos included — unlike the
//    self-service deleteRoom, this never blocks on existing occupants,
//    since the owner themself is the one being removed;
//  - a room they're an OCCUPANT of (someone else's binôme) just loses them
//    from its occupants list — the room and any other occupant are
//    untouched, per the ask: binômes "still exist in application";
//  - notifications, chat messages, reports and push subscriptions involving
//    them are purged so nothing keeps referencing a user that no longer
//    exists.
exports.deleteUser = async (req, res) => {
  try {
    const { userId } = req.params;
    const user = await UserModel.findById(userId);
    if (!user) {
      return res.status(404).json({ success: false, message: 'Utilisateur introuvable' });
    }
    if (user.role === 'admin') {
      return res.status(403).json({ success: false, message: 'Impossible de supprimer un compte administrateur' });
    }

    const ownedRoom = await RoomModel.findOne({ user_id: userId });
    if (ownedRoom) {
      await RoomModel.findByIdAndDelete(ownedRoom._id);
      deleteUploadedFiles(ownedRoom.photos);
    }

    await RoomModel.updateMany(
      { occupants: userId },
      { $pull: { occupants: userId }, $inc: { currentOccupants: -1 } },
    );
    // $inc above can take a room to -1 if currentOccupants was already out of
    // sync — same floor decrementCurrentUserOccupants applies for the same
    // reason (room.Controller.js).
    await RoomModel.updateMany({ currentOccupants: { $lt: 0 } }, { $set: { currentOccupants: 0 } });

    await Promise.all([
      NotificationModel.deleteMany({ $or: [{ sender: userId }, { receiver: userId }] }),
      ChatModel.deleteMany({ $or: [{ sender: userId }, { receiver: userId }] }),
      ReportModel.deleteMany({ $or: [{ reporterId: userId }, { reportedUserId: userId }] }),
      PushSubscriptionModel.deleteMany({ user: userId }),
    ]);
    // A banned user's email stays blocked (BannedEmail): deleting the account
    // must not let them sign up again.

    deleteUploadedFile(user.photo);
    await UserModel.findByIdAndDelete(userId);

    await logAdminAction(req.user._id, 'delete-user', 'user', userId, `${user.firstname} ${user.lastname} (${user.email})`);

    res.status(200).json({ success: true, message: 'Utilisateur supprimé' });
  } catch (error) {
    res.status(500).json({ success: false, message: 'Error deleting user', error: process.env.NODE_ENV === 'production' ? undefined : error.message });
  }
};

// General user directory — search by name/email, optionally filtered by
// status. This is what admin.Controller was missing entirely before: the
// only way to reach a user was if they'd already been reported.
exports.searchUsers = async (req, res) => {
  try {
    const { query, status, gender } = req.query;
    const filter = { role: { $ne: 'admin' } };

    const regex = searchRegex(query);
    if (regex) {
      filter.$or = [{ firstname: regex }, { lastname: regex }, { email: regex }];
    }

    if (status === 'banned') filter.isBanned = true;
    else if (status === 'verified') filter.isVerified = true;
    else if (status === 'unverified') filter.isVerified = { $ne: true };
    else if (status === 'suspended') filter.suspendedUntil = { $gt: new Date() };
    else if (status === 'hidden') filter.isHidden = true;

    if (gender === 'male' || gender === 'female') filter.gender = gender;

    const total = await UserModel.countDocuments(filter);
    const page = pageOf(req.query.page, total);
    const users = await UserModel.find(filter)
      .select('firstname lastname email photo gender isBanned suspendedUntil isVerified isHidden createdAt')
      .sort({ createdAt: -1, _id: -1 })
      .skip((page - 1) * PAGE_SIZE)
      .limit(PAGE_SIZE)
      .lean();

    const data = users.map((user) => ({
      ...user,
      suspendedUntil: isSuspended(user) ? user.suspendedUntil : null,
      photo: resolvePhotoUrl(user.photo),
    }));

    res.status(200).json({ success: true, data, total, page, pageSize: PAGE_SIZE });
  } catch (error) {
    res.status(500).json({ success: false, message: 'Error searching users', error: process.env.NODE_ENV === 'production' ? undefined : error.message });
  }
};

// Full profile view for one user — personal info, verification/ban status,
// their active + archived rooms, and reports made against them, all in one
// place instead of piecing it together across pages.
exports.getUserDetail = async (req, res) => {
  try {
    const { userId } = req.params;
    // -password alone left resetKey/resetTimeout in the response — see the
    // same fix in user.Controller.js's getUserById for why that's exploitable.
    const user = await UserModel.findById(userId).select('-password -resetKey -resetTimeout -tokenVersion -__v').lean();
    if (!user) {
      return res.status(404).json({ success: false, message: 'Utilisateur introuvable' });
    }
    user.photo = resolvePhotoUrl(user.photo);

    user.suspendedUntil = isSuspended(user) ? user.suspendedUntil : null;

    const [activeRoom, archivedRooms, reports, history] = await Promise.all([
      RoomModel.findOne({ user_id: userId }).select('type region ville price nombreDeColocation currentOccupants').lean(),
      RoomModel.find({ user_id: null, lastOwner: userId }).select('type region ville price nombreDeColocation currentOccupants').lean(),
      reportsAbout(userId),
      // Messages, warnings, suspensions...: kept even when the person has
      // deleted the notification.
      AdminActionModel.find({ targetId: userId }).sort({ createdAt: -1 }).limit(50).lean(),
    ]);

    res.status(200).json({
      success: true,
      data: {
        user,
        activeRoom: activeRoom || null,
        archivedRooms,
        reports,
        history,
      },
    });
  } catch (error) {
    res.status(500).json({ success: false, message: 'Error fetching user detail', error: process.env.NODE_ENV === 'production' ? undefined : error.message });
  }
};

// Manually force a user's verification state — a support tool for cases
// like "my liveness test keeps failing" without them redoing the whole flow,
// or to revoke a verification badge that shouldn't have been granted.
exports.setVerification = async (req, res) => {
  try {
    const { userId } = req.params;
    const { isVerified } = req.body;
    const user = await UserModel.findById(userId);
    if (!user) {
      return res.status(404).json({ success: false, message: 'Utilisateur introuvable' });
    }

    await UserModel.findByIdAndUpdate(userId, { isVerified: !!isVerified });
    if (isVerified) {
      await convertInterests(userId);
      announce(userId);
    }
    await logAdminAction(req.user._id, isVerified ? 'verify' : 'unverify', 'user', userId, null);

    res.status(200).json({ success: true, message: isVerified ? 'Utilisateur vérifié' : 'Vérification retirée' });
  } catch (error) {
    res.status(500).json({ success: false, message: 'Error updating verification', error: process.env.NODE_ENV === 'production' ? undefined : error.message });
  }
};

// Listings moderation — every room, active or archived, with its owner's
// info, so a spammy/fake listing can be removed even though only the owner
// could delete it through the normal app flow.
exports.getListings = async (req, res) => {
  try {
    const { status } = req.query;
    const filter = {};
    if (status === 'active') filter.user_id = { $ne: null };
    else if (status === 'archived') filter.user_id = null;

    // One house, opened from a report.
    if (mongoose.isValidObjectId(req.query.room)) filter._id = req.query.room;

    // By place, type or owner.
    const regex = searchRegex(req.query.query);
    if (regex) {
      const owners = await UserModel.find({ $or: [{ firstname: regex }, { lastname: regex }, { email: regex }] }).distinct('_id');
      filter.$or = [
        { region: regex }, { ville: regex }, { quartier: regex }, { type: regex },
        { user_id: { $in: owners } }, { user_id: null, lastOwner: { $in: owners } },
      ];
    }

    const total = await RoomModel.countDocuments(filter);
    const page = pageOf(req.query.page, total);

    const rooms = await RoomModel.find(filter)
      .select('type region ville quartier price cautionnement description photos chambres lits sdb user_id lastOwner nombreDeColocation currentOccupants')
      .populate('user_id', 'firstname lastname email gender')
      .populate('lastOwner', 'firstname lastname email gender')
      .sort({ _id: -1 })
      .skip((page - 1) * PAGE_SIZE)
      .limit(PAGE_SIZE)
      .lean();

    const data = rooms.map((room) => ({
      _id: room._id,
      type: room.type,
      region: room.region,
      ville: room.ville,
      quartier: room.quartier,
      price: room.price,
      cautionnement: room.cautionnement,
      description: room.description,
      photos: (room.photos ?? []).map((photo) => resolvePhotoUrl(photo.path)).filter(Boolean),
      chambres: room.chambres,
      lits: room.lits,
      sdb: room.sdb,
      nombreDeColocation: room.nombreDeColocation,
      currentOccupants: room.currentOccupants,
      isArchived: !room.user_id,
      owner: room.user_id || room.lastOwner || null,
    }));

    res.status(200).json({ success: true, data, total, page, pageSize: PAGE_SIZE });
  } catch (error) {
    res.status(500).json({ success: false, message: 'Error fetching listings', error: process.env.NODE_ENV === 'production' ? undefined : error.message });
  }
};

exports.removeListing = async (req, res) => {
  try {
    const { roomId } = req.params;
    const reason = readReason(req.body.reason);
    if (!reason) {
      return res.status(400).json({ success: false, message: 'Merci de préciser une raison (500 caractères maximum)' });
    }

    const room = await RoomModel.findById(roomId);
    if (!room) {
      return res.status(404).json({ success: false, message: 'Logement introuvable' });
    }

    await RoomModel.findByIdAndDelete(roomId);
    deleteUploadedFiles(room.photos);
    await ReportModel.updateMany({ roomId, ...OPEN_REPORT }, { $set: { status: 'handled' } });
    await logAdminAction(req.user._id, 'delete-room', 'room', roomId, `${room.type} - ${room.ville} : ${reason}`);

    // The house is already gone: a failure here must not say otherwise.
    const ownerId = room.user_id || room.lastOwner;
    if (ownerId) {
      const message = `Votre annonce (${room.type} à ${room.ville}) a été supprimée par l'administration. Raison : ${reason}`;
      await sendAdminMessage(req.user._id, ownerId, message, 'Annonce supprimée').catch((error) => console.error('Owner not told about the removal:', error));
    }

    res.status(200).json({ success: true, message: 'Logement supprimé' });
  } catch (error) {
    res.status(500).json({ success: false, message: 'Error removing listing', error: process.env.NODE_ENV === 'production' ? undefined : error.message });
  }
};

// At-a-glance health check of the app — nothing like this existed before,
// so checking on the app meant querying the database by hand.
exports.getDashboardStats = async (req, res) => {
  try {
    const weekAgo = new Date(Date.now() - 7 * 24 * 60 * 60 * 1000);

    const [
      totalUsers,
      verifiedUsers,
      bannedUsers,
      activeRooms,
      archivedRooms,
      totalReports,
      reportsThisWeek,
      totalMessages,
      maleTotal,
      maleVerified,
      maleBanned,
      femaleTotal,
      femaleVerified,
      femaleBanned,
    ] = await Promise.all([
      UserModel.countDocuments({ role: { $ne: 'admin' } }),
      UserModel.countDocuments({ role: { $ne: 'admin' }, isVerified: true }),
      UserModel.countDocuments({ role: { $ne: 'admin' }, isBanned: true }),
      RoomModel.countDocuments({ user_id: { $ne: null } }),
      RoomModel.countDocuments({ user_id: null }),
      ReportModel.countDocuments({}),
      ReportModel.countDocuments({ createdAt: { $gte: weekAgo } }),
      ChatModel.countDocuments({}),
      UserModel.countDocuments({ role: { $ne: 'admin' }, gender: 'male' }),
      UserModel.countDocuments({ role: { $ne: 'admin' }, gender: 'male', isVerified: true }),
      UserModel.countDocuments({ role: { $ne: 'admin' }, gender: 'male', isBanned: true }),
      UserModel.countDocuments({ role: { $ne: 'admin' }, gender: 'female' }),
      UserModel.countDocuments({ role: { $ne: 'admin' }, gender: 'female', isVerified: true }),
      UserModel.countDocuments({ role: { $ne: 'admin' }, gender: 'female', isBanned: true }),
    ]);

    res.status(200).json({
      success: true,
      data: {
        totalUsers,
        verifiedUsers,
        unverifiedUsers: totalUsers - verifiedUsers,
        bannedUsers,
        activeRooms,
        archivedRooms,
        totalReports,
        reportsThisWeek,
        totalMessages,
        genderBreakdown: {
          male: { total: maleTotal, verified: maleVerified, unverified: maleTotal - maleVerified, banned: maleBanned },
          female: { total: femaleTotal, verified: femaleVerified, unverified: femaleTotal - femaleVerified, banned: femaleBanned },
        },
      },
    });
  } catch (error) {
    res.status(500).json({ success: false, message: 'Error fetching stats', error: process.env.NODE_ENV === 'production' ? undefined : error.message });
  }
};

// Send an 'alert'-type notification to every user in a segment at once,
// instead of the one-by-one flow the reports dashboard uses.
// New sign-ups, houses and reports for each of the last 12 weeks (Monday to
// Sunday, in Tunis), the current one included. What was deleted since then is
// not counted.
const WEEKS = 12;
const WEEK_MS = 7 * 24 * 60 * 60 * 1000;
const TUNIS_OFFSET = 60 * 60 * 1000; // UTC+1 all year

exports.getWeeklyStats = async (req, res) => {
  try {
    const monday = new Date(Date.now() + TUNIS_OFFSET);
    monday.setUTCHours(0, 0, 0, 0);
    monday.setUTCDate(monday.getUTCDate() - ((monday.getUTCDay() + 6) % 7));
    const start = new Date(monday.getTime() - TUNIS_OFFSET - (WEEKS - 1) * WEEK_MS);

    const perWeek = async (Model, date, match = {}) => {
      const rows = await Model.aggregate([
        { $match: match },
        { $project: { date } },
        { $match: { date: { $gte: start } } },
        { $group: { _id: { $floor: { $divide: [{ $subtract: ['$date', start] }, WEEK_MS] } }, count: { $sum: 1 } } },
      ]);
      const counts = new Array(WEEKS).fill(0);
      for (const { _id, count } of rows) if (_id < WEEKS) counts[_id] = count;
      return counts;
    };

    const [users, rooms, reports] = await Promise.all([
      perWeek(UserModel, '$createdAt', { role: { $ne: 'admin' } }),
      perWeek(RoomModel, { $toDate: '$_id' }), // houses have no date of their own
      perWeek(ReportModel, '$createdAt'),
    ]);
    const weeks = Array.from({ length: WEEKS }, (_, i) => new Date(start.getTime() + i * WEEK_MS));

    res.status(200).json({ success: true, data: { weeks, users, rooms, reports } });
  } catch (error) {
    res.status(500).json({ success: false, message: 'Error fetching weekly stats', error: process.env.NODE_ENV === 'production' ? undefined : error.message });
  }
};

exports.broadcast = async (req, res) => {
  try {
    const { message, segment, gender } = req.body;
    if (!message || !message.trim()) {
      return res.status(400).json({ success: false, message: 'Le message est requis' });
    }

    const filter = { role: { $ne: 'admin' }, isBanned: { $ne: true } };
    if (segment === 'verified') filter.isVerified = true;
    else if (segment === 'unverified') filter.isVerified = { $ne: true };

    // Independent of the verified/unverified segment above — the two can be
    // combined (e.g. "verified" + "female") rather than gender being just
    // another segment option.
    if (gender === 'male' || gender === 'female') filter.gender = gender;

    const targets = await UserModel.find(filter).select('_id').lean();
    if (targets.length === 0) {
      return res.status(200).json({ success: true, message: 'Aucun destinataire pour ce segment', recipientCount: 0 });
    }

    const notifications = targets.map((target) => ({
      sender: req.user._id,
      receiver: target._id,
      message: message.trim(),
      type: 'alert',
      status: 'accepted',
    }));
    const created = await NotificationModel.insertMany(notifications);

    const io = getIO();
    created.forEach((notification) => {
      io.to(notification.receiver.toString()).emit('receive_notification', {
        _id: notification._id,
        sender: { _id: req.user._id, firstname: 'Administration' },
        receiverId: notification.receiver,
        message: notification.message,
        createdAt: notification.createdAt,
        type: 'alert',
      });
    });

    sendPushToUsers(targets.map((target) => target._id), {
      title: 'Binomy',
      body: message.trim(),
      url: '/app/notifications'
    }).catch(() => {});

    const segmentLabel = [segment || 'all', gender].filter(Boolean).join(' + ');
    await logAdminAction(req.user._id, 'broadcast', 'broadcast', null, `${segmentLabel}: ${message.trim()} (${targets.length} destinataires)`);

    res.status(200).json({ success: true, message: 'Diffusion envoyée', recipientCount: targets.length });
  } catch (error) {
    res.status(500).json({ success: false, message: 'Error broadcasting', error: process.env.NODE_ENV === 'production' ? undefined : error.message });
  }
};

exports.getAuditLog = async (req, res) => {
  try {
    const actions = await AdminActionModel.find({}).sort({ createdAt: -1 }).limit(200).lean();
    res.status(200).json({ success: true, data: actions });
  } catch (error) {
    res.status(500).json({ success: false, message: 'Error fetching audit log', error: process.env.NODE_ENV === 'production' ? undefined : error.message });
  }
};
