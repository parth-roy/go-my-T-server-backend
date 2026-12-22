import { Router } from 'express';
import { rateLimit } from 'express-rate-limit';
import * as TalentController from './talent.controller';

const publicReadLimiter = rateLimit({
  windowMs: 15 * 60 * 1000,
  max: 120,
  standardHeaders: true,
  legacyHeaders: false,
  message: { success: false, message: 'Too many requests, please try again later.', code: 'RATE_LIMITED' },
});

const inquiryLimiter = rateLimit({
  windowMs: 15 * 60 * 1000,
  max: 15,
  standardHeaders: true,
  legacyHeaders: false,
  message: { success: false, message: 'Too many callback requests. Please wait a few minutes.', code: 'RATE_LIMITED' },
});

export const talentRouter = Router();
talentRouter.get('/', publicReadLimiter, TalentController.listTalent);
talentRouter.get('/facets', publicReadLimiter, TalentController.getFacets);
talentRouter.get('/sitemap-data', publicReadLimiter, TalentController.getSitemapData);
talentRouter.post('/inquiry', inquiryLimiter, TalentController.submitInquiry);

export const talentInternalSyncRouter = Router();
talentInternalSyncRouter.post('/events', TalentController.receiveSyncEvent);
talentInternalSyncRouter.get('/changes', TalentController.pullSyncChanges);
