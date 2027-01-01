const UserController = require('./controllers/user.Controller');
const RoomController = require('./controllers/room.Controller')
const authController = require('./controllers/auth.Controller')
const notifController = require('./controllers/notification.Controller')
const chatController = require('./controllers/chat.Controller')
const multer = require('multer');
const fs = require('fs');
const path = require('path');
const { v4: uuidv4 } = require('uuid');

// connect-multiparty is unmaintained with an open, unpatched "arbitrary file
// upload" advisory (GHSA-w2xw-44r3-4v9g) — multer is the actively maintained
// equivalent. Generates its own random filename (multer's default drops the
// extension entirely, which would break anything downstream that assumes
// one, like compressImage's `.jpg` swap).
// Only photo extensions are kept: these folders are public, and a file saved
// as .html would be opened as a web page.
const PHOTO_EXTENSION = /^\.(jpe?g|jfif|png|webp|avif)$/i;
const randomFilename = (file) => {
    const extension = path.extname(file.originalname);
    return `${uuidv4()}${PHOTO_EXTENSION.test(extension) ? extension : '.img'}`;
};

const usersImagesStorage = multer.diskStorage({
    destination: (req, file, cb) => cb(null, './UsersImages'),
    filename: (req, file, cb) => cb(null, randomFilename(file))
});
const roomImagesStorage = multer.diskStorage({
    destination: (req, file, cb) => cb(null, './RoomImages'),
    filename: (req, file, cb) => cb(null, randomFilename(file))
});

// One profile/verification photo — 10MB.
const uploadmiddleware = multer({ storage: usersImagesStorage, limits: { fileSize: 10 * 1024 * 1024 } });
// A room listing's whole photo set — 50MB per photo, capped at 10 photos so
// the per-request total stays bounded (connect-multiparty's maxFilesSize was
// a 50MB TOTAL cap; multer's fileSize is per-file, so the count cap is what
// keeps the worst case from growing unbounded).
const uploadroomImages = multer({ storage: roomImagesStorage, limits: { fileSize: 50 * 1024 * 1024, files: 10 } });
// These folders are public, so when a request is refused for any reason
// (missing field, email already used, error...) its photos are deleted: they
// may not even have been checked. Every route saves to the database last, so
// after an error nothing refers to them. compressImage may already have
// replaced the upload by a .jpg of the same name.
const discardIfRefused = (req, res, next) => {
    res.on('finish', () => {
        if (res.statusCode < 400) return;
        for (const { path: uploaded } of [req.file, ...(req.files || [])].filter(Boolean)) {
            for (const file of new Set([uploaded, uploaded.replace(/\.[^./\\]+$/, '.jpg')])) {
                fs.unlink(file, () => {});
            }
        }
    });
    next();
};
// Liveness test photos: small webcam frames, only needed for one check. Kept
// in memory, never written to disk — UsersImages is publicly served.
const uploadLivePhotos = multer({ storage: multer.memoryStorage(), limits: { fileSize: 2 * 1024 * 1024, files: 3 } });
const { verifytoken, requireAdmin, requireVerified, requireNotPaused } = require('./middlewares/AuthMiddleWare')
const reportController = require('./controllers/report.Controller');
const favoritesController = require('./controllers/favorites.Controller');
const feedbackController = require('./controllers/feedback.Controller');
const adminController = require('./controllers/admin.Controller');
const successController = require('./controllers/success.Controller');
const verificationController = require('./controllers/verification.Controller');
const blurredPhotoController = require('./controllers/blurredPhoto.Controller');
const pushController = require('./controllers/push.Controller');
const workplaceController = require('./controllers/workplace.Controller');
const rateLimit = require('express-rate-limit');

// Without these, /login is wide open to brute-forcing passwords, and
// /register + /forgot-password can be hammered to spam signups or flood a
// victim's inbox with reset emails.
const loginLimiter = rateLimit({
    windowMs: 15 * 60 * 1000,
    max: 10,
    standardHeaders: true,
    legacyHeaders: false,
    message: { message: 'Trop de tentatives de connexion. Réessayez dans quelques minutes.' }
});
const authFormLimiter = rateLimit({
    windowMs: 15 * 60 * 1000,
    max: 5,
    standardHeaders: true,
    legacyHeaders: false,
    message: { message: 'Trop de tentatives. Réessayez dans quelques minutes.' }
});
// Each /verify-face call is real CPU cost on the face AI service, and each
// new challenge is another draw of the random moves, so both are capped. High
// enough for a genuine user who needs several tries to get the light right.
// Counted per account (these routes run after verifytoken): people sharing an
// internet connection don't use up each other's tries.
const verificationLimiter = () => rateLimit({
    windowMs: 15 * 60 * 1000,
    max: 15,
    keyGenerator: (req) => String(req.user._id),
    standardHeaders: true,
    legacyHeaders: false,
    message: { message: 'Trop de tentatives de vérification. Réessayez dans quelques minutes.' }
});
// Each new photo goes through the face AI. Changes without a photo don't count.
const photoChangeLimiter = rateLimit({
    windowMs: 15 * 60 * 1000,
    max: 15,
    skip: (req) => !req.file,
    keyGenerator: (req) => String(req.user._id),
    standardHeaders: true,
    legacyHeaders: false,
    message: { message: 'Vous avez essayé beaucoup de photos. Réessayez dans quelques minutes.' }
});
// These messages are anonymous, so nobody may send them in bulk.
const interestLimiter = rateLimit({
    windowMs: 60 * 60 * 1000,
    max: 30,
    keyGenerator: (req) => String(req.user._id),
    standardHeaders: true,
    legacyHeaders: false,
    message: { message: 'Vous avez signalé votre intérêt à beaucoup de personnes. Réessayez plus tard.' }
});
// Asked while typing, so often, but nobody types this much.
const suggestLimiter = rateLimit({
    windowMs: 60 * 1000,
    max: 90,
    standardHeaders: true,
    legacyHeaders: false,
    message: { message: 'Trop de demandes. Réessayez dans une minute.' }
});
module.exports = (server) => {


    //users
    server.get('/users', verifytoken,UserController.getAll)
    server.put('/users/:id',verifytoken,uploadmiddleware.single('photo'), discardIfRefused, photoChangeLimiter, UserController.updateUser)
    server.delete('/users/:id', verifytoken, UserController.deleteUser)
    server.patch('/users/:id/visibility', verifytoken, UserController.toggleVisibility)
    server.patch('/users/:id/match-alerts', verifytoken, UserController.toggleMatchAlerts)
    server.post('/users/filter', verifytoken, requireVerified, UserController.filterUser);
    server.get('/users/:id', verifytoken, UserController.getUserById);

    //favorites
    server.get('/favorites', verifytoken, favoritesController.list);
    server.post('/favorites/import', verifytoken, favoritesController.importFromBrowser);
    server.put('/favorites/:id', verifytoken, favoritesController.add);
    server.delete('/favorites/:id', verifytoken, favoritesController.remove);

    // No account needed: used on the sign-up page.
    server.get('/workplaces', suggestLimiter, workplaceController.suggestWorkplaces);

    server.post('/report', verifytoken, requireVerified, authFormLimiter, reportController.reportUser);

    //photo verification
    server.post('/verify-face/challenge', verifytoken, verificationLimiter(), verificationController.startChallenge);
    server.post('/verify-face', verifytoken, verificationLimiter(), uploadLivePhotos.array('photos', 3), verificationController.verifyFace);

    //what unverified visitors get instead of a profile photo
    server.get('/blurred-photos/:token', blurredPhotoController.getBlurredPhoto);

    server.delete('/verify-face/new-photo', verifytoken, verificationController.discardNewPhoto);

    //web push
    server.get('/push/public-key', pushController.getPublicKey);
    server.post('/push/subscribe', verifytoken, authFormLimiter, pushController.subscribe);
    server.post('/push/unsubscribe', verifytoken, pushController.unsubscribe);

    //admin
    server.get('/admin/reported-users', verifytoken, requireAdmin, adminController.getReportedUsers);
    server.get('/admin/reports/:userId', verifytoken, requireAdmin, adminController.getReportsForUser);
    server.patch('/admin/reports/:userId/close', verifytoken, requireAdmin, adminController.closeReports);
    server.get('/admin/open-reports/count', verifytoken, requireAdmin, adminController.countOpenReports);
    server.post('/admin/users/:userId/alert', verifytoken, requireAdmin, adminController.sendAlert);
    server.post('/admin/users/:userId/ban', verifytoken, requireAdmin, adminController.banUser);
    server.post('/admin/users/:userId/unban', verifytoken, requireAdmin, adminController.unbanUser);
    server.post('/admin/users/:userId/suspend', verifytoken, requireAdmin, adminController.suspendUser);
    server.post('/admin/users/:userId/unsuspend', verifytoken, requireAdmin, adminController.unsuspendUser);
    server.delete('/admin/users/:userId', verifytoken, requireAdmin, adminController.deleteUser);
    server.get('/admin/users', verifytoken, requireAdmin, adminController.searchUsers);
    server.get('/admin/users/:userId/detail', verifytoken, requireAdmin, adminController.getUserDetail);
    server.patch('/admin/users/:userId/verification', verifytoken, requireAdmin, adminController.setVerification);
    server.get('/admin/rooms', verifytoken, requireAdmin, adminController.getListings);
    server.delete('/admin/rooms/:roomId', verifytoken, requireAdmin, adminController.removeListing);
    server.get('/admin/stats', verifytoken, requireAdmin, adminController.getDashboardStats);
    server.get('/admin/weekly-stats', verifytoken, requireAdmin, adminController.getWeeklyStats);
    server.get('/admin/success', verifytoken, requireAdmin, successController.getSuccess);
    server.get('/admin/households', verifytoken, requireAdmin, successController.getHouseholds);
    server.post('/admin/broadcast', verifytoken, requireAdmin, adminController.broadcast);
    server.get('/admin/audit-log', verifytoken, requireAdmin, adminController.getAuditLog);


    //auth
    server.post('/register', authFormLimiter, uploadmiddleware.single('photo'), discardIfRefused,authController.register)
    server.post('/login', loginLimiter, authController.login)
    server.post('/forgot-password', authFormLimiter, authController.forgotPassword)
    server.post('/reset-password', authFormLimiter, authController.resetPassword)
    server.put('/update-password/:userId', verifytoken, authFormLimiter, authController.updatePassword);

    //public contact form (landing page) — unauthenticated, so rate-limited
    //the same way as the other public email-sending endpoints above
    server.post('/feedback', authFormLimiter, feedbackController.sendFeedback);


    //Room

    


    server.get('/room/encode/:id', verifytoken, (req, res) => {
    try {
        const encodedId = RoomController.encodeRoomId(req.params.id);
        res.json({ encodedId });
    } catch (error) {
        res.status(400).json({ message: 'Invalid room ID' });
    }
});


    server.get('/room', verifytoken, RoomController.getRoombyUserId)
    server.get('/Allrooms', verifytoken, RoomController.getAllRooms)
    server.post('/room', verifytoken, requireVerified, uploadroomImages.array('photos', 10), discardIfRefused, RoomController.CreateRoom)
    server.put('/room/:id',  verifytoken,requireVerified,uploadroomImages.array('photos', 10), discardIfRefused, RoomController.updateRoom)
    server.delete('/room/:id', verifytoken, RoomController.deleteRoom)
    server.get('/room/:id', verifytoken, RoomController.getRoomById);

    server.put("/room/archive/:id",verifytoken,RoomController.archiveRoom);
    server.post('/room/:id/leave', verifytoken, RoomController.leaveRoom);
    server.put('/room/:id/reactivate', verifytoken, requireVerified, RoomController.reactivateRoom);
    //server.get('/room/encoded/:encodedId', RoomController.getRoomByEncodedId);

    server.get('/room/current',verifytoken,RoomController.getCurrentUserRoom);
    // Increment current user's room occupants  
    server.patch('/room/current/increment',verifytoken,  RoomController.incrementCurrentUserOccupants);
    // Decrement current user's room occupants
    server.patch('/room/current/decrement', verifytoken,RoomController.decrementCurrentUserOccupants);
    // Archive current user's room
    server.put('/room/current/archive', verifytoken, RoomController.archiveCurrentUserRoom);
    // What binome button to show for a given other user (propose / pending / already binome)
    server.get('/room/binome-status/:otherUserId', verifytoken, RoomController.getBinomeStatus);



    //notifications
    // For sending a notification
    server.post('/notif', verifytoken, requireVerified, requireNotPaused, notifController.sendNotification);
    server.post('/notif/binome', verifytoken, requireVerified, notifController.proposeBinome);
    server.post('/notif/interest', verifytoken, requireVerified, requireNotPaused, interestLimiter, notifController.sendInterest);
    server.get('/notifications', verifytoken, notifController.getNotifications);
    server.get('/notifications/unread-count', verifytoken, notifController.getUnreadNotificationsCount);
    server.post('/notifications/mark-all-read', verifytoken, notifController.markAllNotificationsAsRead);
    server.post('/notifications/:notificationId/accept', verifytoken, requireVerified, notifController.acceptNotification);
    server.post('/notifications/:notificationId/refuse', verifytoken, notifController.refuseNotification);
    server.delete('/notifications/:notificationId', verifytoken,notifController.deleteNotification);

    server.get('/notifications/check-status', verifytoken, notifController.checkNotificationStatus);
    server.get('/conversations/check-existing', verifytoken, notifController.checkExistingConversation);


    // chat
    //server.post('/chat',verifytoken,chatController.sendMessage);
    server.get('/conversations', verifytoken, chatController.getConversations);
    server.get('/conversations/:conversationId/messages', verifytoken, chatController.getMessages);
    server.post('/conversations/:conversationId/messages', verifytoken, requireVerified, chatController.sendMessage);
    server.get('/messages/unread/count', verifytoken, chatController.getUnreadMessagesCount);
    server.patch('/conversations/:conversationId/read', verifytoken, chatController.markMessagesAsRead);




}