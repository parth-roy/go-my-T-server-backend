import { Request, Response, NextFunction } from 'express';
import { prisma } from '@shared/db/prisma';
import { AppError } from '@shared/errors/AppError';
import { sendSuccess } from '@shared/utils/response';
import { z } from 'zod';
import { s3Service } from '@modules/upload/upload.service';
import * as adminService from '@modules/admin/admin.service';
import { deleteEntitySchema, bulkDeleteSchema } from '@modules/admin/admin.schema';

const workforceQuerySchema = z.object({
  page: z.coerce.number().min(1).default(1),
  limit: z.coerce.number().min(1).max(10000).default(25),
  search: z.string().optional(),
  status: z.enum(['OFFLINE', 'AVAILABLE', 'ON_JOB']).optional(),
  isDocVerified: z.coerce.boolean().optional(),
  bankVerified: z.coerce.boolean().optional(),
  isActive: z.coerce.boolean().optional(),
});

export const listWorkforce = async (req: Request, res: Response, next: NextFunction) => {
  try {
    const q = workforceQuerySchema.parse(req.query);
    const where: any = {};
    if (q.status) where.status = q.status;
    if (q.isDocVerified !== undefined) where.isDocVerified = q.isDocVerified;
    if (q.bankVerified !== undefined) where.bankVerified = q.bankVerified;
    if (q.isActive !== undefined) where.isActive = q.isActive;
    if (q.search) {
      where.OR = [
        { user: { name: { contains: q.search, mode: 'insensitive' } } },
        { user: { phone: { contains: q.search } } },
      ];
    }

    const [total, workers] = await Promise.all([
      prisma.worker.count({ where }),
      prisma.worker.findMany({
        where,
        skip: (q.page - 1) * q.limit,
        take: q.limit,
        include: {
          user: { select: { id: true, name: true, phone: true, email: true, profileImageUrl: true, isActive: true } },
          workerWallet: { select: { cachedBalance: true } },
          documents: { select: { status: true, type: true } },
          _count: { select: { jobAssignments: true } },
        },
        orderBy: { createdAt: 'desc' },
      }),
    ]);

    sendSuccess(res, {
      total,
      page: q.page,
      limit: q.limit,
      totalPages: Math.ceil(total / q.limit),
      data: workers,
    });
  } catch (err) { next(err); }
};


export const getWorker = async (req: Request, res: Response, next: NextFunction) => {
  try {
    const id = req.params.id as string;
    const worker = await prisma.worker.findUnique({
      where: { id },
      include: {
        user: { select: { name: true, phone: true, email: true, profileImageUrl: true } },
        documents: true,
        _count: { select: { jobAssignments: true } },
      },
    });
    if (!worker) throw AppError.notFound('Worker not found');
    const resolvedDocs = await s3Service.resolveDocumentsUrls(worker.documents);
    sendSuccess(res, { ...worker, documents: resolvedDocs });
  } catch (err) { next(err); }
};

export const updateWorkerBankDetails = async (req: Request, res: Response, next: NextFunction) => {
  try {
    const id = req.params.id as string;
    const schema = z.object({
      bankAccountNo: z.string().min(5).max(30),
      bankIfsc: z.string().regex(/^[A-Z]{4}0[A-Z0-9]{6}$/, 'Invalid IFSC code'),
      bankName: z.string().min(2),
      bankAccountHolderName: z.string().min(2),
      bankVerified: z.boolean().optional(),
    });
    const body = schema.parse(req.body);

    const worker = await prisma.worker.findUnique({ where: { id } });
    if (!worker) throw AppError.notFound('Worker not found');

    const updated = await prisma.worker.update({
      where: { id },
      data: {
        bankAccountNo: body.bankAccountNo,
        bankIfsc: body.bankIfsc.toUpperCase(),
        bankName: body.bankName,
        bankAccountHolderName: body.bankAccountHolderName,
        bankVerified: body.bankVerified !== undefined ? body.bankVerified : worker.bankVerified,
      },
    });

    sendSuccess(res, updated);
  } catch (err) { next(err); }
};

export const suspendWorker = async (req: Request, res: Response, next: NextFunction) => {
  try {
    const id = req.params.id as string;
    const { isActive } = req.body;
    
    const worker = await prisma.worker.findUnique({ where: { id } });
    if (!worker) throw AppError.notFound('Worker not found');

    const updated = await prisma.worker.update({
      where: { id },
      data: { isActive: !!isActive },
    });
    import('@modules/booking-reminder/mmt-worker-matcher')
      .then((m) => m.invalidateVerifiedWorkersCache())
      .catch(() => {});
    sendSuccess(res, updated);
  } catch (err) { next(err); }
};

export const revokeVerification = async (req: Request, res: Response, next: NextFunction) => {
  try {
    const id = req.params.id as string;
    const worker = await prisma.worker.findUnique({ where: { id } });
    if (!worker) throw AppError.notFound('Worker not found');

    // Revoke verification and set documents to pending so they can be re-evaluated
    const updated = await prisma.worker.update({
      where: { id },
      data: { isDocVerified: false },
    });

    await prisma.workerDocument.updateMany({
      where: { workerId: id },
      data: { status: 'PENDING' },
    });

    import('@modules/booking-reminder/mmt-worker-matcher')
      .then((m) => m.invalidateVerifiedWorkersCache())
      .catch(() => {});

    sendSuccess(res, updated);
  } catch (err) { next(err); }
};

export const softDeleteWorker = async (req: Request, res: Response, next: NextFunction) => {
  try {
    const { reason } = deleteEntitySchema.parse(req.body);
    sendSuccess(res, await adminService.softDeleteWorker(req.params.id as string, reason));
  } catch (err) { next(err); }
};

export const hardDeleteWorker = async (req: Request, res: Response, next: NextFunction) => {
  try {
    const { reason } = deleteEntitySchema.parse(req.body);
    sendSuccess(res, await adminService.hardDeleteWorker(req.params.id as string, reason));
  } catch (err) { next(err); }
};

export const bulkHardDeleteWorkers = async (req: Request, res: Response, next: NextFunction) => {
  try {
    const input = bulkDeleteSchema.parse(req.body);
    let ids = input.ids || [];

    if (input.selectAllFiltered && input.filter) {
      const q = workforceQuerySchema.parse(input.filter);
      const where: any = {};
      if (q.status) where.status = q.status;
      if (q.isDocVerified !== undefined) where.isDocVerified = q.isDocVerified;
      if (q.bankVerified !== undefined) where.bankVerified = q.bankVerified;
      if (q.isActive !== undefined) where.isActive = q.isActive;
      if (q.search) {
        where.OR = [
          { user: { name: { contains: q.search, mode: 'insensitive' } } },
          { user: { phone: { contains: q.search } } },
        ];
      }
      const workers = await prisma.worker.findMany({ where, select: { id: true } });
      ids = workers.map(w => w.id);
    }

    if (ids.length === 0) {
      return sendSuccess(res, { deletedCount: 0, skippedCount: 0, skipped: [] });
    }

    sendSuccess(res, await adminService.bulkHardDeleteWorkers(ids, input.reason));
  } catch (err) { next(err); }
};

