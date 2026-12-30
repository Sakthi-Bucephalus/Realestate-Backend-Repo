const fs = require('fs');
const path = require('path');
const crypto = require('crypto');

const SUBSCRIPTION_UPLOAD_ROOT = path.resolve(__dirname, '../../uploads/subscription');
const QR_UPLOAD_DIR = path.join(SUBSCRIPTION_UPLOAD_ROOT, 'qr');
const PROOF_UPLOAD_DIR = path.join(SUBSCRIPTION_UPLOAD_ROOT, 'proofs');

const ALLOWED_IMAGE_MIMES = new Set(['image/png', 'image/jpeg', 'image/jpg', 'image/webp']);
const MAX_QR_BYTES = 5 * 1024 * 1024; // 5 MB
const MAX_PROOF_BYTES = 8 * 1024 * 1024; // 8 MB

const detectMagicMime = (buffer) => {
  if (!Buffer.isBuffer(buffer) || buffer.length < 12) return null;
  // PNG: 89 50 4E 47 0D 0A 1A 0A
  if (
    buffer[0] === 0x89 &&
    buffer[1] === 0x50 &&
    buffer[2] === 0x4e &&
    buffer[3] === 0x47
  ) {
    return 'image/png';
  }
  // JPEG: FF D8 FF
  if (buffer[0] === 0xff && buffer[1] === 0xd8 && buffer[2] === 0xff) {
    return 'image/jpeg';
  }
  // WEBP: RIFF....WEBP
  if (
    buffer.subarray(0, 4).toString('ascii') === 'RIFF' &&
    buffer.subarray(8, 12).toString('ascii') === 'WEBP'
  ) {
    return 'image/webp';
  }
  return null;
};

const extForMime = (mime) => {
  if (mime === 'image/png') return '.png';
  if (mime === 'image/jpeg' || mime === 'image/jpg') return '.jpg';
  if (mime === 'image/webp') return '.webp';
  return '.png';
};

/**
 * Decode a base64 data URI or raw base64 payload safely into { buffer, mimeType }.
 */
const decodeBase64Image = (dataUrlOrBase64, declaredMime = '') => {
  if (!dataUrlOrBase64 || typeof dataUrlOrBase64 !== 'string') {
    const err = new Error('Image data is required.');
    err.statusCode = 400;
    throw err;
  }

  let mimeType = String(declaredMime || '').toLowerCase().trim();
  let base64Str = dataUrlOrBase64.trim();

  const dataUriMatch = /^data:([^;]+);base64,(.+)$/i.exec(base64Str);
  if (dataUriMatch) {
    mimeType = dataUriMatch[1].toLowerCase().trim();
    base64Str = dataUriMatch[2];
  }

  const buffer = Buffer.from(base64Str, 'base64');
  if (!buffer || buffer.length === 0) {
    const err = new Error('Uploaded image file is empty.');
    err.statusCode = 400;
    throw err;
  }

  return { buffer, declaredMime: mimeType };
};

/**
 * Validate magic bytes + MIME + size, then write file safely inside targetDir.
 */
const validateAndStoreImageBuffer = async ({
  buffer,
  declaredMime = '',
  targetDir,
  publicPrefix,
  maxBytes = MAX_QR_BYTES,
  filePrefix = 'img',
}) => {
  if (!Buffer.isBuffer(buffer) || buffer.length === 0) {
    const err = new Error('Uploaded image buffer is empty.');
    err.statusCode = 400;
    throw err;
  }

  if (buffer.length > maxBytes) {
    const err = new Error(`File size exceeds maximum allowed limit (${Math.round(maxBytes / (1024 * 1024))} MB).`);
    err.statusCode = 400;
    throw err;
  }

  const detectedMime = detectMagicMime(buffer);
  if (!detectedMime || !ALLOWED_IMAGE_MIMES.has(detectedMime)) {
    const err = new Error('Unsupported or invalid image file. Only PNG, JPG, JPEG, and WEBP images are allowed.');
    err.statusCode = 400;
    throw err;
  }

  const normalizedDeclared = String(declaredMime || '').toLowerCase().split(';')[0].trim();
  if (normalizedDeclared && !ALLOWED_IMAGE_MIMES.has(normalizedDeclared)) {
    const err = new Error('Unsupported image MIME type. Allowed: PNG, JPG, JPEG, WEBP.');
    err.statusCode = 400;
    throw err;
  }

  await fs.promises.mkdir(targetDir, { recursive: true });

  const safePrefix = String(filePrefix || 'file').replace(/[^a-zA-Z0-9_-]/g, '');
  const ext = extForMime(detectedMime);
  const fileName = `${safePrefix}-${Date.now()}-${crypto.randomBytes(5).toString('hex')}${ext}`;
  const fullPath = path.resolve(targetDir, path.basename(fileName));

  // Prevent path traversal outside targetDir
  if (!fullPath.startsWith(path.resolve(targetDir) + path.sep)) {
    const err = new Error('Invalid file storage path.');
    err.statusCode = 400;
    throw err;
  }

  await fs.promises.writeFile(fullPath, buffer);

  // Confirm file exists and is non-empty
  const stat = await fs.promises.stat(fullPath);
  if (!stat.isFile() || stat.size === 0) {
    const err = new Error('Failed to verify stored image file on disk.');
    err.statusCode = 500;
    throw err;
  }

  const relativePath = `${publicPrefix.replace(/\/+$/, '')}/${fileName}`;
  return {
    fileName,
    relativePath,
    fullPath,
    mimeType: detectedMime,
    fileSize: stat.size,
  };
};

const saveQrCodeImage = async ({ buffer, declaredMime = '' }) => {
  return validateAndStoreImageBuffer({
    buffer,
    declaredMime,
    targetDir: QR_UPLOAD_DIR,
    publicPrefix: '/uploads/subscription/qr',
    maxBytes: MAX_QR_BYTES,
    filePrefix: 'levora-payment-qr',
  });
};

const savePaymentProofImage = async ({ buffer, declaredMime = '', organizationId = '' }) => {
  const safeOrg = String(organizationId || 'org').replace(/[^a-zA-Z0-9_-]/g, '').slice(0, 24);
  return validateAndStoreImageBuffer({
    buffer,
    declaredMime,
    targetDir: PROOF_UPLOAD_DIR,
    publicPrefix: '/uploads/subscription/proofs',
    maxBytes: MAX_PROOF_BYTES,
    filePrefix: `proof-${safeOrg}`,
  });
};

/**
 * Safely delete an old QR file ONLY if it resolves inside QR_UPLOAD_DIR.
 */
const removeOldQrFileSafely = async (oldRelativePath) => {
  if (!oldRelativePath || typeof oldRelativePath !== 'string') return;
  if (!oldRelativePath.startsWith('/uploads/subscription/qr/')) return;

  const fileName = path.basename(oldRelativePath);
  if (!fileName || fileName === '.' || fileName === '..') return;

  const candidate = path.resolve(QR_UPLOAD_DIR, fileName);
  if (!candidate.startsWith(path.resolve(QR_UPLOAD_DIR) + path.sep)) return;

  try {
    await fs.promises.unlink(candidate);
  } catch (err) {
    if (err.code !== 'ENOENT') {
      console.warn('[UploadService] Could not remove old QR file:', err.message);
    }
  }
};

module.exports = {
  SUBSCRIPTION_UPLOAD_ROOT,
  QR_UPLOAD_DIR,
  PROOF_UPLOAD_DIR,
  ALLOWED_IMAGE_MIMES,
  MAX_QR_BYTES,
  MAX_PROOF_BYTES,
  detectMagicMime,
  decodeBase64Image,
  saveQrCodeImage,
  savePaymentProofImage,
  removeOldQrFileSafely,
};
