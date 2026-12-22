import { Router } from 'express';
import { rateLimit } from 'express-rate-limit';
import { authenticate } from '@shared/middleware/auth.middleware';
import { validate } from '@shared/middleware/validate';
import * as UserController from './user.controller';
import { uploadAvatar } from '@modules/upload/upload.controller';
import {
  updateProfileSchema,
  addAddressSchema,
  updateAddressSchema,
  addGstSchema,
  addTeamMemberSchema,
  updateTeamMemberSchema,
  updateFcmTokenSchema,
  deleteMyAccountSchema,
} from './user.schema';

export const userRouter = Router();

const publicDirectoryLimiter = rateLimit({
  windowMs: 15 * 60 * 1000,
  max: 60,
  standardHeaders: true,
  legacyHeaders: false,
  message: { success: false, message: 'Too many requests, please try again later.', code: 'RATE_LIMITED' },
});

// GET /api/v1/users/verified-workers — Public/Hirer directory of admin-verified workers (PII masked)
userRouter.get('/verified-workers', publicDirectoryLimiter, UserController.getVerifiedWorkers);

// All user routes below require authentication
userRouter.use(authenticate);

// ─── Profile ───────────────────────────────────────────────────────────────
userRouter.get('/me', UserController.getProfile);
userRouter.get('/profile', UserController.getProfile);
userRouter.get('/me/stats', UserController.getStats);
userRouter.patch('/me', validate(updateProfileSchema), UserController.updateProfile);
userRouter.put('/me', validate(updateProfileSchema), UserController.updateProfile);
userRouter.patch('/me/fcm-token', validate(updateFcmTokenSchema), UserController.updateFcmToken);
userRouter.put('/me/fcm-token', validate(updateFcmTokenSchema), UserController.updateFcmToken);
userRouter.delete('/me/fcm-token', UserController.clearFcmToken);
userRouter.delete('/me/account', validate(deleteMyAccountSchema), UserController.deleteMyAccount);

// POST /api/v1/users/me/avatar — upload profile picture (max 3 MB JPEG/PNG/WEBP)
// uploadAvatar is the multer middleware (3 MB limit + image-only filter)
userRouter.post('/me/avatar', uploadAvatar.single('file'), UserController.uploadAvatar);

// ─── Addresses ─────────────────────────────────────────────────────────────
userRouter.get('/me/addresses', UserController.getAddresses);
userRouter.post('/me/addresses', validate(addAddressSchema), UserController.addAddress);
userRouter.patch('/me/addresses/:id', validate(updateAddressSchema), UserController.updateAddress);
userRouter.delete('/me/addresses/:id', UserController.deleteAddress);
userRouter.post('/me/addresses/:id/set-default', UserController.setDefaultAddress);

// ─── GST ───────────────────────────────────────────────────────────────────
userRouter.get('/me/gst', UserController.getGstDetails);
userRouter.post('/me/gst', validate(addGstSchema), UserController.addGstDetail);
userRouter.delete('/me/gst/:id', UserController.deleteGstDetail);
userRouter.post('/me/gst/:id/set-primary', UserController.setPrimaryGst);

// ─── Team Members (Enterprise) ─────────────────────────────────────────────
userRouter.get('/me/team', UserController.getTeamMembers);
userRouter.post('/me/team', validate(addTeamMemberSchema), UserController.addTeamMember);
userRouter.patch('/me/team/:id', validate(updateTeamMemberSchema), UserController.updateTeamMember);
userRouter.delete('/me/team/:id', UserController.deleteTeamMember);