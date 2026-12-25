const UserModel = require('../models/User.model');

const REFRESH_MS = 10 * 60 * 1000;
const MAX_ANSWERS = 6;
let known = { at: 0, places: [] };

// "I.S.G  Sousse" and "isg sousse" are the same place.
const simplify = (value) => value
    .normalize('NFD').replace(/[\u0300-\u036f]/g, '')
    .toLowerCase().replace(/\./g, '').replace(/[^a-z0-9\u0600-\u06ff]+/g, ' ').trim();

// Only what two people wrote at least: hides typing mistakes and anything
// that would point to one person (this list is open to visitors signing up).
const loadPlaces = async () => {
    const rows = await UserModel.aggregate([
        { $match: { role: { $ne: 'admin' }, isBanned: { $ne: true } } },
        { $group: { _id: '$workplace', count: { $sum: 1 } } },
        { $sort: { count: -1, _id: 1 } }
    ]);
    const places = new Map();
    for (const { _id, count } of rows) {
        const key = simplify(String(_id ?? ''));
        if (!key) continue;
        const place = places.get(key);
        // The first one is the spelling most people use.
        if (place) place.count += count;
        else places.set(key, { key, name: String(_id).trim().slice(0, 80), count });
    }
    return [...places.values()].filter(({ count }) => count >= 2).sort((a, b) => b.count - a.count);
};

const suggestWorkplaces = async (req, res) => {
    try {
        const typed = simplify(typeof req.query.q === 'string' ? req.query.q.slice(0, 80) : '');
        if (typed.length < 2) return res.status(200).json({ data: [] });

        if (Date.now() - known.at > REFRESH_MS) {
            known = { at: Date.now(), places: await loadPlaces() };
        }
        const data = known.places.filter(({ key }) => key.includes(typed)).slice(0, MAX_ANSWERS).map(({ name }) => name);
        res.status(200).json({ data });
    } catch (error) {
        console.error('Error suggesting workplaces:', error);
        res.status(500).json({ message: 'Une erreur est survenue.' });
    }
};

module.exports = { suggestWorkplaces };
