const HistoryModel = require('../models/History.model');
const RoomModel = require('../models/Room.model');
const ChatModel = require('../models/Chat.model');
const NotificationModel = require('../models/Notification.model');

const FOUND_ANSWERS = ['binomy', 'elsewhere', 'no'];

const houseOf = (room) => ({ kind: room.type, region: room.region, ville: room.ville, places: room.nombreDeColocation });
const ownerOf = (room) => room.user_id || room.lastOwner;
const sorted = (ids) => ids.map(String).sort();
const isFull = (room) => room.nombreDeColocation > 0 && room.occupants.length >= room.nombreDeColocation;

// The history must never stop what someone is doing on the site.
const safely = (work) => async (...args) => {
    try {
        await work(...args);
    } catch (error) {
        console.error('History not written:', error);
    }
};

const addOnce = async (entry, change = {}) => {
    try {
        await HistoryModel.updateOne({ key: entry.key }, { $setOnInsert: entry, ...change }, { upsert: true });
    } catch (error) {
        if (error.code !== 11000) throw error; // written at the same moment by another request
    }
};

const contactEntry = (a, b, date) => ({ type: 'contact', key: `contact:${sorted([a, b]).join('-')}`, people: [a, b], date });

const colocationEntry = (room, occupantId, date) => ({
    type: 'colocation',
    key: `colocation:${room._id}:${occupantId}`,
    people: [ownerOf(room), occupantId],
    owner: ownerOf(room),
    room: room._id,
    house: houseOf(room),
    date
});

const completeEntry = (room, date) => ({
    type: 'complete',
    key: `complete:${room._id}:${sorted(room.occupants).join('-')}`,
    people: [ownerOf(room), ...room.occupants],
    owner: ownerOf(room),
    room: room._id,
    house: houseOf(room),
    date
});

const recordContact = safely((a, b) => addOnce(contactEntry(a, b, new Date())));

// room: as it is once the person is in. Someone who comes back carries on the
// same colocation.
const recordColocation = safely(async (room, occupantId) => {
    await addOnce(colocationEntry(room, occupantId, new Date()), { $unset: { endedAt: '' } });
    if (isFull(room)) await addOnce(completeEntry(room, new Date()));
});

// Everyone in the house, or only one person.
const endColocations = safely((roomId, occupantId) =>
    HistoryModel.updateMany(
        { type: 'colocation', room: roomId, endedAt: null, ...(occupantId ? { people: occupantId } : {}) },
        { $set: { endedAt: new Date() } }
    )
);

const endColocationsOf = safely((userId) =>
    HistoryModel.updateMany({ type: 'colocation', people: userId, endedAt: null }, { $set: { endedAt: new Date() } })
);

// One answer per house and per year: archiving again soon after corrects it.
const recordArchive = safely(async (room, ownerId, found) => {
    const owned = { ...room, lastOwner: ownerId };
    if (isFull(room)) return addOnce(completeEntry(owned, new Date()));
    if (!found) return;
    const key = `archive:${room._id}:${new Date().getFullYear()}`;
    await addOnce({ type: 'archive', key, people: [ownerId], owner: ownerId, room: room._id }, {
        $set: { found, house: houseOf(room), date: new Date() }
    });
});

// Once, the first time the site starts with a history: what can still be found
// from before. Stopped halfway, it starts again next time.
const fillFromPast = safely(async () => {
    if (await HistoryModel.exists({ type: 'filled' })) return;

    const conversations = await ChatModel.aggregate([
        { $match: { $expr: { $ne: ['$sender', '$receiver'] } } },
        {
            $group: {
                _id: {
                    a: { $cond: [{ $lt: ['$sender', '$receiver'] }, '$sender', '$receiver'] },
                    b: { $cond: [{ $lt: ['$sender', '$receiver'] }, '$receiver', '$sender'] }
                },
                date: { $min: '$createdAt' }
            }
        }
    ]);
    for (const { _id, date } of conversations) await addOnce(contactEntry(_id.a, _id.b, date ?? new Date()));

    // Who accepted to live with whom, and when. The house is not in there.
    const accepted = new Map();
    const agreements = await NotificationModel.find({ type: 'binome-accepted' }).sort({ createdAt: 1 }).lean();
    for (const { sender, receiver, createdAt } of agreements) {
        accepted.set(`${receiver}:${sender}`, { owner: receiver, occupant: sender, date: createdAt });
    }

    const rooms = await RoomModel.find({ 'occupants.0': { $exists: true } }).lean();
    for (const room of rooms) {
        const owner = ownerOf(room);
        if (!owner) continue;
        const dates = [];
        for (const occupant of room.occupants) {
            const date = accepted.get(`${owner}:${occupant}`)?.date;
            accepted.delete(`${owner}:${occupant}`);
            if (date) dates.push(date);
            await addOnce({ ...colocationEntry(room, occupant, date ?? new Date()), ...(date ? {} : { dateUnknown: true }) });
        }
        if (!room.user_id && isFull(room)) {
            const known = dates.length === room.occupants.length;
            const date = known ? new Date(Math.max(...dates)) : new Date();
            await addOnce({ ...completeEntry(room, date), ...(known ? {} : { dateUnknown: true }) });
        }
    }

    // Those who are no longer in a house: it did happen, in a house now unknown.
    for (const { owner, occupant, date } of accepted.values()) {
        const removal = await NotificationModel.findOne({
            type: 'binome-removed', sender: owner, receiver: occupant, createdAt: { $gte: date }
        }).lean();
        await addOnce({
            type: 'colocation', key: `colocation:past:${owner}:${occupant}`,
            people: [owner, occupant], owner, date, endedAt: removal?.createdAt ?? date
        });
    }

    await addOnce({ type: 'filled', key: 'filled', date: new Date() });
});

module.exports = {
    FOUND_ANSWERS, recordContact, recordColocation, recordArchive, endColocations, endColocationsOf, fillFromPast
};
