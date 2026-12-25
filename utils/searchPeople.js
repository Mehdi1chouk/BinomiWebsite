const RoomModel = require('../models/Room.model');
const { isGovernorate } = require('./governorates');
const { isBlocked } = require('./userAccess');

const SITUATIONS = { student: ['Etudiant'], worker: ['Employé', 'Freelance'] };

const text = (value) => (typeof value === 'string' ? value.trim() : '');
const number = (value) => (value === '' || value == null || Number.isNaN(Number(value)) ? null : Number(value));

const range = (min, max) => {
    const limits = {};
    if (number(min) !== null) limits.$gte = number(min);
    if (number(max) !== null) limits.$lte = number(max);
    return Object.keys(limits).length ? limits : null;
};

// The search has two kinds of answers:
// - people who live in a house with a free place: the house decides (where it
//   is, its rent, when it is free), whatever their own profile says;
// - people without a house: where they want to live and their own budget.
const buildSearch = async (criteria) => {
    const query = {};

    if (isGovernorate(criteria.origin)) query.governorate = criteria.origin;
    if (SITUATIONS[criteria.situation]) query.profession = { $in: SITUATIONS[criteria.situation] };
    const age = range(criteria.ageMin, criteria.ageMax);
    if (age) query.age = age;

    const place = isGovernorate(criteria.place) ? criteria.place : null;
    const placeCity = place ? text(criteria.placeCity) : '';
    const budget = range(criteria.budgetMin, criteria.budgetMax);
    const moveIn = text(criteria.moveInDate) ? new Date(criteria.moveInDate) : null;

    const houseFits = (room) =>
        (!place || room.region === place) &&
        (!placeCity || room.ville === placeCity) &&
        (budget?.$gte === undefined || room.price >= budget.$gte) &&
        (budget?.$lte === undefined || room.price <= budget.$lte) &&
        // Free by that day.
        (!moveIn || Number.isNaN(moveIn.getTime()) || room.disponibilite <= moveIn);

    // user_id is unset once a house is archived.
    const rooms = await RoomModel.find({ user_id: { $ne: null } })
        .select('user_id occupants region ville price disponibilite')
        .populate('user_id', 'isBanned suspendedUntil')
        .lean();
    const housed = [];
    const inRightHouse = [];
    for (const room of rooms) {
        if (!room.user_id || isBlocked(room.user_id)) continue;
        const members = [room.user_id._id, ...room.occupants];
        housed.push(...members);
        if (houseFits(room)) inRightHouse.push(...members);
    }

    const withHouse = { _id: { $in: inRightHouse } };
    const withoutHouse = { _id: { $nin: housed }, $and: [] };
    if (place) withoutHouse.targetGovernorate = place;
    // No city given = anywhere in the governorate; no budget given = unknown.
    if (placeCity) withoutHouse.$and.push({ targetCity: { $in: [placeCity, '', null] } });
    if (budget) withoutHouse.$and.push({ $or: [{ budget }, { budget: null }] });
    if (!withoutHouse.$and.length) delete withoutHouse.$and;

    if (criteria.searchType === 'coloc') query.$or = [withoutHouse];
    else if (criteria.searchType === 'coloc-avec-chambre') query.$or = [withHouse];
    else query.$or = [withHouse, withoutHouse];
    return query;
};

module.exports = { buildSearch };
