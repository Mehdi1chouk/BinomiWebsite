const ChatModel = require('../models/Chat.model');

// Everyone sees a circle the house is in; only some see the exact point.
// The circle is centred on a shifted point, so its centre isn't the house,
// and the exact one never leaves the server for the others.
const MAX_SHIFT_METERS = 200; // the pages draw a circle of 300 m
const METERS_PER_DEGREE = 111320;
const TUNISIA = { south: 30.1, north: 37.7, west: 7.4, east: 11.8 };

const randomShift = (lat) => {
    const angle = Math.random() * 2 * Math.PI;
    // Never close to 0: the centre must not be the house by chance.
    const meters = MAX_SHIFT_METERS * (0.4 + 0.6 * Math.random());
    return {
        shiftLat: (meters * Math.sin(angle)) / METERS_PER_DEGREE,
        shiftLng: (meters * Math.cos(angle)) / (METERS_PER_DEGREE * Math.cos((lat * Math.PI) / 180))
    };
};

/**
 * Reads the "position" form field: {"lat":…,"lng":…,"shared":…}, or null to
 * remove it. Returns undefined when nothing must change, false when invalid.
 */
const readPosition = (field, current) => {
    if (field === undefined || field === '') return undefined;
    let sent;
    try {
        sent = JSON.parse(field);
    } catch {
        return false;
    }
    if (sent === null) return null;
    const { lat, lng, shared } = sent;
    if (!Number.isFinite(lat) || !Number.isFinite(lng)) return false;
    if (lat < TUNISIA.south || lat > TUNISIA.north || lng < TUNISIA.west || lng > TUNISIA.east) return false;
    // The same shift for good: new ones at each change would give the house
    // away to anyone averaging them.
    const { shiftLat, shiftLng } = current ?? randomShift(lat);
    return { lat, lng, shared: shared === true, shiftLat, shiftLng };
};

// The owner wrote to them: when accepting their request, or later.
const wasAcceptedBy = async (ownerId, viewerId) =>
    !!ownerId && !!(await ChatModel.exists({ sender: ownerId, receiver: viewerId }));

/** What this viewer may know of it. */
const positionFor = async (position, { viewerId, ownerId, livesHere }) => {
    if (!position) return null;
    const { lat, lng, shared, shiftLat, shiftLng } = position;
    const isOwner = String(ownerId) === String(viewerId);
    if (isOwner) return { lat, lng, exact: true, shared: !!shared };
    if (livesHere || (shared && (await wasAcceptedBy(ownerId, viewerId)))) return { lat, lng, exact: true };
    return { lat: +(lat + shiftLat).toFixed(4), lng: +(lng + shiftLng).toFixed(4), exact: false };
};

module.exports = { readPosition, positionFor };
