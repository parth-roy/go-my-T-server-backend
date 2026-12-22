import { Request, Response, NextFunction } from 'express';
import * as TalentService from './talent.service';
import * as TalentSyncService from './talent-sync.service';
import { verifySyncSignature } from './talent-utils';

export async function listTalent(req: Request, res: Response, next: NextFunction) {
  try {
    const result = await TalentService.listPublicTalent({
      state: typeof req.query.state === 'string' ? req.query.state : undefined,
      city: typeof req.query.city === 'string' ? req.query.city : undefined,
      category: typeof req.query.category === 'string' ? req.query.category : undefined,
      verificationStatus:
        typeof req.query.verificationStatus === 'string'
          ? req.query.verificationStatus
          : undefined,
      availability:
        typeof req.query.availability === 'string' ? req.query.availability : undefined,
      search: typeof req.query.search === 'string' ? req.query.search : undefined,
      page: Number(req.query.page) || 1,
      limit: Number(req.query.limit) || 18,
    });
    res.json({ success: true, data: result });
  } catch (err) {
    next(err);
  }
}

export async function getFacets(_req: Request, res: Response, next: NextFunction) {
  try {
    const data = await TalentService.getPublicTalentFacets();
    res.json({ success: true, data });
  } catch (err) {
    next(err);
  }
}

export async function getSitemapData(_req: Request, res: Response, next: NextFunction) {
  try {
    const data = await TalentService.getTalentSitemapData();
    res.json({ success: true, data });
  } catch (err) {
    next(err);
  }
}

export async function submitInquiry(req: Request, res: Response, next: NextFunction) {
  try {
    const data = await TalentService.submitTalentCallbackInquiry(req.body || {});
    res.status(201).json({ success: true, data });
  } catch (err) {
    next(err);
  }
}

function assertHmacAuth(req: Request, res: Response): boolean {
  const rawBody = (req as any).rawBody || JSON.stringify(req.body || {});
  const ts = req.header('X-Talent-Sync-Timestamp');
  const sig = req.header('X-Talent-Sync-Signature');
  const check = verifySyncSignature(rawBody, ts, sig, process.env.TALENT_SYNC_SECRET);
  if (!check.ok) {
    res.status(401).json({ success: false, message: check.reason || 'Unauthorized sync request' });
    return false;
  }
  return true;
}

export async function receiveSyncEvent(req: Request, res: Response, next: NextFunction) {
  try {
    if (!assertHmacAuth(req, res)) return;
    const { eventId, source, eventType, talentId, payload } = req.body || {};
    if (!eventId || !talentId || !eventType || !payload) {
      res.status(400).json({ success: false, message: 'Invalid sync event envelope' });
      return;
    }
    const result = await TalentSyncService.ingestInboundSyncEvent({
      eventId: String(eventId),
      source: source === 'ACS' ? 'ACS' : 'MM',
      eventType: eventType === 'TALENT_DELETE' ? 'TALENT_DELETE' : 'TALENT_UPSERT',
      talentId: String(talentId),
      payload,
    });
    res.json({ success: true, data: result });
  } catch (err) {
    next(err);
  }
}

export async function pullSyncChanges(req: Request, res: Response, next: NextFunction) {
  try {
    if (!assertHmacAuth(req, res)) return;
    const since = typeof req.query.since === 'string' ? req.query.since : undefined;
    const limit = Number(req.query.limit) || 50;
    const data = await TalentSyncService.getChangesSince(since, limit);
    res.json({ success: true, data });
  } catch (err) {
    next(err);
  }
}
