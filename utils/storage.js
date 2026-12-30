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

/* ------------------------------------------------------------------ */
/* Storage-key helpers — clean up replaced / orphaned media            */
/* ------------------------------------------------------------------ */

/** Identify the stored file behind a media URL (Cloudinary public id or local /uploads filename). */
function mediaKeyFromUrl(url) {
  if (typeof url !== 'string' || !url.trim()) return null;
  const value = url.trim();
  if (value.startsWith('/uploads/')) {
    const file = path.basename(value);
    return file && !file.includes('..') ? { provider: 'local', file } : null;
  }
  const m = /^https?:\/\/res\.cloudinary\.com\/[^/]+\/image\/upload\/(?:v\d+\/)?(.+?)(?:\?.*)?$/i.exec(value);
  if (m) {
    let publicId = m[1];
    const lastSlash = publicId.lastIndexOf('/');
    const dot = publicId.lastIndexOf('.');
    if (dot > lastSlash) publicId = publicId.slice(0, dot);
    return publicId ? { provider: 'cloudinary', publicId } : null;
  }
  return null;
}

function sameMediaKey(a, b) {
  if (!a || !b) return false;
  if (a.provider !== b.provider) return false;
  return a.provider === 'local' ? a.file === b.file : a.publicId === b.publicId;
}

/** Permanently delete one stored media file (Cloudinary with retry, or local uploads/). */
async function destroyMediaKey(key) {
  if (!key) return false;
  if (key.provider === 'local') {
    removeLocalUpload(`/uploads/${key.file}`);
    return true;
  }
  if (key.provider === 'cloudinary' && ensureCloudinaryConfig()) {
    for (let attempt = 0; attempt < 2; attempt += 1) {
      try {
        await cloudinary.uploader.destroy(key.publicId, { invalidate: true, resource_type: 'image' });
        return true;
      } catch (err) {
        if (attempt === 0) {
          await new Promise((r) => setTimeout(r, 500));
          continue;
        }
        console.warn('[storage] Cloudinary delete failed:', errText(err));
      }
    }
  }
  return false;
}

/**
 * When a business media URL is replaced or removed, delete the previously stored file so
 * no redundant files stay in storage. Re-uploads to the same deterministic Cloudinary
 * public id overwrite in place (nothing extra to delete).
 */
async function cleanupReplacedMedia({ oldUrl, newUrl }) {
  if (!oldUrl || oldUrl === newUrl) return false;
  const oldKey = mediaKeyFromUrl(oldUrl);
  if (!oldKey) return false;
  const newKey = mediaKeyFromUrl(newUrl);
  if (sameMediaKey(oldKey, newKey)) return false;
  return destroyMediaKey(oldKey);
}

/**
 * Daily maintenance: delete media files that are no longer referenced by any business
 * profile (orphans from failed uploads, replaced files, deleted accounts).
 * Safety window: Cloudinary assets newer than 1 hour and local files newer than 24 hours
 * are never touched (avoids racing with an in-flight upload).
 */
async function purgeOrphanedMedia() {
  const summary = { cloudinaryDeleted: 0, localDeleted: 0 };
  let BusinessProfile;
  try {
    BusinessProfile = require('../models/BusinessProfile');
  } catch {
    return summary;
  }
  const businesses = await BusinessProfile.find({}).select('logoUrl stampOrSignatureUrl').lean();
  const referencedCloud = new Set();
  const referencedLocal = new Set();
  for (const b of businesses) {
    for (const url of [b.logoUrl, b.stampOrSignatureUrl]) {
      const key = mediaKeyFromUrl(url);
      if (!key) continue;
      if (key.provider === 'cloudinary') referencedCloud.add(key.publicId);
      else referencedLocal.add(key.file);
    }
  }

  // Local uploads/ orphans older than 24h
  try {
    const dir = uploadsDir();
    if (fs.existsSync(dir)) {
      for (const file of fs.readdirSync(dir)) {
        const full = path.join(dir, file);
        let stat;
        try {
          stat = fs.statSync(full);
        } catch {
          continue;
        }
        if (!stat.isFile() || referencedLocal.has(file)) continue;
        if (Date.now() - stat.mtimeMs < 24 * 3600 * 1000) continue;
        try {
          fs.unlinkSync(full);
          summary.localDeleted += 1;
        } catch {
          /* best effort */
        }
      }
    }
  } catch (err) {
    console.warn('[storage] local orphan purge failed:', errText(err));
  }

  // Cloudinary orphans under <folder>/business/ older than 1h
  if (ensureCloudinaryConfig()) {
    try {
      const prefix = `${cloudinaryFolder()}/business/`;
      let nextCursor;
      for (let page = 0; page < 5; page += 1) {
        const res = await cloudinary.api.resources({
          type: 'upload',
          prefix,
          max_results: 500,
          ...(nextCursor ? { next_cursor: nextCursor } : {}),
        });
        for (const r of res.resources || []) {
          if (referencedCloud.has(r.public_id)) continue;
          const created = r.created_at ? new Date(r.created_at).getTime() : 0;
          if (created && Date.now() - created < 3600 * 1000) continue;
          const destroyed = await destroyMediaKey({ provider: 'cloudinary', publicId: r.public_id });
          if (destroyed) summary.cloudinaryDeleted += 1;
        }
        if (!res.next_cursor) break;
        nextCursor = res.next_cursor;
      }
    } catch (err) {
      console.warn('[storage] Cloudinary orphan purge failed:', errText(err));
    }
  }
  return summary;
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
  mediaKeyFromUrl,
  cleanupReplacedMedia,
  purgeOrphanedMedia,
};
