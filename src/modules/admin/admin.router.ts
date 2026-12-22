/**
 * admin.router.ts — All /api/v1/admin/* routes
 *
 * Auth structure:
 *   - /auth/login, /auth/forgot-password, /auth/reset-password, /auth/refresh
 *     → PUBLIC (no JWT required — these ARE the auth endpoints)
 *   - All other routes → authenticate + requireRole('ADMIN')
 */

import { Router } from 'express';
import { authenticate, requireRole } from '@shared/middleware/auth.middleware';
import { validate } from '@shared/middleware/validate';
import * as ctrl from './admin.controller';
import {
  loginSchema, forgotPasswordSchema, resetPasswordSchema, refreshSchema,
} from './admin.schema';

export const adminRouter = Router();

// ── Auth (PUBLIC — no JWT required) ──────────────────────────────────────────
adminRouter.post('/auth/login',          validate(loginSchema),          ctrl.login);
adminRouter.post('/auth/refresh',        validate(refreshSchema),        ctrl.refresh);
adminRouter.post('/auth/logout',                                          ctrl.logout);
adminRouter.post('/auth/forgot-password',validate(forgotPasswordSchema), ctrl.forgotPassword);
adminRouter.post('/auth/reset-password', validate(resetPasswordSchema),  ctrl.resetPassword);

// ── Auth guard applied to ALL routes below ────────────────────────────────────
adminRouter.use(authenticate, requireRole('ADMIN'));

// ── Auth — Protected ─────────────────────────────────────────────────────────
adminRouter.get('/auth/me', ctrl.getMe);

// ── Dashboard ─────────────────────────────────────────────────────────────────
adminRouter.get('/dashboard/stats',          ctrl.getDashboardStats);
adminRouter.get('/dashboard/revenue-trend',  ctrl.getRevenueTrend);
adminRouter.get('/dashboard/alerts',         ctrl.getDashboardAlerts);

// ── Bookings ──────────────────────────────────────────────────────────────────
adminRouter.get('/bookings/export',                   ctrl.exportBookings);  // BEFORE /:id
adminRouter.get('/bookings',                          ctrl.listBookings);
adminRouter.get('/bookings/:id',                      ctrl.getBooking);
adminRouter.get('/bookings/:id/matched-drivers',      ctrl.getMatchedDriversForBooking);
adminRouter.post('/bookings/:id/assign-driver',       ctrl.assignDriver);
adminRouter.post('/bookings/:id/assign-agent-driver', ctrl.assignAgentDriver);
adminRouter.post('/bookings/:id/cancel',              ctrl.cancelBooking);
adminRouter.post('/bookings/:id/refund',              ctrl.refundBooking);

// ── Driver Bids (Marketplace) ──────────────────────────────────────────
adminRouter.get('/driver-bids/export',                ctrl.exportDriverBids); // BEFORE /:id
adminRouter.get('/driver-bids',                       ctrl.listDriverBids);
adminRouter.get('/driver-bids/:id',                   ctrl.getDriverBidById);

// ── Manual / Offline Bookings ─────────────────────────────────────────────────
import * as manualBookingCtrl from '@modules/manual-booking/manual-booking.controller';
adminRouter.get('/manual-bookings/export',            manualBookingCtrl.exportManualBookingsCsv);  // BEFORE /:id
adminRouter.get('/manual-bookings',                   manualBookingCtrl.listManualBookings);
adminRouter.post('/manual-bookings',                  manualBookingCtrl.createManualBooking);
adminRouter.get('/manual-bookings/:id',               manualBookingCtrl.getManualBookingById);
adminRouter.get('/manual-bookings/:id/matched-drivers', manualBookingCtrl.getMatchedDrivers);
adminRouter.patch('/manual-bookings/:id',             manualBookingCtrl.updateManualBooking);
adminRouter.delete('/manual-bookings/:id',            manualBookingCtrl.deleteManualBooking);

// ── Users ─────────────────────────────────────────────────────────────────────
adminRouter.get('/users',                             ctrl.listUsers);
adminRouter.get('/users/:id',                         ctrl.getUser);
adminRouter.patch('/users/:id/status',                ctrl.setUserStatus);
adminRouter.delete('/users/:id/sessions',             ctrl.forceLogoutUser);
adminRouter.post('/users/:id/wallet-credit',          ctrl.creditWallet);
adminRouter.delete('/users/:id/soft',                 ctrl.softDeleteUser);
adminRouter.delete('/users/:id/hard',                 ctrl.hardDeleteUser);
adminRouter.post('/users/bulk-hard',                  ctrl.bulkHardDeleteUsers);

// ── Drivers ───────────────────────────────────────────────────────────────────
adminRouter.get('/drivers/stats',                                      ctrl.getDriverStats);
adminRouter.get('/drivers/pending-count',                              ctrl.getPendingDriverDocumentsCount);
adminRouter.get('/driver-documents/pending-count',                     ctrl.getPendingDriverDocumentsCount);
adminRouter.get('/drivers',                                          ctrl.listDrivers);
adminRouter.post('/drivers/convert-lead/:id',                         ctrl.convertLeadToDriver);
adminRouter.post('/drivers/reject-lead/:id',                          ctrl.rejectLeadFromVerification);
adminRouter.get('/drivers/:id',                                      ctrl.getDriver);
adminRouter.patch('/drivers/:id/documents/:docId/status',            ctrl.updateDocStatus);
adminRouter.patch('/drivers/:id/doc-verified',                       ctrl.setDocVerified);
adminRouter.get('/drivers/:id/verification-logs',                    ctrl.getDriverVerifLogs);
adminRouter.patch('/drivers/:id/block',                              ctrl.blockDriver);
adminRouter.patch('/drivers/:id/status-override',                    ctrl.overrideDriverStatus);
adminRouter.delete('/drivers/:id/soft',                              ctrl.softDeleteDriver);
adminRouter.delete('/drivers/:id/hard',                              ctrl.hardDeleteDriver);
adminRouter.post('/drivers/bulk-hard',                               ctrl.bulkHardDeleteDrivers);

// ── Fleet Owners ──────────────────────────────────────────────────────────────
adminRouter.get('/fleet-owners',                      ctrl.listFleetOwners);
adminRouter.get('/fleet-owners/:id',                  ctrl.getFleetOwner);
adminRouter.patch('/fleet-owners/:id/status',         ctrl.setFleetOwnerStatus);
adminRouter.post('/fleet-owners/:id/wallet-credit',   ctrl.creditFleetOwnerWallet);
adminRouter.delete('/fleet-owners/:id/soft',          ctrl.softDeleteFleetOwner);
adminRouter.delete('/fleet-owners/:id/hard',          ctrl.hardDeleteFleetOwner);
adminRouter.post('/fleet-owners/bulk-hard',           ctrl.bulkHardDeleteFleetOwners);

// ── Workforce & Gigs ──────────────────────────────────────────────────────────
import * as workforceAdminCtrl from '@modules/workforce/workforce.admin.controller';
import * as gigCtrl from '@modules/gig/gig.controller';
adminRouter.get('/workforce',                         workforceAdminCtrl.listWorkforce);
adminRouter.get('/workforce/:id',                     workforceAdminCtrl.getWorker);
adminRouter.patch('/workforce/:id/bank',              workforceAdminCtrl.updateWorkerBankDetails);
adminRouter.patch('/workforce/:id/suspend',           workforceAdminCtrl.suspendWorker);
adminRouter.patch('/workforce/:id/revoke-verification', workforceAdminCtrl.revokeVerification);
adminRouter.delete('/workforce/:id/soft',             workforceAdminCtrl.softDeleteWorker);
adminRouter.delete('/workforce/:id/hard',             workforceAdminCtrl.hardDeleteWorker);
adminRouter.post('/workforce/bulk-hard',              workforceAdminCtrl.bulkHardDeleteWorkers);
adminRouter.get('/workforce-bookings',                gigCtrl.getAllGigsAdmin);
adminRouter.get('/workforce-bookings/:id',            gigCtrl.getGigByIdAdmin);
adminRouter.get('/gigs',                              gigCtrl.getAllGigsAdmin);
adminRouter.get('/gigs/:id',                          gigCtrl.getGigByIdAdmin);

// ── Fleet Trucks ──────────────────────────────────────────────────────────────
adminRouter.get('/fleet-trucks/expiring',             ctrl.getExpiringTrucks);  // BEFORE /:id
adminRouter.get('/fleet-trucks',                      ctrl.listFleetTrucks);
adminRouter.delete('/fleet-trucks/:id/hard',          ctrl.hardDeleteFleetTruck);
adminRouter.post('/fleet-trucks/bulk-hard',           ctrl.bulkHardDeleteFleetTrucks);

// ── Finance ───────────────────────────────────────────────────────────────────
adminRouter.get('/finance/revenue',                       ctrl.getRevenue);
adminRouter.get('/finance/driver-earnings',               ctrl.listDriverEarnings);
adminRouter.patch('/finance/driver-earnings/:id/mark-paid', ctrl.markEarningPaid);
adminRouter.get('/finance/fleet-earnings',                ctrl.listFleetEarnings);
adminRouter.get('/finance/subscriptions',                 ctrl.listSubscriptions);
adminRouter.patch('/finance/subscriptions/:id',           ctrl.updateSubscription);
adminRouter.get('/finance/wallet-transactions',           ctrl.listWalletTransactions);

// ── Support Tickets ───────────────────────────────────────────────────────────
adminRouter.get('/support/tickets',                   ctrl.listTickets);
adminRouter.get('/support/tickets/:id',               ctrl.getTicket);
adminRouter.post('/support/tickets/:id/reply',        ctrl.replyTicket);
adminRouter.patch('/support/tickets/:id/status',      ctrl.setTicketStatus);

// ── Pricing Engine (v2) ───────────────────────────────────────────────────────
adminRouter.get('/pricing/vehicles',                  ctrl.listPricingVehicles);
adminRouter.patch('/pricing/vehicles/:vehicleType',   ctrl.updatePricingVehicle);
adminRouter.get('/pricing/config',                    ctrl.listPricingConfig);
adminRouter.patch('/pricing/config/:key',             ctrl.updatePricingConfig);
adminRouter.get('/pricing/commission',                ctrl.getCommissionRate);
adminRouter.patch('/pricing/commission',              ctrl.setCommissionRate);
adminRouter.get('/pricing/fuel',                      ctrl.getFuelStatus);
adminRouter.patch('/pricing/fuel',                    ctrl.updateFuelPrice);
adminRouter.get('/pricing/audit-log',                 ctrl.getPricingAuditLog);
adminRouter.get('/pricing/subsidies',                 ctrl.getPricingSubsidies);
// Legacy (kept for backward compat — maps to new vehicle endpoint)
adminRouter.get('/pricing',                           ctrl.listPricingVehicles);
adminRouter.patch('/pricing/:vehicleType',            ctrl.updatePricingVehicle);
adminRouter.get('/announcements',                     ctrl.listAnnouncements);
adminRouter.post('/announcements',                    ctrl.createAnnouncement);
adminRouter.patch('/announcements/:id',               ctrl.editAnnouncement);
adminRouter.delete('/announcements/:id',              ctrl.removeAnnouncement);
adminRouter.post('/notifications/broadcast',          ctrl.sendBroadcast);

// ── ULIP Audit Logs ───────────────────────────────────────────────────────────
adminRouter.get('/ulip-logs',                         ctrl.listUlipLogs);
adminRouter.get('/ulip-logs/:id',                     ctrl.getUlipLog);

// ── System ────────────────────────────────────────────────────────────────────
adminRouter.get('/system/health',                     ctrl.systemHealth);

// ── Driver Wallet & Commission Management ─────────────────────────────────────
import {
  adminListDriverWallets,
  adminRecordCashCollection,
  adminListWithdrawals,
  adminCompleteWithdrawalManually,
  adminRetryWithdrawal,
} from '@modules/driver-wallet/driver-wallet.controller';

adminRouter.get('/driver-wallets',                    adminListDriverWallets);
adminRouter.post('/cash-collection',                  adminRecordCashCollection);
adminRouter.get('/withdrawals',                       adminListWithdrawals);
adminRouter.patch('/withdrawals/:id/complete',        adminCompleteWithdrawalManually);
adminRouter.patch('/withdrawals/:id/retry',           adminRetryWithdrawal);

//  Gamification & Badges 
import * as gamificationCtrl from './gamification.admin.controller';
adminRouter.get('/gamification/badges', gamificationCtrl.listBadges);
adminRouter.post('/gamification/badges', gamificationCtrl.createBadge);
adminRouter.patch('/gamification/badges/:id', gamificationCtrl.updateBadge);
adminRouter.get('/gamification/stats', gamificationCtrl.getGamificationStats);

//  Training & Learning  
import { trainingAdminController } from '@modules/training/training.admin.controller';
adminRouter.get('/training/courses', (req, res) => trainingAdminController.getCourses(req, res));
adminRouter.post('/training/courses', (req, res) => trainingAdminController.createCourse(req, res));
adminRouter.patch('/training/courses/:id', (req, res) => trainingAdminController.updateCourse(req, res));
adminRouter.delete('/training/courses/:id', (req, res) => trainingAdminController.deleteCourse(req, res));
adminRouter.get('/training/stats', (req, res) => trainingAdminController.getStats(req, res));

//  Workforce Verification 
import { VerifyWorkerDocumentSchema } from './admin.schema';
adminRouter.get('/worker-documents/pending-count', ctrl.getPendingWorkerDocumentsCount);
adminRouter.get('/worker-documents/pending', ctrl.getPendingWorkerDocuments);
adminRouter.post('/worker-documents/:workerId/verify', validate(VerifyWorkerDocumentSchema), ctrl.verifyWorkerDocuments);
adminRouter.post('/worker-documents/convert-lead/:leadId', ctrl.convertGigLead);
adminRouter.post('/worker-documents/reject-lead/:leadId', ctrl.rejectGigLead);
adminRouter.post('/workforce/:workerId/wallet-credit', ctrl.creditWorkerWallet);

// ── Reconciliation & Exception Queue (Point 6) ────────────────────────────────
import * as reconCtrl from '@modules/reconciliation/reconciliation.controller';
adminRouter.post('/reconciliation/run', reconCtrl.runReconciliationNow);
adminRouter.get('/reconciliation/exceptions', reconCtrl.listExceptions);
adminRouter.get('/reconciliation/exceptions/:id', reconCtrl.getExceptionById);
adminRouter.post('/reconciliation/exceptions/:id/resolve', reconCtrl.resolveException);

// ── Account Deletion & Retention Requests ─────────────────────────────────────
adminRouter.get('/deletion-requests', ctrl.listAccountDeletionRequests);
adminRouter.patch('/deletion-requests/:id', ctrl.updateAccountDeletionRequest);

