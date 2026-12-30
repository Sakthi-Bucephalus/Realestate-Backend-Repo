const crypto = require('crypto');
const cloudinary = require('cloudinary').v2;
const {
  ALLOWED_IMAGE_MIMES,
  detectMagicMime,
  decodeBase64Image,
} = require('./uploadService');

const PROFILE_IMAGES_FOLDER = 'levoralead/profile-images';
const MAX_PROFILE_IMAGE_BYTES = 5 * 1024 * 1024; // 5 MB

/**
 * Returns whether all required Cloudinary credentials are present in environment variables.
 */
const isCloudinaryConfigured = () => {
  return Boolean(
    process.env.CLOUDINARY_CLOUD_NAME &&
      process.env.CLOUDINARY_API_KEY &&
      process.env.CLOUDINARY_API_SECRET
  );
};

/**
 * Applies Cloudinary credentials from process.env on the SDK instance.
 * Never returns or logs secrets.
 */
const ensureCloudinaryConfigured = () => {
  if (!isCloudinaryConfigured()) {
    const err = new Error(
      'Profile image storage is not configured on the server. Please configure Cloudinary environment variables.'
    );
    err.statusCode = 503;
    throw err;
  }

  cloudinary.config({
    cloud_name: process.env.CLOUDINARY_CLOUD_NAME.trim(),
    api_key: process.env.CLOUDINARY_API_KEY.trim(),
    api_secret: process.env.CLOUDINARY_API_SECRET.trim(),
    secure: true,
  });

  return cloudinary;
};

/**
 * Validates image buffer magic bytes, declared MIME type, and file size (JPG/JPEG/PNG/WEBP, max 5MB).
 */
const validateProfileImageBuffer = ({ buffer, declaredMime = '' }) => {
  if (!Buffer.isBuffer(buffer) || buffer.length === 0) {
    const err = new Error('Profile image file is empty.');
    err.statusCode = 400;
    throw err;
  }

  if (buffer.length > MAX_PROFILE_IMAGE_BYTES) {
    const err = new Error('Profile image must be 5 MB or smaller.');
    err.statusCode = 400;
    throw err;
  }

  const normalizedDeclared = String(declaredMime || '').toLowerCase().split(';')[0].trim();
  if (normalizedDeclared && !ALLOWED_IMAGE_MIMES.has(normalizedDeclared)) {
    const err = new Error('Unsupported image format. Allowed formats: JPG, JPEG, PNG, WEBP.');
    err.statusCode = 400;
    throw err;
  }

  const detectedMime = detectMagicMime(buffer);
  if (!detectedMime || !ALLOWED_IMAGE_MIMES.has(detectedMime)) {
    const err = new Error('Invalid or unsupported image file. Allowed formats: JPG, JPEG, PNG, WEBP.');
    err.statusCode = 400;
    throw err;
  }

  return detectedMime;
};

/**
 * Uploads a validated profile image buffer to Cloudinary under levoralead/profile-images/.
 */
const uploadProfileImageBuffer = async ({
  buffer,
  declaredMime = '',
  ownerScope = 'user',
  entityId = '',
}) => {
  validateProfileImageBuffer({ buffer, declaredMime });
  const sdk = ensureCloudinaryConfigured();

  const safeScope = String(ownerScope || 'user').replace(/[^a-zA-Z0-9_-]/g, '').slice(0, 24) || 'user';
  const safeId = String(entityId || 'anon').replace(/[^a-zA-Z0-9_-]/g, '').slice(0, 32) || 'anon';
  const publicIdSuffix = `${safeScope}-${safeId}-${Date.now()}-${crypto.randomBytes(4).toString('hex')}`;

  return new Promise((resolve, reject) => {
    const uploadStream = sdk.uploader.upload_stream(
      {
        folder: PROFILE_IMAGES_FOLDER,
        public_id: publicIdSuffix,
        resource_type: 'image',
        overwrite: false,
        unique_filename: false,
        transformation: [
          { width: 512, height: 512, crop: 'limit', quality: 'auto', fetch_format: 'auto' },
        ],
      },
      (error, result) => {
        if (error || !result?.secure_url || !result?.public_id) {
          const uploadErr = new Error(
            error?.message ? `Cloudinary upload failed: ${error.message}` : 'Cloudinary upload failed.'
          );
          uploadErr.statusCode = 502;
          return reject(uploadErr);
        }
        return resolve({
          secureUrl: result.secure_url,
          publicId: result.public_id,
          format: result.format || '',
          bytes: result.bytes || buffer.length,
        });
      }
    );

    uploadStream.end(buffer);
  });
};

/**
 * Safely deletes a previously stored LevoraLead profile image from Cloudinary.
 */
const deleteCloudinaryProfileImageSafely = async (publicId) => {
  if (!publicId || typeof publicId !== 'string') return false;
  if (!publicId.startsWith(`${PROFILE_IMAGES_FOLDER}/`)) return false;
  if (!isCloudinaryConfigured()) return false;

  try {
    const sdk = ensureCloudinaryConfigured();
    await sdk.uploader.destroy(publicId, { resource_type: 'image', invalidate: true });
    return true;
  } catch (err) {
    console.warn('[CloudinaryService] Failed to delete previous profile image:', err.message);
    return false;
  }
};

/**
 * Atomically replaces a document's profile image:
 * 1. Validates and uploads new image first.
 * 2. Persists new secure_url & public_id on the Mongoose doc.
 * 3. Cleans up old image only after DB persistence succeeds (rolls back new upload if DB save fails).
 */
const replaceDocumentProfileImage = async ({
  doc,
  imageBase64,
  mimeType = '',
  ownerScope = 'user',
}) => {
  if (!doc) {
    const err = new Error('Target profile record not found.');
    err.statusCode = 404;
    throw err;
  }

  const { buffer, declaredMime } = decodeBase64Image(imageBase64, mimeType);
  const uploaded = await uploadProfileImageBuffer({
    buffer,
    declaredMime: declaredMime || mimeType,
    ownerScope,
    entityId: String(doc._id),
  });

  const previousPublicId = doc.avatarPublicId || '';
  const previousAvatar = doc.avatar || '';

  doc.avatar = uploaded.secureUrl;
  doc.avatarPublicId = uploaded.publicId;

  try {
    await doc.save();
  } catch (saveErr) {
    doc.avatar = previousAvatar;
    doc.avatarPublicId = previousPublicId;
    await deleteCloudinaryProfileImageSafely(uploaded.publicId);
    throw saveErr;
  }

  if (previousPublicId && previousPublicId !== uploaded.publicId) {
    await deleteCloudinaryProfileImageSafely(previousPublicId);
  }

  return {
    avatar: doc.avatar,
    avatarPublicId: doc.avatarPublicId,
  };
};

/**
 * Clears a document's profile image and removes the previous Cloudinary asset safely.
 */
const removeDocumentProfileImage = async (doc) => {
  if (!doc) {
    const err = new Error('Target profile record not found.');
    err.statusCode = 404;
    throw err;
  }

  const previousPublicId = doc.avatarPublicId || '';
  doc.avatar = '';
  doc.avatarPublicId = '';
  await doc.save();

  if (previousPublicId) {
    await deleteCloudinaryProfileImageSafely(previousPublicId);
  }

  return { avatar: '', avatarPublicId: '' };
};

module.exports = {
  PROFILE_IMAGES_FOLDER,
  MAX_PROFILE_IMAGE_BYTES,
  isCloudinaryConfigured,
  ensureCloudinaryConfigured,
  validateProfileImageBuffer,
  uploadProfileImageBuffer,
  deleteCloudinaryProfileImageSafely,
  replaceDocumentProfileImage,
  removeDocumentProfileImage,
};
