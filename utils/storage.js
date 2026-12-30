const crypto = require('crypto');
const fs = require('fs');
const path = require('path');
const { v2: cloudinary } = require('cloudinary');
const { AppError } = require('./AppError');

function cloudinaryUrl() {
  return (process.env.CLOUDINARY_URL || '').trim();
}

/** Cloudinary is used whenever CLOUDINARY_URL is configured; otherwise local disk fallback. */
function isCloudinaryEnabled() {
  return cloudinaryUrl().length > 0;
}

function cloudinaryFolder() {
  const folder = (process.env.CLOUDINARY_FOLDER || 'receipts-v1').trim().replace(/^\/+|\/+$/g, '');
  return folder || 'receipts-v1';
}

let configuredUrl = null;

function ensureCloudinaryConfig() {
  const url = cloudinaryUrl();
  if (!url) return false;
  if (configuredUrl !== url) {
    cloudinary.config({ cloudinary_url: url, secure: true });
    configuredUrl = url;
  }
  return true;
}

function uploadsDir() {
  return path.resolve(process.env.UPLOAD_DIR || path.join(__dirname, '..', 'uploads'));
}

/**
 * Deterministic Cloudinary public id per business + media kind, e.g.
 *   receipts-v1/business/<businessId>/logo
 * Re-uploading overwrites & invalidates the CDN asset; deleting destroys it.
 */
function businessMediaPublicId(businessId, kind) {
  return `${cloudinaryFolder()}/business/${String(businessId)}/${kind}`;
}

function removeLocalUpload(url) {
  if (typeof url !== 'string' || !url.startsWith('/uploads/')) return;
  const file = path.basename(url);
  if (!file || file.includes('..')) return;
  try {
    fs.unlinkSync(path.join(uploadsDir(), file));
  } catch (err) {
    /* best effort */
  }
}

/**
 * Persist a processed business image (logo, stamp/signature).
 * - Cloudinary configured → uploads WebP buffer to CLOUDINARY_FOLDER/business/<id>/<kind>
 * - Not configured (local dev/tests) → writes to local uploads/ and returns /uploads/<uuid>.webp
 */
function errText(err) {
  return (err && (err.message || (err.error && err.error.message) || err.status)) || String(err);
}

function uploadToCloudinary(publicId, buffer) {
  return new Promise((resolve, reject) => {
    const stream = cloudinary.uploader.upload_stream(
      { public_id: publicId, overwrite: true, invalidate: true, resource_type: 'image', format: 'webp' },
      (err, res) => (err ? reject(err) : resolve(res))
    );
    stream.end(buffer);
  });
}

async function uploadBusinessImage({ businessId, kind, buffer }) {
  if (ensureCloudinaryConfig()) {
    const publicId = businessMediaPublicId(businessId, kind);
    let lastErr = null;
    // One retry absorbs transient Cloudinary/network timeouts.
    for (let attempt = 0; attempt < 2; attempt += 1) {
      try {
        const result = await uploadToCloudinary(publicId, buffer);
        if (!result || !result.secure_url) throw new Error('Cloudinary did not return a secure URL');
        return { url: result.secure_url, provider: 'cloudinary', publicId };
      } catch (err) {
        lastErr = err;
        if (attempt === 0) await new Promise((r) => setTimeout(r, 600));
      }
    }
    console.error('[storage] Cloudinary upload failed:', errText(lastErr));
    throw new AppError(500, 'UPLOAD_FAILED', 'We could not save that image to cloud storage. Please try again.');
  }

  const dir = uploadsDir();
  fs.mkdirSync(dir, { recursive: true });
  const filename = `${crypto.randomUUID()}.webp`;
  fs.writeFileSync(path.join(dir, filename), buffer);
  return { url: `/uploads/${filename}`, provider: 'local', publicId: null };
}

/**
 * Remove a business image from Cloudinary (by deterministic public id) and/or local uploads.
 */
async function deleteBusinessImage({ businessId, kind, url }) {
  if (typeof url === 'string' && url.startsWith('/uploads/')) removeLocalUpload(url);
  if (ensureCloudinaryConfig() && businessId) {
    const publicId = businessMediaPublicId(businessId, kind);
    for (let attempt = 0; attempt < 2; attempt += 1) {
      try {
        await cloudinary.uploader.destroy(publicId, { invalidate: true, resource_type: 'image' });
        return;
      } catch (err) {
        if (attempt === 0) {
          await new Promise((r) => setTimeout(r, 500));
          continue;
        }
        console.warn('[storage] Cloudinary delete failed:', errText(err));
      }
    }
  }
}

/** Account deletion: remove both logo and stamp/signature assets (Cloudinary + local). */
async function removeBusinessImages(business) {
  if (!business) return;
  await Promise.all([
    deleteBusinessImage({ businessId: business._id, kind: 'logo', url: business.logoUrl }),
    deleteBusinessImage({ businessId: business._id, kind: 'stamp', url: business.stampOrSignatureUrl }),
  ]);
}

module.exports = {
  isCloudinaryEnabled,
  cloudinaryFolder,
  businessMediaPublicId,
  uploadBusinessImage,
  deleteBusinessImage,
  removeBusinessImages,
  removeLocalUpload,
  uploadsDir,
};
