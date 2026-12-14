import { Request, Response, NextFunction } from 'express';
import { sendSuccess, sendCreated } from '@shared/utils/response';
import { AppError } from '@shared/errors/AppError';
import * as truckPosterService from './truck-poster.service';

/**
 * POST /api/v1/trucks/whatsapp-partner-poster
 * Used by Website Floating WhatsApp Modal ("Become a Driver Partner")
 */
export async function generateWhatsAppPartnerPoster(req: Request, res: Response, next: NextFunction) {
  try {
    const { name, phone, email, city, state, vehicleType, vehicleNumber, preferredLang } = req.body || {};
    if (!name || !phone || !city) {
      throw AppError.badRequest('Name, 10-digit mobile number, and city are required.');
    }

    const result = await truckPosterService.createOrUpdateTruckPoster({
      driverName: name,
      phone,
      email,
      city,
      state,
      vehicleType,
      vehicleNumber,
      sourceChannel: 'WHATSAPP_PARTNER',
      preferredLang,
    });

    sendCreated(res, result, 'Truck QR poster and print sticker generated');
  } catch (err) {
    next(err);
  }
}

/**
 * GET /api/v1/trucks/driver/my-poster
 * Authenticated endpoint for Driver App (after onboarding & inside Profile screen)
 */
export async function getMyDriverPoster(req: Request, res: Response, next: NextFunction) {
  try {
    const data = await truckPosterService.getOrCreatePosterForDriverUser(req.user!.id);
    sendSuccess(res, data, 'Driver truck poster loaded');
  } catch (err) {
    next(err);
  }
}

/**
 * GET /api/v1/trucks/:slug
 * Public endpoint backing https://gomytruck.com/t/:truckSlug
 */
export async function getPublicTruckShowcase(req: Request, res: Response, next: NextFunction) {
  try {
    res.setHeader('Cache-Control', 'no-store');
    const slug = String(req.params.slug || '');
    const src = req.query.src ? String(req.query.src) : undefined;
    const ua = req.headers['user-agent'];
    const data = await truckPosterService.getPublicTruckShowcase(slug, src, ua);
    sendSuccess(res, data, 'Truck profile loaded');
  } catch (err) {
    next(err);
  }
}

/**
 * POST /api/v1/trucks/:slug/book
 * Shipper clicks "Book This Truck" on /t/:truckSlug
 */
export async function bookViaTruckQr(req: Request, res: Response, next: NextFunction) {
  try {
    const slug = String(req.params.slug || '');
    const data = await truckPosterService.bookViaTruckQr(slug, req.body || {});
    sendCreated(res, data, 'Booking request sent for this truck');
  } catch (err) {
    next(err);
  }
}

/**
 * GET /api/v1/trucks/:slug/poster.png
 */
export async function downloadPosterPng(req: Request, res: Response, next: NextFunction) {
  try {
    const slug = String(req.params.slug || '');
    const { buffer, mimeType, filename } = await truckPosterService.renderTruckAssetBuffer(slug, 'png');
    res.setHeader('Content-Type', mimeType);
    res.setHeader('Content-Disposition', `attachment; filename="${filename}"`);
    res.send(buffer);
  } catch (err) {
    next(err);
  }
}

/**
 * GET /api/v1/trucks/:slug/sticker.pdf
 */
export async function downloadStickerPdf(req: Request, res: Response, next: NextFunction) {
  try {
    const slug = String(req.params.slug || '');
    const { buffer, mimeType, filename } = await truckPosterService.renderTruckAssetBuffer(slug, 'pdf');
    res.setHeader('Content-Type', mimeType);
    res.setHeader('Content-Disposition', `attachment; filename="${filename}"`);
    res.send(buffer);
  } catch (err) {
    next(err);
  }
}
