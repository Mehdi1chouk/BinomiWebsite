const ChatModel = require('../models/Chat.model');
const NotificationModel = require('../models/Notification.model');
const RoomModel = require('../models/Room.model');
const UserModel = require('../models/User.model');
const { getIO } = require('../socketio');
const { loadHousesByPerson } = require('./houses');
const { photoUrlFor } = require('./photoUrl');
const { sendPushToUser } = require('./sendPushNotification');
const { isBlocked, notBlocked } = require('./userAccess');

const DAY = 24 * 60 * 60 * 1000;
// Archiving, reactivating or moving a house back and forth must not alert everybody each time.
const SAME_HOUSE_PLACE = 30 * DAY;
const PERSON_FIELDS = 'firstname lastname photo gender governorate targetGovernorate budget isVerified isHidden isBanned suspendedUntil role +announcedPlace';

const canBeAnnounced = (person) =>
    !!person?.governorate && person.isVerified && !person.isHidden && !isBlocked(person) && person.role !== 'admin';

// People of the same origin who want to hear about this person, except those
// already in contact with them.
const findReceivers = async (person, places) => {
    const [requests, chats] = await Promise.all([
        NotificationModel.find({ type: 'contact', $or: [{ sender: person._id }, { receiver: person._id }] }).select('sender receiver').lean(),
        ChatModel.aggregate([
            { $match: { $or: [{ sender: person._id }, { receiver: person._id }] } },
            { $group: { _id: { sender: '$sender', receiver: '$receiver' } } }
        ])
    ]);
    const known = [...requests, ...chats.map(({ _id }) => _id)].flatMap(({ sender, receiver }) => [sender, receiver]);
    return UserModel.find({
        ...places,
        $and: [{ _id: { $nin: [person._id, ...known] } }],
        role: { $ne: 'admin' },
        gender: person.gender,
        governorate: person.governorate,
        isHidden: { $ne: true },
        matchAlerts: { $ne: false },
        ...notBlocked()
    }).select('isVerified').lean();
};

const ping = (notification, person, receiver, title) => {
    getIO().to(String(receiver._id)).emit('receive_notification', {
        _id: notification._id,
        sender: { _id: person._id, firstname: person.firstname, lastname: person.lastname, photo: photoUrlFor(receiver, person.photo) },
        receiverId: receiver._id,
        message: notification.message,
        createdAt: notification.createdAt,
        type: notification.type
    });
    sendPushToUser(receiver._id, { title, body: notification.message, url: '/app/notifications' }).catch(() => {});
};

// A house with a free place: at once, to those looking for one there.
const announceHouse = async (owner, room, houses) => {
    const spots = room.nombreDeColocation - room.occupants.length;
    if (spots <= 0) return;

    // Taken in one step, so two requests at once can't both announce it.
    const { modifiedCount } = await UserModel.updateOne(
        {
            _id: owner._id,
            announcedHouses: { $not: { $elemMatch: { place: room.region, at: { $gt: new Date(Date.now() - SAME_HOUSE_PLACE) } } } }
        },
        { $push: { announcedHouses: { $each: [{ place: room.region, at: new Date() }], $slice: -24 } } }
    );
    if (!modifiedCount) return;

    const receivers = await findReceivers(owner, { targetGovernorate: room.region, _id: { $nin: [...houses.keys()] } });
    const message = `${owner.firstname}, de ${owner.governorate}, a un logement à ${room.region} avec ${spots} ${spots > 1 ? 'places libres' : 'place libre'}.`;
    const created = await NotificationModel.insertMany(receivers.map((receiver) => ({
        sender: owner._id, receiver: receiver._id, message, type: 'match-house', status: 'accepted'
    })));
    created.forEach((notification, i) => ping(notification, owner, receivers[i], 'Un logement pour vous ?'));
};

// How the one alert about new people reads, however many there are.
const peopleMessage = async (people, person, place, receiverHasHouse) => {
    // Some may have changed their mind since.
    const count = await UserModel.countDocuments({ _id: { $in: people }, governorate: person.governorate, targetGovernorate: place });
    if (count > 1) return `${count} nouvelles personnes de ${person.governorate} vont habiter à ${place}.`;
    const also = receiverHasHouse ? '' : 'aussi ';
    // No budget: they said they have a house, but haven't added it yet.
    const plan = person.budget ? `cherche ${also}un logement à` : `va ${also}habiter à`;
    return `${person.firstname}, de ${person.governorate}, ${plan} ${place}.`;
};

const tellAboutPerson = async (person, place, receiver, receiverHasHouse) => {
    const since = new Date(Date.now() - DAY);
    // One a day: the first person of the day makes the alert, the next ones
    // are added to it without another sound.
    const { modifiedCount: firstToday } = await UserModel.updateOne(
        { _id: receiver._id, lastPeopleAlert: { $not: { $gt: since } } },
        { $set: { lastPeopleAlert: new Date() } }
    );
    if (!firstToday) {
        const current = await NotificationModel.findOneAndUpdate(
            { receiver: receiver._id, type: 'match-people', createdAt: { $gt: since } },
            { $addToSet: { people: person._id } },
            { new: true }
        );
        if (current) {
            const message = await peopleMessage(current.people, person, place, receiverHasHouse);
            await NotificationModel.updateOne({ _id: current._id }, { $set: { message } });
            return;
        }
    }
    const notification = await NotificationModel.create({
        sender: person._id,
        receiver: receiver._id,
        people: [person._id],
        message: await peopleMessage([person._id], person, place, receiverHasHouse),
        type: 'match-people',
        status: 'accepted',
        // Today's alert was already dismissed: added quietly.
        isRead: !firstToday
    });
    if (firstToday) ping(notification, person, receiver, `Nouveau profil de ${person.governorate}`);
};

const announcePerson = async (person, houses) => {
    const place = person.targetGovernorate;
    if (!place) return;
    const { modifiedCount } = await UserModel.updateOne(
        { _id: person._id, announcedPlace: { $ne: place } },
        { $set: { announcedPlace: place } }
    );
    if (!modifiedCount) return;

    const housed = [...houses.keys()];
    const housedThere = housed.filter((id) => houses.get(id).region === place);
    const receivers = await findReceivers(person, {
        $or: [{ _id: { $in: housedThere } }, { _id: { $nin: housed }, targetGovernorate: place }]
    });
    for (const receiver of receivers) {
        await tellAboutPerson(person, place, receiver, houses.has(String(receiver._id)));
    }
};

const announceNow = async (userId) => {
    try {
        const person = await UserModel.findById(userId).select(PERSON_FIELDS).lean();
        if (!canBeAnnounced(person)) return;
        const houses = await loadHousesByPerson();
        if (!houses.has(String(userId))) return await announcePerson(person, houses);
        const room = await RoomModel.findOne({ user_id: userId }).select('region occupants nombreDeColocation').lean();
        if (room) await announceHouse(person, room, houses); // not for a binôme: the owner's was announced
    } catch (error) {
        console.error('Error sending match alerts:', error);
    }
};

// Someone became visible with something new (verified, new destination, new
// house): tells the people it could match. Never throws and is not waited
// for: what they were doing must not depend on it. One at a time, so people
// arriving together share the same alert.
let queue = Promise.resolve();
const announce = (userId) => {
    queue = queue.then(() => announceNow(userId));
};

module.exports = { announce };
