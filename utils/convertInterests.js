const NotificationModel = require('../models/Notification.model');
const UserModel = require('../models/User.model');
const { getIO } = require('../socketio');
const { photoUrl } = require('./photoUrl');
const { sendPushToUser } = require('./sendPushNotification');

const convert = async (interest, person) => {
    // Taken out by its type, so two runs at once can't handle it twice.
    const stillInterest = { _id: interest._id, type: 'interest' };
    const sender = await UserModel.findById(interest.sender).select('firstname lastname photo isVerified isBanned');
    if (!sender || sender.isBanned || !sender.isVerified) {
        await NotificationModel.deleteOne(stillInterest);
        return;
    }

    const alreadyInContact = await NotificationModel.exists({
        type: 'contact',
        status: { $in: ['pending', 'accepted'] },
        $or: [
            { sender: sender._id, receiver: person._id },
            { sender: person._id, receiver: sender._id }
        ]
    });

    let news;
    if (interest.nameWillBeShown && !alreadyInContact) {
        const request = await NotificationModel.findOneAndUpdate(stillInterest, {
            type: 'contact',
            status: 'pending',
            isRead: false,
            createdAt: new Date(),
            message: `${sender.firstname} souhaite vous contacter`
        }, { new: true });
        if (!request) return;

        getIO().to(String(person._id)).emit('receive_notification', {
            _id: request._id,
            sender: { _id: sender._id, firstname: sender.firstname, lastname: sender.lastname, photo: photoUrl(sender.photo) },
            receiverId: person._id,
            message: request.message,
            createdAt: request.createdAt,
            status: request.status,
            type: request.type
        });
        news = 'Votre demande de contact lui a été envoyée.';
    } else {
        // Sent when the page still promised that the name would stay hidden
        // (or no request is needed): the sender decides what to do next.
        const { deletedCount } = await NotificationModel.deleteOne(stillInterest);
        if (!deletedCount) return;
        news = 'Vous pouvez maintenant contacter cette personne.';
    }

    const notification = await NotificationModel.create({
        sender: person._id,
        receiver: sender._id,
        message: `${person.firstname} a vérifié son profil. ${news}`,
        type: 'interest-verified',
        status: 'accepted'
    });
    getIO().to(String(sender._id)).emit('receive_notification', {
        _id: notification._id,
        sender: { _id: person._id, firstname: person.firstname, lastname: person.lastname, photo: photoUrl(person.photo) },
        receiverId: sender._id,
        message: notification.message,
        createdAt: notification.createdAt,
        type: notification.type
    });
    sendPushToUser(sender._id, {
        title: `${person.firstname} a vérifié son profil`,
        body: news,
        url: '/app/notifications'
    }).catch(() => {});
};

// Someone just got verified: everyone who had shown interest in them now
// becomes a normal contact request, and is told so. Never throws: being
// verified must not depend on it.
const convertInterests = async (userId) => {
    try {
        const person = await UserModel.findById(userId).select('firstname lastname photo isVerified isBanned');
        if (!person?.isVerified || person.isBanned) return;
        for (const interest of await NotificationModel.find({ receiver: userId, type: 'interest' }).sort({ createdAt: 1 })) {
            await convert(interest, person);
        }
    } catch (error) {
        console.error('Error converting interests:', error);
    }
};

module.exports = { convertInterests };
