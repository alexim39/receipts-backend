/**
 * Team & locations (Business plan + active 14-day Pro trial).
 *
 * - Owners can create up to TEAM_LOCATION_LIMIT locations and TEAM_STAFF_LIMIT receptionist
 *   logins. Staff are normal User rows flagged `accountType: 'staff'`, linked to the owner's
 *   BusinessProfile via `staffBusinessId`. They never have their own plan/trial/business.
 * - Staff authenticate with email + password; first login (and owner password resets) force a
 *   password change. Entitlements are resolved from the owner's account at request time, so
 *   trial → Business → lapse transitions apply immediately to every staff login.
 * - Invoices keep `userId = owner`, so every existing owner report/reminder/payment flow keeps
 *   working; `issuedBy` + `locationId` record who issued a receipt and from which office.
 */
const crypto = require('crypto');
const bcrypt = require('bcryptjs');
const mongoose = require('mongoose');
const User = require('../models/User');
const BusinessProfile = require('../models/BusinessProfile');
const RefreshToken = require('../models/RefreshToken');
const { resolveEntitlements } = require('./entitlements');
const { AppError } = require('../utils/AppError');
const { TEAM_STAFF_LIMIT, TEAM_LOCATION_LIMIT } = require('../utils/constants');
const { normalizePhone } = require('../utils/phone');
const { revokeAllForUser } = require('../utils/tokens');
const { logAudit } = require('../utils/audit');
const { buildStaffEmailBase, withNumberSuffix } = require('../utils/staffEmail');

const PLACEHOLDER_PHONE_PREFIX = 'staff:';

function isStaff(user) {
  return !!user && user.accountType === 'staff';
}

function isPlaceholderPhone(phone) {
  return typeof phone === 'string' && phone.startsWith(PLACEHOLDER_PHONE_PREFIX);
}

function placeholderPhone() {
  return `${PLACEHOLDER_PHONE_PREFIX}${crypto.randomBytes(12).toString('hex')}`;
}

/**
 * Resolve who is acting: the owner context or a staff member's inherited business context.
 * `active` is false for staff whose login is disabled or whose business no longer has team
 * access (trial ended / Business plan lapsed).
 */
async function loadActorContext(user) {
  if (!user) return null;
  if (!isStaff(user)) {
    const business = await BusinessProfile.findOne({ userId: user._id });
    const ent = resolveEntitlements(user);
    return {
      isStaff: false,
      actor: user,
      ownerUser: user,
      ownerId: user._id,
      business,
      businessId: business ? business._id : null,
      role: 'owner',
      staffLocationIds: null,
      entitlements: ent,
      teamEnabled: !!ent.features.teamManagement,
      active: true,
    };
  }

  const business = user.staffBusinessId ? await BusinessProfile.findById(user.staffBusinessId) : null;
  const ownerUser = business && business.userId ? await User.findById(business.userId) : null;
  const ent = ownerUser ? resolveEntitlements(ownerUser) : null;
  const teamEnabled = !!(ent && ent.features.teamManagement);
  const active = !!(
    business &&
    ownerUser &&
    !business.deletedAt &&
    !ownerUser.deletedAt &&
    ownerUser.accountStatus !== 'suspended' &&
    user.staffStatus !== 'disabled' &&
    teamEnabled
  );
  return {
    isStaff: true,
    actor: user,
    ownerUser,
    ownerId: ownerUser ? ownerUser._id : null,
    business,
    businessId: business ? business._id : null,
    role: 'receptionist',
    staffLocationIds: (user.staffLocationIds || []).map((id) => String(id)),
    entitlements: ent,
    teamEnabled,
    active,
  };
}

function staffInactiveError(ctx) {
  if (!ctx || !ctx.isStaff) return null;
  if (ctx.actor && ctx.actor.staffStatus === 'disabled') {
    return new AppError(403, 'STAFF_DISABLED', 'This staff account has been disabled by the business owner.');
  }
  if (!ctx.teamEnabled) {
    return new AppError(
      403,
      'TEAM_INACTIVE',
      "Your business's team access isn't active right now. Ask the business owner to renew the Business plan."
    );
  }
  return new AppError(403, 'TEAM_INACTIVE', 'Your staff access is not active right now.');
}

/** Load context and reject inactive staff accounts. */
async function requireActiveContext(user) {
  const ctx = await loadActorContext(user);
  if (!ctx) throw new AppError(401, 'UNAUTHORIZED', 'Please log in to continue.');
  if (ctx.isStaff && !ctx.active) throw staffInactiveError(ctx);
  return ctx;
}

function assertOwner(user, message = 'Only the business owner can do this.') {
  if (isStaff(user)) throw new AppError(403, 'STAFF_FORBIDDEN', message);
}

function teamFeatureError() {
  return new AppError(
    403,
    'TEAM_FEATURE_REQUIRED',
    'Team & locations is available on the Business plan or during the 14-day Pro trial.',
    { meta: { feature: 'team', requiredPlan: 'business' } }
  );
}

async function requireTeamEnabled(ownerUser) {
  const ent = resolveEntitlements(ownerUser);
  if (!ent.features.teamManagement) throw teamFeatureError();
  return ent;
}

function normalizeLocation(loc) {
  if (!loc) return null;
  const obj = typeof loc.toObject === 'function' ? loc.toObject() : loc;
  return {
    id: String(obj._id),
    name: obj.name || '',
    address: obj.address || '',
    phone: obj.phone || '',
  };
}

function businessLocations(business) {
  return business && Array.isArray(business.locations) ? business.locations.map(normalizeLocation) : [];
}

function staffJson(user, business) {
  const locNames = new Map(businessLocations(business).map((l) => [l.id, l.name]));
  const locationIds = (user.staffLocationIds || []).map((id) => String(id));
  return {
    id: String(user._id),
    fullName: user.fullName || '',
    email: user.email || '',
    emailAutoGenerated: !!user.emailAutoGenerated,
    phone: isPlaceholderPhone(user.phone) ? '' : user.phone || '',
    role: user.staffRole || 'receptionist',
    locationIds,
    locationNames: locationIds.map((id) => locNames.get(id)).filter(Boolean),
    status: user.staffStatus === 'disabled' ? 'disabled' : 'active',
    mustChangePassword: !!user.mustChangePassword,
    lastLoginAt: user.lastLoginAt || null,
    createdAt: user.createdAt || null,
  };
}

/** Serialize a staff account for API responses (no password hash). */
async function staffPublic(user) {
  const business = user && user.staffBusinessId ? await BusinessProfile.findById(user.staffBusinessId).lean() : null;
  return staffJson(user, business);
}

async function buildTeamOverview(ownerUser, businessInput) {
  const business =
    businessInput === undefined ? await BusinessProfile.findOne({ userId: ownerUser._id }) : businessInput;
  const ent = resolveEntitlements(ownerUser);
  const locations = businessLocations(business);
  const staffUsers = business
    ? await User.find({ accountType: 'staff', staffBusinessId: business._id }).sort({ createdAt: 1 }).lean()
    : [];
  return {
    enabled: !!ent.features.teamManagement,
    isTrial: !!ent.isTrial,
    effectivePlan: ent.effectivePlan,
    planName: ent.planName,
    businessName: (business && business.businessName) || '',
    limits: { staff: TEAM_STAFF_LIMIT, locations: TEAM_LOCATION_LIMIT },
    usage: { staff: staffUsers.length, locations: locations.length },
    locations,
    staff: staffUsers.map((u) => staffJson(u, business)),
  };
}

/* ------------------------------------------------------------------ */
/* Locations                                                           */
/* ------------------------------------------------------------------ */

function normalizeLocationPhone(rawPhone) {
  if (rawPhone === undefined || rawPhone === null || rawPhone === '') return '';
  const trimmed = String(rawPhone).trim();
  if (!trimmed) return '';
  const normalized = normalizePhone(trimmed);
  if (!normalized) {
    throw new AppError(422, 'VALIDATION_ERROR', 'Enter a valid phone number like 08031234567', {
      fields: { phone: 'Enter a valid phone number like 08031234567' },
    });
  }
  return normalized;
}

function cleanLocationFields(input = {}, existing = null) {
  const name = input.name !== undefined ? String(input.name).trim() : existing ? existing.name : '';
  if (!name) {
    throw new AppError(422, 'VALIDATION_ERROR', 'Enter a location name like Lekki Branch.', {
      fields: { name: 'Enter a location name' },
    });
  }
  const address = input.address !== undefined ? String(input.address || '').trim() : existing ? existing.address || '' : '';
  const phone =
    input.phone !== undefined ? normalizeLocationPhone(input.phone) : existing ? existing.phone || '' : '';
  return { name, address, phone };
}

async function createLocation(ownerUser, body = {}) {
  await requireTeamEnabled(ownerUser);
  const business = await BusinessProfile.findOne({ userId: ownerUser._id });
  if (!business) {
    throw new AppError(422, 'VALIDATION_ERROR', 'Save your business profile first, then add your locations.', {
      fields: { business: 'Save your business profile first' },
    });
  }
  if ((business.locations || []).length >= TEAM_LOCATION_LIMIT) {
    throw new AppError(
      403,
      'TEAM_LIMIT_REACHED',
      `Your plan includes up to ${TEAM_LOCATION_LIMIT} locations. Remove a location to add another.`,
      { meta: { resource: 'locations', limit: TEAM_LOCATION_LIMIT } }
    );
  }
  const fields = cleanLocationFields(body);
  business.locations.push(fields);
  await business.save();
  const location = business.locations[business.locations.length - 1];
  await logAudit({
    actor: ownerUser,
    action: 'team.location.create',
    entityType: 'BusinessProfile',
    entityId: business._id,
    businessId: business._id,
    ownerUserId: ownerUser._id,
    after: fields,
    meta: {},
  });
  return { business, location: normalizeLocation(location) };
}

function findLocation(business, locationId) {
  if (!mongoose.isValidObjectId(locationId)) {
    throw new AppError(404, 'NOT_FOUND', 'We could not find that location.');
  }
  const loc = (business.locations || []).find((l) => String(l._id) === String(locationId));
  if (!loc) throw new AppError(404, 'NOT_FOUND', 'We could not find that location.');
  return loc;
}

async function updateLocation(ownerUser, locationId, body = {}) {
  await requireTeamEnabled(ownerUser);
  const business = await BusinessProfile.findOne({ userId: ownerUser._id });
  if (!business) throw new AppError(404, 'NOT_FOUND', 'We could not find your business profile.');
  const loc = findLocation(business, locationId);
  const before = normalizeLocation(loc);
  const fields = cleanLocationFields(body, loc);
  loc.name = fields.name;
  loc.address = fields.address;
  loc.phone = fields.phone;
  await business.save();
  await logAudit({
    actor: ownerUser,
    action: 'team.location.update',
    entityType: 'BusinessProfile',
    entityId: business._id,
    businessId: business._id,
    ownerUserId: ownerUser._id,
    before,
    after: fields,
    meta: { locationId: String(loc._id) },
  });
  return { business, location: normalizeLocation(loc) };
}

async function deleteLocation(ownerUser, locationId) {
  await requireTeamEnabled(ownerUser);
  const business = await BusinessProfile.findOne({ userId: ownerUser._id });
  if (!business) throw new AppError(404, 'NOT_FOUND', 'We could not find your business profile.');
  const loc = findLocation(business, locationId);
  // Keep every staff member with at least one location: block if someone is only assigned here.
  const soleStaff = await User.find({
    accountType: 'staff',
    staffBusinessId: business._id,
    staffLocationIds: loc._id,
  })
    .select('fullName staffLocationIds')
    .lean();
  const blocking = soleStaff.filter((s) => (s.staffLocationIds || []).length <= 1);
  if (blocking.length) {
    const names = blocking.map((s) => s.fullName).join(', ');
    throw new AppError(
      409,
      'LOCATION_IN_USE',
      `${names} ${blocking.length === 1 ? 'is' : 'are'} only assigned to this location. Reassign or remove them first.`,
      { meta: { staff: blocking.map((s) => String(s._id)) } }
    );
  }
  // Also keep staff who have multiple locations from pointing at the deleted id.
  await User.updateMany(
    { accountType: 'staff', staffBusinessId: business._id, staffLocationIds: loc._id },
    { $pull: { staffLocationIds: loc._id } }
  );
  const removed = normalizeLocation(loc);
  loc.deleteOne();
  await business.save();
  await logAudit({
    actor: ownerUser,
    action: 'team.location.delete',
    entityType: 'BusinessProfile',
    entityId: business._id,
    businessId: business._id,
    ownerUserId: ownerUser._id,
    before: removed,
    meta: {},
  });
  return { business, location: removed };
}

/* ------------------------------------------------------------------ */
/* Staff accounts                                                      */
/* ------------------------------------------------------------------ */

function validateLocationIds(business, rawIds, { required = true } = {}) {
  const ids = Array.isArray(rawIds) ? Array.from(new Set(rawIds.map(String).filter(Boolean))) : [];
  if (required && !ids.length) {
    throw new AppError(422, 'VALIDATION_ERROR', 'Choose at least one location for this staff member.', {
      fields: { locationIds: 'Choose at least one location' },
    });
  }
  const byId = new Map((business.locations || []).map((l) => [String(l._id), l]));
  for (const id of ids) {
    if (!byId.has(id)) {
      throw new AppError(422, 'VALIDATION_ERROR', 'Choose a valid location.', {
        fields: { locationIds: 'Choose a valid location' },
      });
    }
  }
  return ids.map((id) => byId.get(id)._id);
}

function cleanPhoneForStaff(rawPhone) {
  if (rawPhone === undefined) return undefined;
  const trimmed = String(rawPhone ?? '').trim();
  if (!trimmed) return placeholderPhone();
  const normalized = normalizePhone(trimmed);
  if (!normalized) {
    throw new AppError(422, 'VALIDATION_ERROR', 'Enter a valid phone number like 08031234567', {
      fields: { phone: 'Enter a valid phone number like 08031234567' },
    });
  }
  return { normalized };
}

async function assertPhoneAvailable(normalizedPhone, ignoreUserId = null) {
  const query = { phone: normalizedPhone };
  if (ignoreUserId) query._id = { $ne: ignoreUserId };
  const taken = await User.findOne(query).select('_id').lean();
  if (taken) {
    throw new AppError(409, 'PHONE_TAKEN', 'That phone number is already used by another account.', {
      fields: { phone: 'That phone number is already used by another account' },
    });
  }
}

/** Generate a unique login-only staff email (e.g. ada.lekki@visualprints.receipts.online). */
async function generateUniqueStaffEmail({ fullName, branchName, businessName }) {
  const base = buildStaffEmailBase({ fullName, branchName, businessName });
  for (let n = 1; n <= 99; n += 1) {
    const candidate = withNumberSuffix(base, n);
    const taken = await User.exists({ email: candidate });
    if (!taken) return candidate;
  }
  const [local, domain] = base.split('@');
  return `${local}${crypto.randomBytes(3).toString('hex')}@${domain}`;
}

async function createStaff(ownerUser, body = {}) {
  await requireTeamEnabled(ownerUser);
  const business = await BusinessProfile.findOne({ userId: ownerUser._id });
  if (!business) {
    throw new AppError(422, 'VALIDATION_ERROR', 'Save your business profile first, then add staff.', {
      fields: { business: 'Save your business profile first' },
    });
  }
  const fullName = String(body.fullName || '').trim();
  if (fullName.length < 2) {
    throw new AppError(422, 'VALIDATION_ERROR', 'Enter the staff member’s full name.', {
      fields: { fullName: 'Enter the staff member’s full name' },
    });
  }
  const locationIds = validateLocationIds(business, body.locationIds, { required: true });

  const generateEmail = body.generateEmail === true;
  let email;
  let emailAutoGenerated = false;
  if (generateEmail) {
    const primaryLocation = (business.locations || []).find((loc) => String(loc._id) === String(locationIds[0]));
    email = await generateUniqueStaffEmail({
      fullName,
      branchName: primaryLocation ? primaryLocation.name : '',
      businessName: business.businessName || '',
    });
    emailAutoGenerated = true;
  } else {
    email = String(body.email || '').trim().toLowerCase();
    if (!email) {
      throw new AppError(422, 'VALIDATION_ERROR', 'Enter an email address — it is their login.', {
        fields: { email: 'Enter an email address' },
      });
    }
    if (!/^[^@\s]+@[^@\s]+\.[^@\s]+$/.test(email)) {
      throw new AppError(422, 'VALIDATION_ERROR', 'Enter a valid email address.', {
        fields: { email: 'Enter a valid email address' },
      });
    }
    const existingEmail = await User.findOne({ email }).select('_id').lean();
    if (existingEmail) {
      throw new AppError(409, 'EMAIL_TAKEN', 'That email is already used by another account.', {
        fields: { email: 'That email is already used by another account' },
      });
    }
  }

  const phoneResult = cleanPhoneForStaff(body.phone);
  let phone = placeholderPhone();
  if (typeof phoneResult === 'string') {
    phone = phoneResult;
  } else if (phoneResult && phoneResult.normalized) {
    await assertPhoneAvailable(phoneResult.normalized);
    phone = phoneResult.normalized;
  }

  const staffCount = await User.countDocuments({ accountType: 'staff', staffBusinessId: business._id });
  if (staffCount >= TEAM_STAFF_LIMIT) {
    throw new AppError(
      403,
      'TEAM_LIMIT_REACHED',
      `Your plan includes up to ${TEAM_STAFF_LIMIT} staff accounts. Remove a staff member to add another.`,
      { meta: { resource: 'staff', limit: TEAM_STAFF_LIMIT } }
    );
  }
  const password = String(body.password || '');
  if (password.length < 8) {
    throw new AppError(422, 'VALIDATION_ERROR', 'Temporary password must be at least 8 characters.', {
      fields: { password: 'Temporary password must be at least 8 characters' },
    });
  }
  const passwordHash = await bcrypt.hash(password, 12);
  const staff = await User.create({
    fullName,
    phone,
    phoneVerified: false,
    email,
    emailAutoGenerated,
    passwordHash,
    role: 'user',
    plan: 'free',
    accountType: 'staff',
    staffBusinessId: business._id,
    staffRole: 'receptionist',
    staffLocationIds: locationIds,
    staffStatus: 'active',
    mustChangePassword: true,
    onboardingCompleted: true,
  });
  await logAudit({
    actor: ownerUser,
    action: 'team.staff.create',
    entityType: 'User',
    entityId: staff._id,
    businessId: business._id,
    ownerUserId: ownerUser._id,
    after: {
      fullName,
      email,
      emailAutoGenerated,
      role: 'receptionist',
      locationIds: locationIds.map(String),
    },
    meta: { generatedEmail: emailAutoGenerated },
  });
  return { staff, business };
}

async function getStaffForBusiness(ownerUser, staffId) {
  const business = await BusinessProfile.findOne({ userId: ownerUser._id });
  if (!business) throw new AppError(404, 'NOT_FOUND', 'We could not find your business profile.');
  if (!mongoose.isValidObjectId(staffId)) {
    throw new AppError(404, 'NOT_FOUND', 'We could not find that staff member.');
  }
  const staff = await User.findOne({
    _id: staffId,
    accountType: 'staff',
    staffBusinessId: business._id,
  });
  if (!staff) throw new AppError(404, 'NOT_FOUND', 'We could not find that staff member.');
  return { business, staff };
}

async function updateStaff(ownerUser, staffId, body = {}) {
  await requireTeamEnabled(ownerUser);
  const { business, staff } = await getStaffForBusiness(ownerUser, staffId);
  const before = staffJson(staff, business);

  if (body.fullName !== undefined) {
    const fullName = String(body.fullName || '').trim();
    if (fullName.length < 2) {
      throw new AppError(422, 'VALIDATION_ERROR', 'Enter the staff member’s full name.', {
        fields: { fullName: 'Enter the staff member’s full name' },
      });
    }
    staff.fullName = fullName;
  }
  if (body.phone !== undefined) {
    const phoneResult = cleanPhoneForStaff(body.phone);
    if (typeof phoneResult === 'string') {
      staff.phone = phoneResult;
    } else if (phoneResult && phoneResult.normalized) {
      await assertPhoneAvailable(phoneResult.normalized, staff._id);
      staff.phone = phoneResult.normalized;
    }
  }
  if (body.locationIds !== undefined) {
    staff.staffLocationIds = validateLocationIds(business, body.locationIds, { required: true });
  }
  if (body.status !== undefined) {
    staff.staffStatus = body.status === 'disabled' ? 'disabled' : 'active';
  }
  await staff.save();
  if (staff.staffStatus === 'disabled') {
    await revokeAllForUser(staff._id);
  }
  await logAudit({
    actor: ownerUser,
    action: 'team.staff.update',
    entityType: 'User',
    entityId: staff._id,
    businessId: business._id,
    ownerUserId: ownerUser._id,
    before: { fullName: before.fullName, phone: before.phone, locationIds: before.locationIds, status: before.status },
    after: {
      fullName: staff.fullName,
      phone: isPlaceholderPhone(staff.phone) ? '' : staff.phone,
      locationIds: staff.staffLocationIds.map(String),
      status: staff.staffStatus,
    },
    meta: {},
  });
  return { staff, business };
}

async function resetStaffPassword(ownerUser, staffId, password) {
  await requireTeamEnabled(ownerUser);
  const { business, staff } = await getStaffForBusiness(ownerUser, staffId);
  const next = String(password || '');
  if (next.length < 8) {
    throw new AppError(422, 'VALIDATION_ERROR', 'Temporary password must be at least 8 characters.', {
      fields: { password: 'Temporary password must be at least 8 characters' },
    });
  }
  staff.passwordHash = await bcrypt.hash(next, 12);
  staff.mustChangePassword = true;
  await staff.save();
  await revokeAllForUser(staff._id);
  await logAudit({
    actor: ownerUser,
    action: 'team.staff.reset_password',
    entityType: 'User',
    entityId: staff._id,
    businessId: business._id,
    ownerUserId: ownerUser._id,
    meta: {},
  });
  return { staff, business };
}

async function removeStaff(ownerUser, staffId) {
  await requireTeamEnabled(ownerUser);
  const { business, staff } = await getStaffForBusiness(ownerUser, staffId);
  const snapshot = staffJson(staff, business);
  await RefreshToken.deleteMany({ userId: staff._id });
  await User.deleteOne({ _id: staff._id, accountType: 'staff', staffBusinessId: business._id });
  await logAudit({
    actor: ownerUser,
    action: 'team.staff.remove',
    entityType: 'User',
    entityId: staff._id,
    businessId: business._id,
    ownerUserId: ownerUser._id,
    before: snapshot,
    meta: {},
  });
  return { business, staff: snapshot };
}

module.exports = {
  TEAM_STAFF_LIMIT,
  TEAM_LOCATION_LIMIT,
  isStaff,
  isPlaceholderPhone,
  loadActorContext,
  staffInactiveError,
  requireActiveContext,
  assertOwner,
  teamFeatureError,
  requireTeamEnabled,
  normalizeLocation,
  businessLocations,
  staffJson,
  staffPublic,
  buildTeamOverview,
  createLocation,
  updateLocation,
  deleteLocation,
  createStaff,
  updateStaff,
  resetStaffPassword,
  removeStaff,
};
