const { isValidObjectId } = require('mongoose');
const UserModel = require('../models/User.model');

// More than anyone needs; only there so a list can't grow without end.
const MAX_FAVORITES = 500;

// Everything here is about the logged-in user's own list: nobody else can read
// it, and the person added is not told.
const favoritesOf = async (userId) => {
    const user = await UserModel.findById(userId).select('favorites').lean();
    return (user?.favorites ?? []).map(String);
};

const handle = (action) => async (req, res) => {
    try {
        await action(req, res);
    } catch (error) {
        console.error('Error with favorites:', error);
        res.status(500).json({ message: 'Une erreur est survenue. Réessayez.' });
    }
};

// Adding must not look like activity on the profile (updatedAt).
const update = (filter, change) => UserModel.updateOne(filter, change, { timestamps: false });
const canBeFavorite = (ids, userId) =>
    UserModel.find({ _id: { $in: ids, $ne: userId }, role: { $ne: 'admin' } }).distinct('_id');

exports.list = handle(async (req, res) => {
    res.json({ ids: await favoritesOf(req.user._id) });
});

exports.add = handle(async (req, res) => {
    const { id } = req.params;
    if (!isValidObjectId(id) || !(await canBeFavorite([id], req.user._id)).length) {
        return res.status(404).json({ message: "Ce profil n'existe plus." });
    }
    await update({ _id: req.user._id, [`favorites.${MAX_FAVORITES - 1}`]: { $exists: false } }, { $addToSet: { favorites: id } });
    const ids = await favoritesOf(req.user._id);
    if (!ids.includes(id)) {
        return res.status(400).json({ message: `Vous avez déjà ${MAX_FAVORITES} favoris. Retirez-en un pour en ajouter.` });
    }
    res.json({ ids });
});

exports.remove = handle(async (req, res) => {
    const { id } = req.params;
    if (isValidObjectId(id)) await update({ _id: req.user._id }, { $pull: { favorites: id } });
    res.json({ ids: await favoritesOf(req.user._id) });
});

// Favorites used to be kept in the browser only: the site sends them once.
exports.importFromBrowser = handle(async (req, res) => {
    const sent = Array.isArray(req.body.ids) ? req.body.ids : [];
    const ids = sent.filter((id) => typeof id === 'string' && isValidObjectId(id)).slice(0, MAX_FAVORITES);
    const current = await favoritesOf(req.user._id);
    const added = (await canBeFavorite(ids, req.user._id)).slice(0, Math.max(MAX_FAVORITES - current.length, 0));
    if (added.length) await update({ _id: req.user._id }, { $addToSet: { favorites: { $each: added } } });
    res.json({ ids: await favoritesOf(req.user._id) });
});

// A deleted account leaves everyone's list.
exports.forgetPerson = (userId) =>
    UserModel.updateMany({ favorites: userId }, { $pull: { favorites: userId } }, { timestamps: false });
