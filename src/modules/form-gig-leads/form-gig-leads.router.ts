import { Router } from 'express';
import { authenticate, requireRole, optionalAuth } from '@shared/middleware/auth.middleware';
import { UserRole } from '@prisma/client';
import { FormGigLeadController } from './form-gig-leads.controller';
import { upload } from '../upload/upload.controller';
import { createRateLimiter } from '@shared/middleware/rateLimiter';

const directPreviewLimiter = createRateLimiter(
  60 * 1000,
  30,
  'Too many technician preview requests. Please try again in a minute.'
);

export const formGigLeadRouter = Router();

// POST /api/v1/form-gig-leads - Public route for the worker/driver form with optional auth
formGigLeadRouter.post(
  '/',
  optionalAuth,
  upload.fields([
    { name: 'profilePhoto', maxCount: 1 },
    { name: 'aadharFront', maxCount: 1 },
    { name: 'aadharBack', maxCount: 1 },
    { name: 'panFront', maxCount: 1 },
    { name: 'dlFront', maxCount: 1 },
    { name: 'dlBack', maxCount: 1 },
    { name: 'rcBook', maxCount: 1 },
    { name: 'insurance', maxCount: 1 }
  ]),
  FormGigLeadController.createLead
);

// POST /api/v1/form-gig-leads/create-onboarding-order - Create Cashfree/Razorpay order for ₹49 worker onboarding
formGigLeadRouter.post('/create-onboarding-order', FormGigLeadController.createOnboardingOrder);

// POST /api/v1/form-gig-leads/onboard-with-payment - Submit onboarding form with verified payment
formGigLeadRouter.post(
  '/onboard-with-payment',
  upload.fields([
    { name: 'profilePhoto', maxCount: 1 },
    { name: 'aadharFront', maxCount: 1 },
    { name: 'aadharBack', maxCount: 1 },
    { name: 'panFront', maxCount: 1 },
    { name: 'dlFront', maxCount: 1 },
    { name: 'dlBack', maxCount: 1 },
    { name: 'rcBook', maxCount: 1 },
    { name: 'insurance', maxCount: 1 }
  ]),
  FormGigLeadController.onboardWithPayment
);

// GET /api/v1/form-gig-leads/check-phone?phone= - Check if phone already has submitted registration
formGigLeadRouter.get('/check-phone', FormGigLeadController.checkPhone);

// GET /api/v1/form-gig-leads/direct-preview?service=&city= - Public preview for Direct Contact (30 req/min/IP)
formGigLeadRouter.get('/direct-preview', directPreviewLimiter, FormGigLeadController.getDirectWorkersPreview);

// GET /api/v1/form-gig-leads/my-lead - Current authenticated worker's onboarding lead data
formGigLeadRouter.get('/my-lead', authenticate, FormGigLeadController.getMyLead);

// Admin routes
formGigLeadRouter.use(authenticate, requireRole(UserRole.ADMIN));

// GET /api/v1/form-gig-leads?page=1&limit=100&search=&state=&city=&jobType=&status=
formGigLeadRouter.get('/', FormGigLeadController.listLeads);

// GET /api/v1/form-gig-leads/map-pins?swLat=&swLng=&neLat=&neLng=&jobType=&status=
// IMPORTANT: must be registered BEFORE /:id to avoid route collision
formGigLeadRouter.get('/map-pins', FormGigLeadController.getMapPins);

// GET /api/v1/form-gig-leads/filter-options
formGigLeadRouter.get('/filter-options', FormGigLeadController.getFilterOptions);

// GET /api/v1/form-gig-leads/:id
formGigLeadRouter.get('/:id', FormGigLeadController.getLeadById);

// PATCH /api/v1/form-gig-leads/:id
formGigLeadRouter.patch('/:id', FormGigLeadController.updateLeadStatus);
