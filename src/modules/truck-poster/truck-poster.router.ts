import { Router } from 'express';
import { authenticate } from '@shared/middleware/auth.middleware';
import { createRateLimiter } from '@shared/middleware/rateLimiter';
import * as ctrl from './truck-poster.controller';

export const truckPosterRouter = Router();

const posterGenLimiter = createRateLimiter(
  60 * 1000,
  20,
  'Too many poster generation requests. Please wait a minute and try again.',
);

// Driver App (authenticated) — get or generate driver's own QR poster
truckPosterRouter.get('/driver/my-poster', authenticate, ctrl.getMyDriverPoster);

// Website WhatsApp "Become a Driver Partner" poster generator
truckPosterRouter.post('/whatsapp-partner-poster', posterGenLimiter, ctrl.generateWhatsAppPartnerPoster);

// Binary download endpoints (always available as fallback CDN or direct attachment download)
truckPosterRouter.get('/:slug/poster.png', ctrl.downloadPosterPng);
truckPosterRouter.get('/:slug/sticker.pdf', ctrl.downloadStickerPdf);

// Public Truck QR showcase + booking
truckPosterRouter.get('/:slug', ctrl.getPublicTruckShowcase);
truckPosterRouter.post('/:slug/book', posterGenLimiter, ctrl.bookViaTruckQr);
