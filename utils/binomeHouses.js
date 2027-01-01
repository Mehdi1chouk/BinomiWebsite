const RoomModel = require('../models/Room.model');
const UserModel = require('../models/User.model');
const NotificationModel = require('../models/Notification.model');
const { getIO } = require('../socketio');
const { sendPushToUser } = require('./sendPushNotification');
const { photoUrl, photoUrlForUser } = require('./photoUrl');
const { endColocations } = require('./history');

const STILL_BINOME_MESSAGE = 'Vous faites encore partie d\'une colocation. Quittez-la d\'abord dans « Mes logements ».';

// The houses someone is a binôme of. A house archives itself once it is full,
// so an archived one may be where they live, or one they left long ago: only
// they can say.
const binomeHousesOf = async (userId, exceptRoomId = null) => {
    const rooms = await RoomModel.find({ occupants: userId, _id: { $ne: exceptRoomId } })
        .select('type region ville user_id lastOwner occupants photos')
        .populate('user_id lastOwner occupants', 'firstname')
        .lean();
    return rooms.map((room) => ({
        _id: room._id,
        type: room.type,
        region: room.region,
        ville: room.ville,
        photo: photoUrl(room.photos?.[0]?.path),
        active: !!room.user_id,
        owner: (room.user_id ?? room.lastOwner)?.firstname ?? null, // null: account deleted
        roommates: room.occupants.filter((person) => String(person._id) !== String(userId)).map((person) => person.firstname)
    }));
};

const tellOwner = async (ownerId, userId, room) => {
    const leaver = await UserModel.findById(userId).select('firstname photo').lean();
    const message = `${leaver?.firstname ?? 'Votre binôme'} a quitté votre colocation à ${room.ville}.`
        + (room.user_id ? ' Une place est de nouveau libre.' : '');
    const notification = await NotificationModel.create({
        sender: userId, receiver: ownerId, message, type: 'binome-left', status: 'accepted'
    });
    getIO().to(String(ownerId)).emit('receive_notification', {
        _id: notification._id,
        sender: { _id: userId, firstname: leaver?.firstname, photo: await photoUrlForUser(ownerId, leaver?.photo) },
        receiverId: ownerId,
        message,
        createdAt: notification.createdAt,
        type: 'binome-left'
    });
    sendPushToUser(ownerId, { title: 'Départ d\'un colocataire', body: message, url: '/app/notifications' }).catch(() => {});
};

// False when they were not a binôme of this house.
const leaveHouse = async (roomId, userId) => {
    const room = await RoomModel.findOneAndUpdate(
        { _id: roomId, occupants: userId },
        { $pull: { occupants: userId } },
        { new: true }
    );
    if (!room) return false;
    await RoomModel.updateOne({ _id: roomId }, { $set: { currentOccupants: room.occupants.length } });
    await endColocations(room._id, userId);

    // They have left: a failure here must not say otherwise.
    const ownerId = room.user_id ?? room.lastOwner;
    if (ownerId) await tellOwner(ownerId, userId, room).catch((error) => console.error('Owner not told about the departure:', error));
    return true;
};

module.exports = { STILL_BINOME_MESSAGE, binomeHousesOf, leaveHouse };
