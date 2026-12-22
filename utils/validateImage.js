const sharp = require('sharp');
const fs = require('fs');

// Accepted formats, with the largest picture allowed for each, in megapixels.
// A tiny file can hold a gigantic picture: opening a 4 KB AVIF of 225
// megapixels took 3.9 GB of memory (the container has 512 MB). Measured for
// one photo: 50-megapixel JPEG, PNG or WebP stay under 260 MB, while AVIF
// needs ~350 MB for 16 megapixels. 51 covers 48 and 50-megapixel phones.
// Everything else is refused, notably SVG, which can contain code.
const MAX_MEGAPIXELS = { jpeg: 51, png: 51, webp: 51, avif: 12 };

const BAD_FORMAT = 'Photo illisible ou format non accepté. Utilisez une photo JPG ou PNG.';

// multer saves whatever bytes arrive to disk under UsersImages/RoomImages,
// and those folders are served back to any visitor. Reads the file's real
// content (never its name or the Content-Type sent by the client), and only
// its header, so nothing big is opened before the size is known.
// Returns the reason for refusing the photo, or null if it is fine.
const photoProblem = async (filePath) => {
  let metadata;
  try {
    metadata = await sharp(filePath, { limitInputPixels: false }).metadata();
  } catch {
    return BAD_FORMAT;
  }
  // sharp calls the whole family "heif"; only the AV1 kind is AVIF.
  const format = metadata.format === 'heif' && metadata.compression === 'av1' ? 'avif' : metadata.format;
  const max = MAX_MEGAPIXELS[format];
  if (!max || !metadata.width || !metadata.height) return BAD_FORMAT;
  if (metadata.width * metadata.height > max * 1_000_000) {
    return `Photo trop grande (maximum ${max} mégapixels${format === 'avif' ? ' en AVIF' : ''}). Utilisez une photo plus petite.`;
  }
  return null;
};

// Same, and deletes the refused file so it never lingers on disk.
const rejectBadPhoto = async (filePath) => {
  const problem = await photoProblem(filePath);
  if (problem) fs.unlink(filePath, () => {});
  return problem;
};

module.exports = { photoProblem, rejectBadPhoto };
