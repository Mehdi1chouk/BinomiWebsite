const crypto = require('crypto');
const UserModel = require('../models/User.model');
const { API_BASE_URL } = require('./apiBaseUrl');

// Profile photos are public files, so blurring them in the page would not hide
// anything: the real address would still be in the data. Unverified visitors
// get another address instead, where the file name is encrypted. The same photo
// always gives the same address, so browsers can keep it in cache.
const key = (purpose) => crypto.createHash('sha256').update(`${purpose}:${process.env.SECRET}`).digest();

const hidePath = (photo) => {
    const iv = crypto.createHmac('sha256', key('blurred-photo-iv')).update(photo).digest().subarray(0, 12);
    const cipher = crypto.createCipheriv('aes-256-gcm', key('blurred-photo'), iv);
    const encrypted = Buffer.concat([cipher.update(photo, 'utf8'), cipher.final()]);
    return Buffer.concat([iv, cipher.getAuthTag(), encrypted]).toString('base64url');
};

// Throws if the token was not made by hidePath.
const revealPath = (token) => {
    const data = Buffer.from(token, 'base64url');
    const decipher = crypto.createDecipheriv('aes-256-gcm', key('blurred-photo'), data.subarray(0, 12), { authTagLength: 16 });
    decipher.setAuthTag(data.subarray(12, 28));
    return Buffer.concat([decipher.update(data.subarray(28)), decipher.final()]).toString('utf8');
};

const photoUrl = (photo) => (photo ? `${API_BASE_URL}/${photo.replace(/\\/g, '/')}` : null);
const blurredPhotoUrl = (photo) => (photo ? `${API_BASE_URL}/blurred-photos/${hidePath(photo.replace(/\\/g, '/'))}` : null);

// Someone else's photo, as this viewer (req.user) may see it.
const photoUrlFor = (viewer, photo) =>
    (viewer?.isVerified || viewer?.role === 'admin' ? photoUrl(photo) : blurredPhotoUrl(photo));

// Same, when only the viewer's id is known (live notifications).
const photoUrlForUser = async (viewerId, photo) =>
    photoUrlFor(await UserModel.findById(viewerId).select('isVerified role').lean(), photo);

module.exports = { photoUrl, photoUrlFor, photoUrlForUser, revealPath };
