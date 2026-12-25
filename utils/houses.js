const RoomModel = require('../models/Room.model');
const { isBlocked } = require('./userAccess');

// Everyone living in a current house of the site (its owner and the binômes)
// with that house: Map of user id -> house.
const loadHousesByPerson = async () => {
    // user_id is unset once a house is archived.
    const rooms = await RoomModel.find({ user_id: { $ne: null } })
        .select('user_id occupants region ville price disponibilite')
        .populate('user_id', 'isBanned suspendedUntil')
        .lean();
    const houses = new Map();
    for (const room of rooms) {
        // The house of someone banned or suspended is not shown.
        if (!room.user_id || isBlocked(room.user_id)) continue;
        for (const id of [room.user_id._id, ...room.occupants]) houses.set(String(id), room);
    }
    return houses;
};

module.exports = { loadHousesByPerson };
