import express, { Application } from 'express';
import cors from 'cors';
import helmet from 'helmet';
import morgan from 'morgan';
import compression from 'compression';
import { rateLimit } from 'express-rate-limit';
import { env } from '@config/env';
import { prisma } from '@shared/db/prisma';
import { getRedis } from '@config/redis';
import { globalErrorHandler, notFoundHandler } from '@shared/errors/errorHandler';
import { logger } from '@shared/logger';

import { authRouter } from '@modules/auth/auth.router';
import { userRouter } from '@modules/user/user.router';
import { bookingRouter } from '@modules/booking/booking.router';
import { walletRouter } from '@modules/wallet/wallet.router';
import { paymentRouter } from '@modules/payment/payment.router';
import { pricingRouter } from '@modules/pricing/pricing.router';

import { rewardsRouter } from '@modules/rewards/rewards.router';
import { fleetRouter } from '@modules/fleet/fleet.router';
import { fleetOwnerRouter } from '@modules/fleet-owner/fleet-owner.router';
import { supportRouter } from '@modules/support/support.router';
import { mapsRouter } from '@modules/maps/maps.router';
import { notificationRouter } from '@modules/notifications/notification.router';
import { uploadRouter } from '@modules/upload/upload.router';
import { announcementRouter } from '@modules/announcement/announcement.router';
// [PAUSED - ULIP DEPRECATION] import { ulipRouter } from '@modules/ulip/ulip.router';
import { subscriptionRouter } from '@modules/subscription/subscription.router';
import { adminRouter } from '@modules/admin/admin.router';
import { workforceRouter } from '@modules/workforce/workforce.router';
import { marketplaceRouter } from '@modules/marketplace/marketplace.router';
import { driverWalletRouter } from '@modules/driver-wallet/driver-wallet.router';
import { fleetWalletRouter }  from '@modules/fleet-wallet/fleet-wallet.router';
import { publicLeadsRouter, adminLeadsRouter } from '@modules/leads/leads.router';
import { publicContactRouter, adminContactRouter } from '@modules/contact/contact.router';
import { formDriverLeadRouter } from '@modules/form-driver-leads/form-driver-leads.router';
import { formGigLeadRouter } from '@modules/form-gig-leads/form-gig-leads.router';
import { gigRouter } from '@modules/gig/gig.router';
import { leadUnlockRouter } from '@modules/lead-unlock/lead-unlock.router';
import { sentryErrorHandler } from '@config/sentry';
import { razorpayWebhook, cashfreeWebhook } from '@modules/payment/payment.controller';
import { handleRazorpayXWebhook } from '@modules/webhooks/webhooks.controller';
import { brokerRouter } from '@modules/broker/broker.router';
import { telemetryRouter } from '@modules/telemetry/telemetry.router';
import { appVersionRouter } from '@modules/app-version/app-version.router';
import { truckPosterRouter } from '@modules/truck-poster/truck-poster.router';
import { publicLoadsRouter } from '@modules/public-loads/public-loads.router';
import { accountDeletionRouter } from '@modules/account-deletion/account-deletion.router';
import { talentRouter, talentInternalSyncRouter } from '@modules/talent/talent.router';
import { idempotencyMiddleware } from '@shared/middleware/idempotency.middleware';
import { correlationMiddleware } from '@shared/middleware/correlation.middleware';

export function createApp(): Application {
  const app = express();
  app.set('trust proxy', 1);

  // Point 9: Initialize operation ID & request correlation context at entrypoint
  app.use(correlationMiddleware());

  if (env.NODE_ENV === 'production') {
    app.use((req, res, next) => {
      const proto = req.headers['x-forwarded-proto'];
      const isHttps = Array.isArray(proto)
        ? proto[0] === 'https'
        : proto === 'https';
      if (!isHttps) {
        return res.redirect(301, `https://${req.headers.host}${req.url}`);
      }
      next();
    });
  }

  app.use(helmet());

  const allowedOrigins = env.ALLOWED_ORIGINS.split(',').map((o) => o.trim()).filter(Boolean);
  app.use(cors({
    origin: env.NODE_ENV === 'production' ? allowedOrigins : '*',
    credentials: true,
    methods: ['GET', 'POST', 'PUT', 'PATCH', 'DELETE', 'OPTIONS'],
    allowedHeaders: [
      'Content-Type',
      'Authorization',
      'X-Requested-With',
      'Idempotency-Key',
      'X-Idempotency-Key',
      'X-Operation-Id',
      'x-operation-id',
      'X-Request-Id',
      'x-request-id',
      'X-Correlation-Id',
      'x-correlation-id',
    ],
    exposedHeaders: ['X-Operation-Id', 'X-Request-Id'],
  }));

  app.post(
    '/api/v1/payments/webhook',
    express.raw({ type: 'application/json' }),
    razorpayWebhook,
  );

  app.post(
    '/api/v1/payments/cashfree-webhook',
    express.raw({ type: ['application/json', '*/*'] }),
    cashfreeWebhook,
  );

  app.post(
    '/api/v1/webhooks/razorpayx',
    express.raw({ type: 'application/json' }),
    handleRazorpayXWebhook,
  );

  app.use(express.json({
    limit: '10mb',
    verify: (req: any, _res, buf) => {
      if (req.originalUrl && req.originalUrl.startsWith('/api/v1/internal/talent-sync')) {
        req.rawBody = buf.toString('utf8');
      }
    },
  }));
  app.use(express.urlencoded({ extended: true, limit: '10mb' }));
  app.use(compression());
  app.use(idempotencyMiddleware());

  if (env.NODE_ENV !== 'test') {
    app.use(morgan('combined', {
      stream: { write: (msg: string) => logger.info(msg.trim()) },
    }));
  }

  const globalLimiter = rateLimit({
    windowMs: 15 * 60 * 1000,
    max: 1000,
    standardHeaders: true,
    legacyHeaders: false,
    message: { success: false, message: 'Too many requests, please try again later.', code: 'RATE_LIMITED' },
  });
  app.use('/api', globalLimiter);

  const authLimiter = rateLimit({
    windowMs: 15 * 60 * 1000,
    max: 20,
    standardHeaders: true,
    legacyHeaders: false,
    message: { success: false, message: 'Too many login attempts. Please wait 15 minutes.', code: 'RATE_LIMITED' },
  });
  app.use('/api/v1/auth/verify-otp', authLimiter);

  const adminAuthLimiter = rateLimit({
    windowMs: 15 * 60 * 1000,
    max: 10,
    standardHeaders: true,
    legacyHeaders: false,
    message: { success: false, message: 'Too many admin login attempts. Please wait 15 minutes.', code: 'RATE_LIMITED' },
  });
  app.use('/api/v1/admin/auth', adminAuthLimiter);

  const podOtpLimiter = rateLimit({
    windowMs: 5 * 60 * 1000,
    max: 5,
    standardHeaders: true,
    legacyHeaders: false,
    message: { success: false, message: 'Too many delivery verification attempts. Please wait 5 minutes.', code: 'RATE_LIMITED' },
  });
  app.use('/api/v1/bookings', (req, res, next) => {
    if (req.method === 'POST' && req.path.includes('/pod')) {
      return podOtpLimiter(req, res, next);
    }
    next();
  });

  app.get('/health', async (_req, res) => {
    try {
      await prisma.$queryRaw`SELECT 1`;
      await getRedis().ping();
      
      res.status(200).json({
        status: 'ok',
        app: env.APP_NAME,
        env: env.NODE_ENV,
        database: 'connected',
        redis: 'connected',
        timestamp: new Date().toISOString(),
      });
    } catch (error) {
      logger.error('Health check failed:', { error });
      res.status(503).json({
        status: 'error',
        message: 'Service Unavailable - Dependency failure',
        timestamp: new Date().toISOString(),
      });
    }
  });

  app.use('/api/v1/auth', authRouter);
  app.use('/api/v1/users', userRouter);
  app.use('/api/v1/user', userRouter);
  app.use('/api/v1/bookings', bookingRouter);
  app.use('/api/v1/wallet', walletRouter);
  app.use('/api/v1/payments', paymentRouter);
  app.use('/api/v1/pricing', pricingRouter);
  app.use('/api/v1/form-driver-leads', formDriverLeadRouter);
  app.use('/api/v1/form-gig-leads', formGigLeadRouter);

  app.use('/api/v1/rewards', rewardsRouter);
  app.use('/api/v1/fleet', fleetRouter);
  app.use('/api/v1/fleet-owners', fleetOwnerRouter);
  app.use('/api/v1/support', supportRouter);
  app.use('/api/v1/maps', mapsRouter);
  app.use('/api/v1/notifications', notificationRouter);
  app.use('/api/v1/announcements', announcementRouter);
  app.use('/api/v1/upload', uploadRouter);
  // [PAUSED - ULIP DEPRECATION] app.use('/api/v1/ulip', ulipRouter);
  app.use('/api/v1/subscription', subscriptionRouter);
  app.use('/api/v1/admin',        adminRouter);
  app.use('/api/v1/workforce',    workforceRouter);
  app.use('/api/v1/marketplace',  marketplaceRouter);
  app.use('/api/v1/driver-wallet', driverWalletRouter);
  app.use('/api/v1/fleet-wallet',  fleetWalletRouter);
  app.use('/api/v1/gig', gigRouter);
  app.use('/api/v1/gigs', gigRouter);
  app.use('/api/v1/lead-unlock', leadUnlockRouter);
  app.use('/api/v1/broker', brokerRouter);
  app.use('/api/v1/telemetry', telemetryRouter);
  app.use('/api/v1/app-version', appVersionRouter);
  app.use('/api/v1/trucks', truckPosterRouter);
  app.use('/api/v1/public/loads', publicLoadsRouter);
  app.use('/api/v1/account-deletion-requests', accountDeletionRouter);
  app.use('/api/v1/talent', talentRouter);
  app.use('/api/v1/internal/talent-sync', talentInternalSyncRouter);

  // Leads
  app.use('/api/v1/leads', publicLeadsRouter);
  app.use('/api/v1/admin/leads', adminLeadsRouter);

  // Contact
  app.use('/api/v1/contact', publicContactRouter);
  app.use('/api/v1/admin/contact-messages', adminContactRouter);

  app.use(notFoundHandler);
  app.use(sentryErrorHandler);
  app.use(globalErrorHandler);

  return app;
}
