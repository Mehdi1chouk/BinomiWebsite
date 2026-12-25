const UserModel = require('../models/User.model');
const LivenessTicketModel = require('../models/LivenessTicket.model');
const PendingPhotoModel = require('../models/PendingPhoto.model');
const { deleteUploadedFile } = require('../utils/deleteUploadedFile');
const { convertInterests } = require('../utils/convertInterests');
const { announce } = require('../utils/matchAlerts');
const axios = require('axios');
const crypto = require('crypto');
const FormData = require('form-data');
const fs = require('fs');
const path = require('path');

const TICKET_SECONDS = 120;

// The side is the side of the SCREEN where the page shows an arrow, not the
// user's own left or right (some cameras mirror the picture, some don't).
const TURNS = ['turn-left', 'turn-right'];
const MOVES = [...TURNS, 'tilt-left', 'tilt-right'];

// Two different moves in random order, at least one of them a turn: rotating
// a still photo looks just like a tilt, so tilts alone would prove nothing.
const pickMoves = () => {
  const turn = TURNS[crypto.randomInt(TURNS.length)];
  const others = MOVES.filter((move) => move !== turn);
  const other = others[crypto.randomInt(others.length)];
  return crypto.randomInt(2) ? [turn, other] : [other, turn];
};

const findPendingPhoto = (userId) => PendingPhotoModel.findOne({ user: userId, expiresAt: { $gt: new Date() } });
const NEW_PHOTO_EXPIRED = {
  error: 'new_photo_expired',
  message: 'Votre nouvelle photo n\'est plus disponible. Fermez cette fenêtre et choisissez-la de nouveau.',
};

// Step 1 of a verification: the server, not the browser, chooses the moves.
exports.startChallenge = async (req, res) => {
  try {
    // The test is about the current photo, or about the new one a verified
    // user wants to use instead (see updateUser in user.Controller.js).
    const pending = req.body.newPhoto === true ? await findPendingPhoto(req.user._id).select('version') : null;
    if (req.body.newPhoto === true && !pending) {
      return res.status(410).json(NEW_PHOTO_EXPIRED);
    }

    const challenge = {
      newPhoto: pending ? pending.version : null,
      ticket: crypto.randomUUID(),
      moves: pickMoves(),
      expiresAt: new Date(Date.now() + TICKET_SECONDS * 1000),
    };
    const save = () => LivenessTicketModel.updateOne({ user: req.user._id }, { $set: challenge }, { upsert: true });
    // Two simultaneous first requests can both try to insert; the one that
    // loses finds the other's ticket on its second try and replaces it.
    await save().catch((error) => {
      if (error.code === 11000) return save();
      throw error;
    });

    res.status(201).json({ ticket: challenge.ticket, moves: challenge.moves, expiresInSeconds: TICKET_SECONDS });
  } catch (error) {
    console.error('Liveness challenge error:', error.message);
    res.status(500).json({ message: 'Impossible de démarrer le test. Réessayez.' });
  }
};

// Step 2: the photos taken during the test (front view, then one per move, in
// order). The face AI checks the moves really happened and that the person is
// the one on the profile photo — nothing the browser claims is trusted.
exports.verifyFace = async (req, res) => {
  try {
    // Must be a string: form fields named ticket[$ne] arrive as objects.
    const ticket = typeof req.body.ticket === 'string' ? req.body.ticket : '';

    // Finding and deleting in one operation is what makes a ticket single-use,
    // even if the same one is sent twice at the same instant.
    const challenge = ticket && await LivenessTicketModel.findOneAndDelete({
      user: req.user._id,
      ticket,
      expiresAt: { $gt: new Date() },
    });
    if (!challenge) {
      return res.status(410).json({ error: 'ticket_expired', message: 'Le test a expiré. Merci de recommencer.' });
    }

    const photos = req.files || [];
    if (photos.length !== challenge.moves.length + 1) {
      return res.status(400).json({ error: 'missing_photos', message: 'Il manque des photos. Merci de recommencer le test.' });
    }

    const user = await UserModel.findById(req.user._id).select('photo');
    if (!user) {
      return res.status(404).json({ message: 'Utilisateur introuvable' });
    }

    const pending = challenge.newPhoto ? await findPendingPhoto(user._id) : null;
    if (challenge.newPhoto && pending?.version !== challenge.newPhoto) {
      return res.status(410).json(NEW_PHOTO_EXPIRED);
    }
    const testedPhoto = pending ? pending.image : await fs.promises.readFile(path.join(__dirname, '../', user.photo));

    const form = new FormData();
    form.append('moves', challenge.moves.join(','));
    form.append('anchor', testedPhoto, { filename: 'anchor.jpg' });
    photos.forEach((photo, i) => form.append('photos', photo.buffer, { filename: `photo${i}.jpg` }));

    // See utils/checkProfilePhoto.js for why this reads FLASK_API_URL
    // instead of hardcoding the loopback address.
    const { data } = await axios.post(`${process.env.FLASK_API_URL || 'http://127.0.0.1:5000'}/verify-liveness`, form, {
      headers: form.getHeaders(),
      timeout: 60000,
    });

    if (!data.match) {
      // Kept in the server log for tuning the threshold; not sent to the
      // browser, where it would tell a cheater how close they got.
      console.warn(`Liveness: face does not match the profile photo (similarity ${data.similarity})`);
      return res.status(200).json({ match: false, isVerified: !!req.user.isVerified });
    }

    let newPhotoPath = null;
    if (pending) {
      newPhotoPath = path.join('UsersImages', `${crypto.randomUUID()}.jpg`);
      await fs.promises.writeFile(path.join(__dirname, '../', newPhotoPath), pending.image);
    }

    // Only if the profile photo is still the one just checked: otherwise
    // changing it during the check would put the badge on an unchecked photo.
    const { matchedCount } = await UserModel.updateOne({ _id: user._id, photo: user.photo }, {
      $set: { isVerified: true, ...(newPhotoPath && { photo: newPhotoPath }) }
    });
    if (!matchedCount) {
      deleteUploadedFile(newPhotoPath);
      return res.status(409).json({ error: 'photo_changed', message: 'Votre photo de profil a changé pendant le test. Merci de recommencer.' });
    }
    if (pending) {
      deleteUploadedFile(user.photo);
      await PendingPhotoModel.deleteOne({ _id: pending._id, version: pending.version });
    }
    await convertInterests(user._id);
    announce(user._id);
    res.status(200).json({ match: true, isVerified: true });
  } catch (error) {
    const { status, data } = error.response || {};
    if (status === 422) {
      return res.status(422).json({ error: data.error, photo: data.photo, message: data.message || 'Aucun visage détecté' });
    }
    if (status === 400) {
      return res.status(400).json({ error: 'invalid_photos', message: 'Photos invalides. Merci de recommencer le test.' });
    }
    console.error('Face verification error:', error.message);
    res.status(500).json({ message: 'Erreur lors de la vérification', error: process.env.NODE_ENV === 'production' ? undefined : error.message });
  }
};

// The user prefers to keep their current photo.
exports.discardNewPhoto = async (req, res) => {
  try {
    await PendingPhotoModel.deleteOne({ user: req.user._id });
    res.status(200).json({ success: true });
  } catch (error) {
    console.error('Error discarding new photo:', error.message);
    res.status(500).json({ message: 'Une erreur est survenue.' });
  }
};
