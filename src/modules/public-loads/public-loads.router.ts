import { Router, Request, Response, NextFunction } from 'express';
import { createRateLimiter } from '@shared/middleware/rateLimiter';
import {
  getPublicLoadDetail,
  getPublicLoadFacets,
  getPublicSummaryMarkdown,
  listPublicLoads,
} from './public-loads.service';

export const publicLoadsRouter = Router();

// Strict crawler-safe rate limiter: 60 req/min per IP
const publicLoadsLimiter = createRateLimiter(60 * 1000, 60, 'Too many load board requests, please retry shortly.');
publicLoadsRouter.use(publicLoadsLimiter);

/** GET /api/v1/public/loads — Sanitized, anonymized public load listings */
publicLoadsRouter.get('/', async (req: Request, res: Response, next: NextFunction) => {
  try {
    const result = await listPublicLoads({
      state: req.query.state as string | undefined,
      city: req.query.city as string | undefined,
      origin: req.query.origin as string | undefined,
      destination: req.query.destination as string | undefined,
      vehicle: req.query.vehicle as string | undefined,
      goods: req.query.goods as string | undefined,
      urgency: req.query.urgency as string | undefined,
      returnForCity: req.query.returnForCity as string | undefined,
      search: req.query.search as string | undefined,
      sort: req.query.sort as string | undefined,
      page: Number(req.query.page) || 1,
      limit: Number(req.query.limit) || 24,
    });
    res.set('Cache-Control', 'public, max-age=30, s-maxage=60, stale-while-revalidate=120');
    res.status(200).json({ success: true, ...result });
  } catch (err) {
    next(err);
  }
});

/** GET /api/v1/public/loads/facets — Aggregated state/city/vehicle/corridor counts */
publicLoadsRouter.get('/facets', async (_req: Request, res: Response, next: NextFunction) => {
  try {
    const facets = await getPublicLoadFacets();
    res.set('Cache-Control', 'public, max-age=60, s-maxage=180, stale-while-revalidate=300');
    res.status(200).json({ success: true, data: facets });
  } catch (err) {
    next(err);
  }
});

/** GET /api/v1/public/loads/summary — Machine-readable JSON feed for AI agents & researchers */
publicLoadsRouter.get('/summary', async (_req: Request, res: Response, next: NextFunction) => {
  try {
    const facets = await getPublicLoadFacets();
    res.set('Cache-Control', 'public, max-age=120, s-maxage=300');
    res.status(200).json({
      success: true,
      source: 'GoMyTruck Public Load Board (https://gomytruck.com/loads)',
      privacyNote: 'Zero PII exposed — shipper contacts require verified onboarding.',
      data: facets,
    });
  } catch (err) {
    next(err);
  }
});

/** GET /api/v1/public/loads/summary.md — Lightweight Markdown feed for LLMs & agents */
publicLoadsRouter.get('/summary.md', async (_req: Request, res: Response, next: NextFunction) => {
  try {
    const md = await getPublicSummaryMarkdown();
    res.set('Content-Type', 'text/markdown; charset=utf-8');
    res.set('Cache-Control', 'public, max-age=120, s-maxage=300');
    res.status(200).send(md);
  } catch (err) {
    next(err);
  }
});

/** GET /api/v1/public/loads/:slugOrId — Single anonymized load detail */
publicLoadsRouter.get('/:slugOrId', async (req: Request, res: Response, next: NextFunction) => {
  try {
    const detail = await getPublicLoadDetail(String(req.params.slugOrId));
    if (detail.expired) {
      res.set('Cache-Control', 'public, max-age=30');
      res.status(410).json({
        success: false,
        expired: true,
        message: 'This load has been filled or expired. Browse similar active loads below.',
        similarLoads: detail.similarLoads,
      });
      return;
    }
    res.set('Cache-Control', 'public, max-age=30, s-maxage=60');
    res.status(200).json({ success: true, ...detail });
  } catch (err) {
    next(err);
  }
});
