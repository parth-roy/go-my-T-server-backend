import { Request, Response, NextFunction } from 'express';
import { sendSuccess } from '@shared/utils/response';
import * as service from './account-deletion.service';

export async function createDeletionRequest(req: Request, res: Response, next: NextFunction) {
  try {
    const result = await service.recordAccountDeletionRequest(req.body, req.user?.id);
    sendSuccess(
      res,
      result,
      'Your account deletion request has been logged and sent to our support team.',
      201,
    );
  } catch (err) {
    next(err);
  }
}
