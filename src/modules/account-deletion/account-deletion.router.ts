import { Router } from 'express';
import { rateLimit } from 'express-rate-limit';
import { validate } from '@shared/middleware/validate';
import { optionalAuth } from '@shared/middleware/auth.middleware';
import * as ctrl from './account-deletion.controller';
import { createAccountDeletionRequestSchema } from './account-deletion.schema';

export const accountDeletionRouter = Router();

const deletionLimiter = rateLimit({
  windowMs: 15 * 60 * 1000,
  max: 15,
  standardHeaders: true,
  legacyHeaders: false,
  message: {
    success: false,
    message: 'Too many deletion requests. Please wait a few minutes or email support@gomytruck.com.',
    code: 'RATE_LIMITED',
  },
});

accountDeletionRouter.post(
  '/',
  deletionLimiter,
  optionalAuth,
  validate(createAccountDeletionRequestSchema),
  ctrl.createDeletionRequest,
);
