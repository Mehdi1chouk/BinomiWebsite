const UserModel = require('../models/User.model');
const RoomModel = require('../models/Room.model')
const { endColocationsOf } = require('../utils/history');
const { deleteUploadedFile } = require('../utils/deleteUploadedFile');
const { compressImage } = require('../utils/compressImage');
const { checkProfilePhoto } = require('../utils/checkProfilePhoto');
const { parsePreferences, INVALID_PREFERENCES_MESSAGE } = require('../utils/preferences');
const PendingPhotoModel = require('../models/PendingPhoto.model');
const { PENDING_MINUTES } = require('../models/PendingPhoto.model');
const { v4: uuidv4 } = require('uuid');
const { photoUrl, photoUrlFor } = require('../utils/photoUrl');
const { isBlocked, notBlocked } = require('../utils/userAccess');
const { isGovernorate } = require('../utils/governorates');
const { buildSearch } = require('../utils/searchPeople');
const { loadHousesByPerson } = require('../utils/houses');
const { announce } = require('../utils/matchAlerts');
const { rankPeople, RANK_FIELDS } = require('../utils/rankPeople');

let UsersList = [];
const fs = require('fs');

// A user can be linked to a room either as its owner (user_id) or as
// someone who accepted a 'binome' proposal into it (occupants[]) — both
// cases need to resolve to the same room/co-occupants info so the browse
// list and its "en colocation avec X" indicator work the same for either
// role. The indicator (and its co-occupant list) only shows while the room
// still has open spots: once full there's no one left to recruit.
const EMPTY_ROOM_INFO = { roomId: null, coOccupants: [], roomSpotsLeft: null, isRoomOwner: false, roomPlace: null };

const placeOf = (room) => ({ governorate: room.region, city: room.ville });

const getUserRoomInfo = async (userId, viewer) => {
    const room = await RoomModel.findOne({
        $or: [{ user_id: userId }, { occupants: userId }]
    })
        .select('user_id occupants nombreDeColocation')
        .populate('user_id', 'firstname lastname photo')
        .populate('occupants', 'firstname lastname photo');

    if (!room) {
        return EMPTY_ROOM_INFO;
    }

    const isFull = room.occupants.length >= room.nombreDeColocation;
    let coOccupants = [];
    if (!isFull && room.occupants.length > 0) {
        const members = room.user_id ? [room.user_id, ...room.occupants] : [...room.occupants];
        coOccupants = members
            .filter((member) => member._id.toString() !== userId.toString())
            .map((member) => ({
                _id: member._id,
                firstname: member.firstname,
                lastname: member.lastname,
                photo: photoUrlFor(viewer, member.photo)
            }));
    }

    return {
        roomId: room._id,
        coOccupants,
        roomSpotsLeft: Math.max(room.nombreDeColocation - room.occupants.length, 0),
        // An occupant/binôme is linked to the same room (hence the same
        // roomId, co-occupants and spots-left above — all needed so their
        // card can still show "en colocation avec X" and link to the real
        // owner), but only the owner can actually manage this room or
        // receive new binôme proposals. Card UI that implies otherwise
        // (the house icon, the capacity readout) should only show for them.
        isRoomOwner: room.user_id?._id.toString() === userId.toString()
    };
};

// Bulk version of getUserRoomInfo: one query for every user in the list
// instead of one query per user. Browse/filter lists can run into the
// thousands, and firing a DB round-trip per row for room info doesn't scale
// — this fetches every relevant room in a single query and derives each
// user's info from an in-memory map instead.
const getRoomInfoMapForUsers = async (userIds, viewer) => {
    const ids = userIds.map((id) => id.toString());
    const rooms = await RoomModel.find({
        $or: [{ user_id: { $in: ids } }, { occupants: { $in: ids } }]
    })
        .select('user_id occupants nombreDeColocation region ville')
        // Archived houses (no user_id) first: a current one replaces them below.
        .sort({ user_id: 1 })
        .populate('user_id', 'firstname lastname photo isBanned suspendedUntil')
        .populate('occupants', 'firstname lastname photo isBanned suspendedUntil')
        .lean();

    const map = new Map();
    for (const room of rooms) {
        // The house of someone banned or suspended is not shown.
        if (isBlocked(room.user_id)) continue;
        const isFull = room.occupants.length >= room.nombreDeColocation;
        const members = room.user_id ? [room.user_id, ...room.occupants] : [...room.occupants];
        const linkedIds = new Set(members.map((member) => member._id.toString()));

        const ownerId = room.user_id?._id?.toString() ?? null;

        for (const memberId of linkedIds) {
            let coOccupants = [];
            if (!isFull && room.occupants.length > 0) {
                coOccupants = members
                    .filter((member) => member._id.toString() !== memberId && !isBlocked(member))
                    .map((member) => ({
                        _id: member._id,
                        firstname: member.firstname,
                        lastname: member.lastname,
                        photo: photoUrlFor(viewer, member.photo)
                    }));
            }

            map.set(memberId, {
                roomId: room._id,
                coOccupants,
                roomSpotsLeft: Math.max(room.nombreDeColocation - room.occupants.length, 0),
                isRoomOwner: ownerId === memberId,
                roomPlace: ownerId ? placeOf(room) : null
            });
        }
    }

    return map;
};

// Separate from the room-info map above on purpose: when a room fills up and
// auto-archives (see acceptNotification in notification.Controller.js), the
// owner stops matching that map's query entirely (user_id is unset, and an
// owner is never in their own occupants[]) — which used to silently drop
// their house icon, and with it the only path a former binôme had to look
// the listing up again (through the owner's own card). This intentionally
// does NOT feed into isRoomOwner/roomId/coOccupants — those keep meaning
// "currently active" exactly as before, so the "en colocation avec" banner
// and the capacity readout still correctly disappear once a room is done.
// This only ever unlocks the house icon itself, and only for a room that
// genuinely completed a colocation (had an occupant when it filled up) — a
// room someone archived on their own, empty, has no binôme who'd need this.
const getArchivedOwnedRoomMap = async (userIds) => {
    const ids = userIds.map((id) => id.toString());
    const rooms = await RoomModel.find({
        user_id: null,
        lastOwner: { $in: ids },
        'occupants.0': { $exists: true }
    }).select('lastOwner').lean();

    const map = new Map();
    for (const room of rooms) {
        map.set(room.lastOwner.toString(), room._id);
    }
    return map;
};

// What other users may receive about someone: never their email.
const PUBLIC_FIELDS = '-password -resetKey -resetTimeout -tokenVersion -__v -email -banReason -suspendedUntil -suspendReason -matchAlerts';
// More than anyone looks through: keeps the answer small as the site grows.
const MAX_PEOPLE = 300;

// The people found by `query`, best matches for the viewer first (see
// rankPeople.js), with what their cards need.
const findPeople = async (query, viewer, houses) => {
    const [me, candidates] = await Promise.all([
        UserModel.findById(viewer._id).select(RANK_FIELDS).lean(),
        UserModel.find({ ...query, role: { $ne: 'admin' }, ...notBlocked(), isHidden: { $ne: true } }).select(RANK_FIELDS).lean()
    ]);
    const ids = rankPeople(me, candidates, houses).slice(0, MAX_PEOPLE);

    // Never without PUBLIC_FIELDS: password hashes and reset keys are in there.
    const [people, roomInfoMap, archivedOwnedRoomMap] = await Promise.all([
        UserModel.find({ _id: { $in: ids } }).select(PUBLIC_FIELDS).lean(),
        getRoomInfoMapForUsers(ids, viewer),
        getArchivedOwnedRoomMap(ids),
    ]);
    const byId = new Map(people.map((person) => [String(person._id), person]));
    return ids.filter((id) => byId.has(id)).map((id) => ({
        ...byId.get(id),
        photo: photoUrlFor(viewer, byId.get(id).photo),
        ...(roomInfoMap.get(id) ?? EMPTY_ROOM_INFO),
        archivedOwnedRoomId: archivedOwnedRoomMap.get(id) ?? null,
    }));
};

const getAll = async (req, res) => {
    try {
      // Everyone sees everyone, verified profiles first; only verified users
      // can act (contact, message, publish a house...), per the
      // requireVerified gates in routes.js. Unverified viewers get blurred
      // photos: anyone can sign up with a false gender, so real faces are
      // only shown to people who proved who they are.
      const usersWithRooms = await findPeople({}, req.user, await loadHousesByPerson());

      res.status(200).json({
        success: true,
        data: usersWithRooms
      });
    } catch (error) {
      res.status(500).json({
        success: false,
        message: 'Error fetching users',
        error: process.env.NODE_ENV === 'production' ? undefined : error.message
      });
    }
  };
  

// CreateUser/`POST /users` was removed entirely rather than fixed: it had no
// auth, no field whitelist (`new UserModel(req.body)` — anyone could set
// their own role to 'admin'), and never hashed the password at all. It was
// never called by the frontend (the real signup flow is /register, which
// does all of this correctly) — a forgotten duplicate, not a feature.

// Fields a user may edit on their own profile through this route. Anything
// security-sensitive (role, isVerified, isBanned, tokenVersion, password,
// email, isHidden) is deliberately excluded — those have their own
// dedicated, properly-guarded endpoints (verification/ban via admin routes,
// password via updatePassword, visibility via toggleVisibility).
const USER_EDITABLE_FIELDS = ['governorate', 'city', 'targetGovernorate', 'targetCity', 'budget', 'profession', 'workplace'];

const updateUser = async (req, res) => {
    try {
        // Previously this route only checked verifytoken — any authenticated
        // user could PUT to ANY user id, and the whole request body was
        // spread straight into the update with no field whitelist. That
        // meant a user could set role/isVerified/isBanned on their own
        // account (instant admin self-promotion) or edit someone else's
        // profile outright. Same ownership rule deleteUser already enforces.
        if (req.user._id.toString() !== req.params.id && req.user.role !== 'admin') {
            return res.status(403).json({ success: false, message: 'Not authorized to update this account' });
        }

        // Find the user first
        const user = await UserModel.findById(req.params.id);
        if (!user) {
            return res.status(404).json({ success: false, message: 'User not found' });
        }

        const updatedData = {};
        for (const field of USER_EDITABLE_FIELDS) {
            if (req.body[field] !== undefined) updatedData[field] = req.body[field];
        }
        for (const field of ['governorate', 'targetGovernorate']) {
            if (updatedData[field] && !isGovernorate(updatedData[field])) {
                return res.status(400).json({ success: false, message: 'Gouvernorat inconnu.' });
            }
        }
        if (req.body.preferences !== undefined) {
            updatedData.preferences = parsePreferences(req.body.preferences);
            if (!updatedData.preferences) {
                return res.status(400).json({ success: false, message: INVALID_PREFERENCES_MESSAGE });
            }
        }

        let testRequired = false;
        if (req.file) {
            // Nobody else, admins included, can answer for someone's face.
            if (req.user._id.toString() !== req.params.id) {
                return res.status(403).json({ success: false, message: 'Not authorized to change this photo' });
            }

            let problem;
            try {
                problem = await checkProfilePhoto(req.file.path);
            } catch (error) {
                console.error('Photo check unavailable:', error.message);
                return res.status(503).json({ success: false, message: 'La vérification des photos est momentanément indisponible. Réessayez dans quelques minutes.' });
            }
            if (problem) {
                return res.status(400).json({ success: false, message: problem });
            }

            const newPhoto = await compressImage(req.file.path, { maxDimension: 800 });
            if (user.isVerified) {
                // Their badge vouches for the current photo, so it stays in
                // place until the camera test proves the new one is them too
                // (see verification.Controller.js).
                const image = await fs.promises.readFile(newPhoto);
                await fs.promises.unlink(newPhoto);
                await PendingPhotoModel.updateOne({ user: user._id }, {
                    $set: { image, version: uuidv4(), expiresAt: new Date(Date.now() + PENDING_MINUTES * 60 * 1000) }
                }, { upsert: true });
                testRequired = true;
            } else {
                updatedData.photo = newPhoto;
                updatedData.isVerified = false;
            }
        }

        // Update user with new data
        const result = await UserModel.findByIdAndUpdate(
            req.params.id,
            updatedData,
            { new: true, runValidators: true }
        ).select('-password -resetKey -resetTimeout -tokenVersion -__v');
        if (updatedData.photo) deleteUploadedFile(user.photo);
        if (updatedData.targetGovernorate && updatedData.targetGovernorate !== user.targetGovernorate) announce(user._id);

        // 202: accepted, but the new photo is not in place yet.
        res.status(testRequired ? 202 : 200).json({ success: true, testRequired, data: result });

    } catch (err) {
        res.status(422).json({
            success: false,
            message: 'Error updating user',
            error: process.env.NODE_ENV === 'production' ? undefined : err.message
        });
    }
};

// Self-service "pause my search" toggle — only the account owner, and only
// once verified (an unverified profile is already filtered out of verified
// viewers' feeds, and still shown to unverified ones regardless, so hiding
// it wouldn't mean anything consistent until verification exists).
const toggleVisibility = async (req, res) => {
    try {
        if (req.user._id.toString() !== req.params.id) {
            return res.status(403).json({ success: false, message: 'Not authorized to update this account' });
        }

        const user = await UserModel.findById(req.params.id).select('isVerified isHidden');
        if (!user) {
            return res.status(404).json({ success: false, message: 'User not found' });
        }
        // Coming back is always possible, even if no longer verified.
        if (!user.isVerified && req.body.isHidden) {
            return res.status(403).json({ success: false, message: 'Vérifiez votre profil avant de pouvoir mettre votre recherche en pause.' });
        }

        user.isHidden = !!req.body.isHidden;
        await user.save();
        if (!user.isHidden) announce(user._id); // only if it wasn't yet

        res.status(200).json({ success: true, isHidden: user.isHidden });
    } catch (err) {
        res.status(422).json({
            success: false,
            message: 'Error updating visibility',
            error: process.env.NODE_ENV === 'production' ? undefined : err.message
        });
    }
};

const toggleMatchAlerts = async (req, res) => {
    try {
        if (req.user._id.toString() !== req.params.id) {
            return res.status(403).json({ message: 'Not authorized to update this account' });
        }
        const enabled = !!req.body.enabled;
        await UserModel.updateOne({ _id: req.user._id }, { $set: { matchAlerts: enabled } });
        res.status(200).json({ enabled });
    } catch (err) {
        console.error('Error updating match alerts:', err);
        res.status(500).json({ message: 'Une erreur est survenue.' });
    }
};

const getUserById = async (req, res) => {
    try {
        // -password alone left resetKey/resetTimeout in the response — any
        // logged-in viewer of ANY user's profile (no ownership check on this
        // route) could read their live password-reset token straight out of
        // the JSON and use it with /reset-password for a full takeover,
        // after just triggering /forgot-password for that email themselves.
        const isSelf = req.user._id.toString() === req.params.id;
        const user = await UserModel.findById(req.params.id)
            .select(isSelf ? '-password -resetKey -resetTimeout -tokenVersion -__v' : PUBLIC_FIELDS)
            .lean();

        if (!user) {
            return res.status(404).send({ message: 'User not found' });
        }

        user.photo = isSelf ? photoUrl(user.photo) : photoUrlFor(req.user, user.photo);

        // Find Room by User ID
        // The house of someone banned or suspended is hidden with them.
        const { isBanned, suspendedUntil } = await UserModel.findById(req.params.id).select('isBanned suspendedUntil').lean() ?? {};
        const hideRooms = !isSelf && isBlocked({ isBanned, suspendedUntil });

        const room = hideRooms ? null : await RoomModel.findOne({ user_id: req.params.id })
                                    .select('type etat region ville price user_id nombreDeColocation currentOccupants')
                                    .lean();




        const archivedRooms = hideRooms ? [] : await RoomModel.find({ user_id: null, lastOwner: req.params.id })  //new
        .select('type region ville price nombreDeColocation currentOccupants')                    //new
        .lean();                                                                                 //new


        // Is this person already someone else's occupant (binôme)? Relevant
        // only when viewing your own profile — it's what gates whether
        // "Ajouter un logement" makes sense (a second household would be
        // meaningless while you're already housed as a binôme).
        let binomeOwner = null;
        let roomPlace = room ? placeOf(room) : null;
        if (isSelf && !room) {
            const occupiedRoom = await RoomModel.findOne({ occupants: req.params.id })
                .populate({ path: 'user_id', select: 'firstname lastname' })
                .lean();
            if (occupiedRoom?.user_id) {
                roomPlace = placeOf(occupiedRoom);
                binomeOwner = {
                    firstname: occupiedRoom.user_id.firstname,
                    lastname: occupiedRoom.user_id.lastname
                };
            }
        }

        user.room = room || null; // Add the room data to the user object
         user.archivedRooms = archivedRooms;                                                   //new
        user.binomeOwner = binomeOwner;
        user.roomPlace = roomPlace;

        res.status(200).json({
            success: true,
            data: user
        });
    } catch (err) {
        if (err.name === 'CastError') {
            return res.status(400).json({
                success: false,
                message: 'Invalid user ID format'
            });
        }
        res.status(500).json({
            success: false,
            message: 'Server error',
            error: process.env.NODE_ENV === 'production' ? undefined : err.message
        });
    }
};


const filterUser = async (req, res) => {
  try {
    const houses = await loadHousesByPerson();
    const query = buildSearch(req.body, houses);

    if (req.body.gender) {
      query.gender = String(req.body.gender);
    } else {
      const currentUser = await UserModel.findById(req.user._id).select('gender').lean();
      if (currentUser) query.gender = currentUser.gender;
    }

    const people = await findPeople(query, req.user, houses);
    const filteredUsers = people.filter((person) => String(person._id) !== String(req.user._id));

    res.status(200).json(filteredUsers);
  } catch (error) {
    console.error("Error filtering users:", error);
    res.status(500).json({ error: "An error occurred while filtering users." });
  }
};  
  



const deleteUser = async (req, res) => {
    try {
        // This route had no auth check at all before — anyone could delete
        // any account by guessing/enumerating an id. Only the account owner
        // or an admin may delete it now.
        if (req.user._id.toString() !== req.params.id && req.user.role !== 'admin') {
            return res.status(403).send({ message: 'Not authorized to delete this account' });
        }

        const user = await UserModel.findByIdAndDelete(req.params.id);
        if (!user) {
            return res.status(404).send({ message: 'User not found' });
        }

        deleteUploadedFile(user.photo);
        await endColocationsOf(user._id);

        res.send({ message: 'User deleted successfully' });
    } catch (err) {
        // Was `res.send(err)` — the raw Error/CastError object, inconsistent
        // with every other catch block's sanitized-in-production pattern.
        res.status(422).send({
            message: 'Error deleting user',
            error: process.env.NODE_ENV === 'production' ? undefined : err.message
        });
    }
}


module.exports = { getAll, updateUser, deleteUser, filterUser, getUserById, toggleVisibility, toggleMatchAlerts }