const express = require('express');
const { z } = require('zod');
const { validate } = require('../middleware/validate');
const { requireOwner } = require('../middleware/auth');
const { asyncHandler } = require('../utils/asyncHandler');
const team = require('../services/team.service');

const router = express.Router();

// Every team/location management endpoint belongs to the business owner only.
router.use(requireOwner);

const optionalPhone = z.preprocess(
  (value) => (value === undefined || value === null ? undefined : String(value).trim()),
  z.string().max(30).optional()
);

const locationSchema = z.object({
  name: z.string().trim().min(1, 'Enter a location name').max(80, 'Location name is too long'),
  address: z.string().trim().max(300, 'Address is too long').optional().default(''),
  phone: optionalPhone,
});

const locationUpdateSchema = z.object({
  name: z.string().trim().min(1, 'Enter a location name').max(80, 'Location name is too long').optional(),
  address: z.string().trim().max(300, 'Address is too long').optional(),
  phone: optionalPhone,
});

const locationIdSchema = z.object({ id: z.string().trim().min(1).max(40) });

const staffEmailField = z.preprocess((value) => {
  if (value === undefined || value === null) return undefined;
  const cleaned = String(value).trim().toLowerCase();
  return cleaned === '' ? undefined : cleaned;
}, z.string().email('Enter a valid email address').max(120).optional());

const staffCreateSchema = z
  .object({
    fullName: z.string().trim().min(2, 'Enter the staff member’s full name').max(120, 'Name is too long'),
    email: staffEmailField,
    phone: optionalPhone,
    locationIds: z.array(z.string().trim().min(1)).min(1, 'Choose at least one location').max(10),
    password: z.string().min(8, 'Temporary password must be at least 8 characters').max(100),
    /** When true the backend generates a login-only email from the staff name + branch + business name. */
    generateEmail: z.boolean().optional().default(false),
  })
  .superRefine((data, ctx) => {
    if (!data.generateEmail && !data.email) {
      ctx.addIssue({
        code: z.ZodIssueCode.custom,
        path: ['email'],
        message: 'Enter an email address — it is their login',
      });
    }
  });

const staffUpdateSchema = z
  .object({
    fullName: z.string().trim().min(2, 'Enter the staff member’s full name').max(120, 'Name is too long').optional(),
    phone: optionalPhone,
    locationIds: z.array(z.string().trim().min(1)).min(1, 'Choose at least one location').max(10).optional(),
    status: z.enum(['active', 'disabled']).optional(),
  })
  .refine((data) => Object.keys(data).length > 0, { message: 'Nothing to update' });

const staffIdSchema = z.object({ id: z.string().trim().min(1).max(40) });
const passwordResetSchema = z.object({
  password: z.string().min(8, 'Temporary password must be at least 8 characters').max(100),
});

/* GET /api/v1/team — overview: enabled/limits/usage/locations/staff */
router.get(
  '/',
  asyncHandler(async (req, res) => {
    const overview = await team.buildTeamOverview(req.user);
    res.json({ team: overview });
  })
);

/* POST /api/v1/team/locations */
router.post(
  '/locations',
  validate({ body: locationSchema }),
  asyncHandler(async (req, res) => {
    const { business, location } = await team.createLocation(req.user, req.body);
    res.status(201).json({ location, team: await team.buildTeamOverview(req.user, business) });
  })
);

/* PUT /api/v1/team/locations/:id */
router.put(
  '/locations/:id',
  validate({ params: locationIdSchema, body: locationUpdateSchema }),
  asyncHandler(async (req, res) => {
    const { business, location } = await team.updateLocation(req.user, req.params.id, req.body);
    res.json({ location, team: await team.buildTeamOverview(req.user, business) });
  })
);

/* DELETE /api/v1/team/locations/:id */
router.delete(
  '/locations/:id',
  validate({ params: locationIdSchema }),
  asyncHandler(async (req, res) => {
    const { business } = await team.deleteLocation(req.user, req.params.id);
    res.json({ deleted: true, team: await team.buildTeamOverview(req.user, business) });
  })
);

/* POST /api/v1/team/staff — create a receptionist login */
router.post(
  '/staff',
  validate({ body: staffCreateSchema }),
  asyncHandler(async (req, res) => {
    const { staff, business } = await team.createStaff(req.user, req.body);
    res.status(201).json({ staff: await team.staffPublic(staff), team: await team.buildTeamOverview(req.user, business) });
  })
);

/* PATCH /api/v1/team/staff/:id — edit name/phone/locations/status */
router.patch(
  '/staff/:id',
  validate({ params: staffIdSchema, body: staffUpdateSchema }),
  asyncHandler(async (req, res) => {
    const { staff, business } = await team.updateStaff(req.user, req.params.id, req.body);
    res.json({ staff: await team.staffPublic(staff), team: await team.buildTeamOverview(req.user, business) });
  })
);

/* POST /api/v1/team/staff/:id/reset-password — owner sets a new temporary password */
router.post(
  '/staff/:id/reset-password',
  validate({ params: staffIdSchema, body: passwordResetSchema }),
  asyncHandler(async (req, res) => {
    const { staff, business } = await team.resetStaffPassword(req.user, req.params.id, req.body.password);
    res.json({ reset: true, staff: await team.staffPublic(staff), team: await team.buildTeamOverview(req.user, business) });
  })
);

/* DELETE /api/v1/team/staff/:id — remove the staff login (receipts keep their issued-by snapshot) */
router.delete(
  '/staff/:id',
  validate({ params: staffIdSchema }),
  asyncHandler(async (req, res) => {
    const { business } = await team.removeStaff(req.user, req.params.id);
    res.json({ deleted: true, team: await team.buildTeamOverview(req.user, business) });
  })
);

module.exports = router;
