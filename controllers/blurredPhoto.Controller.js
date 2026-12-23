const path = require('path');
const sharp = require('sharp');
const { revealPath } = require('../utils/photoUrl');

// A few KB each, so the most recent ones stay in memory.
const MAX_KEPT = 500;
const kept = new Map();

// Shrunk to 14 pixels wide first: the face is really gone from the file, so
// nothing can sharpen it back.
const blur = async (photo) => {
    const tiny = await sharp(path.join(__dirname, '..', photo)).rotate().resize({ width: 14 }).png().toBuffer();
    return sharp(tiny).resize({ width: 420, kernel: 'cubic' }).blur(12).jpeg({ quality: 60 }).toBuffer();
};

const getBlurredPhoto = async (req, res) => {
    try {
        const photo = revealPath(req.params.token);
        if (!kept.has(photo)) {
            if (kept.size >= MAX_KEPT) kept.delete(kept.keys().next().value);
            kept.set(photo, blur(photo));
        }
        const image = await kept.get(photo).catch((error) => {
            kept.delete(photo);
            throw error;
        });
        res.set('Cache-Control', 'public, max-age=86400').type('jpeg').send(image);
    } catch {
        res.status(404).json({ message: 'Photo introuvable' });
    }
};

module.exports = { getBlurredPhoto };
