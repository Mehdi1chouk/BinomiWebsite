const axios = require('axios');
const FormData = require('form-data');
const { readForFaceAi } = require('./compressImage');
const { photoProblem } = require('./validateImage');

// Everything a profile photo must pass, at sign-up and at every change: an
// accepted file, a real photo (CLIP) and exactly one face (MTCNN). Returns the
// reason to show the user, or null if the photo is fine. Throws if the face AI
// can't be reached.
const checkProfilePhoto = async (filePath) => {
    const problem = await photoProblem(filePath);
    if (problem) return problem;

    const form = new FormData();
    form.append('image', await readForFaceAi(filePath), { filename: 'photo.jpg' });

    // Not hardcoded 127.0.0.1: that only ever reaches this same container
    // once Node and Flask run as separate Docker services — FLASK_API_URL
    // (e.g. http://flask-api:5000) is what actually resolves to the Flask
    // container. Falls back to loopback for local dev without Docker.
    let response;
    try {
        response = await axios.post(`${process.env.FLASK_API_URL || 'http://127.0.0.1:5000'}/predict`, form, {
            headers: form.getHeaders(),
        });
    } catch (err) {
        // 422 = no face, or several. 400 = the face AI couldn't open the
        // file. Both are photo problems the user can solve.
        if (err.response?.status === 422) return err.response.data.message || 'Photo refusée.';
        if (err.response?.status === 400) return 'Impossible de lire cette photo. Essayez avec une photo JPG ou PNG.';
        throw err;
    }

    if (response.data.prediction !== 'a real human') {
        return 'Cette image ne semble pas être une vraie photo de vous. Choisissez une photo nette où l\'on voit bien votre visage (pas de dessin, d\'avatar ni de filtre).';
    }
    return null;
};

module.exports = { checkProfilePhoto };
