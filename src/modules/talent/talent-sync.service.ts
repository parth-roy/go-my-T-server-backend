import crypto from 'crypto';
import { prisma } from '@shared/db/prisma';
import { logger } from '@shared/logger';
import {
  CanonicalTalentPayload,
  deterministicTalentId,
  hashPhone,
  maskDisplayName,
  normalizeCategory,
  normalizeIndianPhone,
  signSyncPayload,
} from './talent-utils';

const ACS_WEBHOOK_URL = process.env.ACS_SYNC_WEBHOOK_URL || '';
const SYNC_SECRET = process.env.TALENT_SYNC_SECRET || '';

function extractWorkerCategories(preferredWork: string | null | undefined, preferredTypes: string[]): string[] {
  const found = new Set<string>();
  for (const t of preferredTypes || []) {
    if (t && String(t).trim()) found.add(normalizeCategory(t));
  }
  if (preferredWork && preferredWork.trim()) {
    if (preferredWork.trim().startsWith('{')) {
      try {
        const parsed = JSON.parse(preferredWork);
        if (Array.isArray(parsed.skills)) {
          for (const s of parsed.skills) {
            if (s) found.add(normalizeCategory(String(s)));
          }
        }
        if (parsed.primaryCategory) found.add(normalizeCategory(String(parsed.primaryCategory)));
        if (parsed.jobRole) found.add(normalizeCategory(String(parsed.jobRole)));
      } catch {
        // Ignore malformed JSON
      }
    } else {
      for (const token of preferredWork.split(/[,;/|]+/)) {
        if (token.trim()) found.add(normalizeCategory(token));
      }
    }
  }
  return Array.from(found).slice(0, 8);
}

function mergeProvenance(existing: unknown, entry: { sourceSystem: 'ACS' | 'MM'; sourceTable: string; sourceId: string; importedAt: string }) {
  const list = Array.isArray(existing) ? [...existing] : [];
  const exists = list.some(
    (e: any) =>
      e &&
      e.sourceSystem === entry.sourceSystem &&
      e.sourceTable === entry.sourceTable &&
      e.sourceId === entry.sourceId,
  );
  if (!exists) list.push(entry);
  return list;
}

export async function dispatchOutboxEvent(outboxId: string): Promise<void> {
  if (!ACS_WEBHOOK_URL || !SYNC_SECRET) {
    // Safe fallback when cross-server webhook env vars are not yet configured:
    // Record remains queued in talent_sync_outbox for scheduled reconciliation.
    return;
  }

  const entry = await prisma.talentSyncOutbox.findUnique({ where: { id: outboxId } });
  if (!entry || entry.status === 'SENT') return;

  const bodyStr = JSON.stringify({
    eventId: entry.eventId,
    source: 'MM',
    eventType: entry.eventType,
    talentId: entry.talentId,
    payload: entry.payload,
  });
  const ts = String(Date.now());
  const sig = signSyncPayload(bodyStr, ts, SYNC_SECRET);

  try {
    const resp = await fetch(ACS_WEBHOOK_URL, {
      method: 'POST',
      headers: {
        'Content-Type': 'application/json',
        'X-Talent-Sync-Source': 'MM',
        'X-Talent-Sync-Timestamp': ts,
        'X-Talent-Sync-Signature': sig,
      },
      body: bodyStr,
      signal: AbortSignal.timeout(8000),
    });

    if (!resp.ok) {
      throw new Error(`ACS webhook returned HTTP ${resp.status}`);
    }

    await prisma.talentSyncOutbox.update({
      where: { id: outboxId },
      data: {
        status: 'SENT',
        attempts: { increment: 1 },
        sentAt: new Date(),
        lastError: null,
      },
    });
  } catch (err: any) {
    const nextAttempts = entry.attempts + 1;
    const isDead = nextAttempts >= 6;
    const backoffMinutes = Math.min(60, Math.pow(2, nextAttempts));
    await prisma.talentSyncOutbox.update({
      where: { id: outboxId },
      data: {
        status: isDead ? 'DEAD_LETTER' : 'FAILED',
        attempts: nextAttempts,
        lastError: String(err?.message || 'Webhook delivery failed').slice(0, 500),
        nextAttemptAt: new Date(Date.now() + backoffMinutes * 60 * 1000),
      },
    });
    logger.warn(`[TalentSync] Webhook push failed for ${entry.eventId}: ${err?.message}`);
  }
}

export async function enqueueTalentOutbox(
  talentId: string,
  eventType: 'TALENT_UPSERT' | 'TALENT_DELETE',
  payload: CanonicalTalentPayload,
): Promise<void> {
  const eventId = `mm-${crypto.randomUUID()}`;
  const outbox = await prisma.talentSyncOutbox.create({
    data: {
      eventId,
      talentId,
      eventType,
      payload: payload as any,
      target: 'ACS',
      status: 'PENDING',
    },
  });

  // Fire-and-forget webhook push; failures remain safely queued for retry/reconciliation
  dispatchOutboxEvent(outbox.id).catch(() => {});
}

export async function syncWorkerToTalentProfile(workerId: string): Promise<void> {
  try {
    const worker = await prisma.worker.findUnique({
      where: { id: workerId },
      include: {
        user: {
          select: {
            id: true,
            name: true,
            phone: true,
            email: true,
            isActive: true,
            addresses: {
              select: { city: true, state: true, isDefault: true },
            },
          },
        },
        documents: { select: { id: true }, take: 1 },
      },
    });

    if (!worker) return;

    const normalizedPhone = normalizeIndianPhone(worker.user?.phone);
    const phoneHash = hashPhone(normalizedPhone);

    const existing = phoneHash
      ? await prisma.talentProfile.findFirst({
          where: { OR: [{ phoneHash }, { talentId: deterministicTalentId(`mm:worker:${worker.id}`) }] },
        })
      : await prisma.talentProfile.findUnique({
          where: { talentId: deterministicTalentId(`mm:worker:${worker.id}`) },
        });

    const talentId = existing?.talentId || deterministicTalentId(phoneHash ? `phone:${phoneHash}` : `mm:worker:${worker.id}`);

    const addr = worker.user?.addresses?.find((a) => a.isDefault) || worker.user?.addresses?.[0];
    let city = addr?.city?.trim() || existing?.city || 'Unspecified';
    let state = addr?.state?.trim() || existing?.state || 'Unspecified';
    if (state === 'Unknown') state = 'Unspecified';

    const categories = extractWorkerCategories(worker.preferredWork, worker.preferredTypes || []);
    const mergedCategories = Array.from(
      new Set([...(existing?.categories || []), ...categories].filter(Boolean)),
    ).slice(0, 10);
    const primaryCategory = mergedCategories[0] || existing?.primaryCategory || 'General Worker';

    const verificationStatus = worker.isDocVerified
      ? 'KYC_VERIFIED'
      : existing?.verificationStatus === 'PAYROLL_ACTIVE'
        ? 'PAYROLL_ACTIVE'
        : worker.documents.length > 0
          ? 'DOCS_SUBMITTED'
          : existing?.verificationStatus || 'UNVERIFIED';

    const isActive = Boolean(worker.isActive && worker.user?.isActive);
    const rawName = (worker.user?.name || existing?.displayName || 'Registered Worker').trim();
    const maskedName = maskDisplayName(rawName);
    const nextVersion = (existing?.version || 0) + 1;
    const provenance = mergeProvenance(existing?.originProvenance, {
      sourceSystem: 'MM',
      sourceTable: 'workers',
      sourceId: worker.id,
      importedAt: new Date().toISOString(),
    });

    const saved = await prisma.talentProfile.upsert({
      where: { talentId },
      create: {
        talentId,
        phoneHash,
        phonePrivate: normalizedPhone,
        emailPrivate: worker.user?.email || null,
        displayName: rawName,
        maskedName,
        primaryCategory,
        categories: mergedCategories.length ? mergedCategories : [primaryCategory],
        city,
        state,
        lat: worker.currentLat ?? null,
        lng: worker.currentLng ?? null,
        verificationStatus,
        onboardingStatus: isActive ? 'ACTIVE' : 'INACTIVE',
        publicConsentStatus: existing?.publicConsentStatus || 'PENDING',
        availabilityStatus: isActive ? (worker.status === 'AVAILABLE' ? 'AVAILABLE' : 'OFFLINE') : 'OFFLINE',
        isPublicVisible: isActive,
        languages: worker.languages?.length ? worker.languages : ['Hindi', 'English'],
        originProvenance: provenance as any,
        version: nextVersion,
        deletedAt: isActive ? null : new Date(),
      },
      update: {
        phoneHash: phoneHash || existing?.phoneHash || null,
        phonePrivate: normalizedPhone || existing?.phonePrivate || null,
        emailPrivate: worker.user?.email || existing?.emailPrivate || null,
        displayName: rawName,
        maskedName,
        primaryCategory,
        categories: mergedCategories.length ? mergedCategories : [primaryCategory],
        city,
        state,
        lat: worker.currentLat ?? existing?.lat ?? null,
        lng: worker.currentLng ?? existing?.lng ?? null,
        verificationStatus,
        onboardingStatus: isActive ? 'ACTIVE' : 'INACTIVE',
        availabilityStatus: isActive ? (worker.status === 'AVAILABLE' ? 'AVAILABLE' : 'OFFLINE') : 'OFFLINE',
        isPublicVisible: isActive,
        languages: worker.languages?.length ? worker.languages : existing?.languages || ['Hindi', 'English'],
        originProvenance: provenance as any,
        version: nextVersion,
        deletedAt: isActive ? null : new Date(),
      },
    });

    await enqueueTalentOutbox(
      saved.talentId,
      isActive ? 'TALENT_UPSERT' : 'TALENT_DELETE',
      {
        talentId: saved.talentId,
        phoneHash: saved.phoneHash,
        phonePrivate: saved.phonePrivate,
        emailPrivate: saved.emailPrivate,
        displayName: saved.displayName,
        maskedName: saved.maskedName,
        primaryCategory: saved.primaryCategory,
        categories: saved.categories,
        city: saved.city,
        state: saved.state,
        lat: saved.lat,
        lng: saved.lng,
        verificationStatus: saved.verificationStatus as any,
        onboardingStatus: saved.onboardingStatus as any,
        publicConsentStatus: saved.publicConsentStatus as any,
        availabilityStatus: saved.availabilityStatus as any,
        isPublicVisible: saved.isPublicVisible,
        experienceBand: saved.experienceBand,
        languages: saved.languages,
        originProvenance: saved.originProvenance as any,
        version: saved.version,
        deletedAt: saved.deletedAt ? saved.deletedAt.toISOString() : null,
        updatedAt: saved.updatedAt.toISOString(),
      },
    );
  } catch (err: any) {
    logger.warn(`[TalentSync] Failed to sync worker ${workerId}: ${err?.message}`);
  }
}

export async function syncWorkerDeactivationByUserId(userId: string): Promise<void> {
  try {
    const workers = await prisma.worker.findMany({
      where: { userId },
      select: { id: true },
    });
    for (const w of workers) {
      await syncWorkerToTalentProfile(w.id);
    }
  } catch (err: any) {
    logger.warn(`[TalentSync] Failed deactivation sync for user ${userId}: ${err?.message}`);
  }
}

export async function ingestInboundSyncEvent(input: {
  eventId: string;
  source: 'ACS' | 'MM';
  eventType: 'TALENT_UPSERT' | 'TALENT_DELETE';
  talentId: string;
  payload: CanonicalTalentPayload;
}): Promise<{ status: string; talentId: string }> {
  // Idempotency check
  const seen = await prisma.talentSyncEvent.findUnique({ where: { eventId: input.eventId } });
  if (seen) {
    return { status: 'DUPLICATE_IGNORED', talentId: input.talentId };
  }

  const incoming = input.payload;
  const incomingVersion = Number(incoming.version || 1);

  const existing = await prisma.talentProfile.findFirst({
    where: {
      OR: [
        { talentId: input.talentId },
        ...(incoming.phoneHash ? [{ phoneHash: incoming.phoneHash }] : []),
      ],
    },
  });

  if (existing && existing.version > incomingVersion) {
    await prisma.talentSyncEvent.create({
      data: {
        eventId: input.eventId,
        source: input.source,
        talentId: existing.talentId,
        eventType: input.eventType,
        version: incomingVersion,
        status: 'SKIPPED_STALE',
        note: `Existing version ${existing.version} > incoming ${incomingVersion}`,
      },
    });
    return { status: 'SKIPPED_STALE', talentId: existing.talentId };
  }

  const canonicalId = existing?.talentId || input.talentId;
  const isDelete = input.eventType === 'TALENT_DELETE' || Boolean(incoming.deletedAt);

  await prisma.talentProfile.upsert({
    where: { talentId: canonicalId },
    create: {
      talentId: canonicalId,
      phoneHash: incoming.phoneHash || null,
      phonePrivate: incoming.phonePrivate || null,
      emailPrivate: incoming.emailPrivate || null,
      displayName: incoming.displayName || 'Registered Worker',
      maskedName: incoming.maskedName || maskDisplayName(incoming.displayName),
      primaryCategory: incoming.primaryCategory || 'General Worker',
      categories: incoming.categories || [incoming.primaryCategory || 'General Worker'],
      city: incoming.city || 'Unspecified',
      state: incoming.state || 'Unspecified',
      lat: incoming.lat ?? null,
      lng: incoming.lng ?? null,
      verificationStatus: incoming.verificationStatus || 'UNVERIFIED',
      onboardingStatus: isDelete ? 'INACTIVE' : incoming.onboardingStatus || 'ACTIVE',
      publicConsentStatus: incoming.publicConsentStatus || 'PENDING',
      availabilityStatus: isDelete ? 'OFFLINE' : incoming.availabilityStatus || 'AVAILABLE',
      isPublicVisible: isDelete ? false : Boolean(incoming.isPublicVisible),
      experienceBand: incoming.experienceBand || null,
      languages: incoming.languages || [],
      originProvenance: (incoming.originProvenance || []) as any,
      version: incomingVersion,
      deletedAt: isDelete ? new Date() : null,
    },
    update: {
      phoneHash: incoming.phoneHash || existing?.phoneHash || null,
      phonePrivate: incoming.phonePrivate || existing?.phonePrivate || null,
      emailPrivate: incoming.emailPrivate || existing?.emailPrivate || null,
      displayName: incoming.displayName || existing?.displayName || 'Registered Worker',
      maskedName: incoming.maskedName || maskDisplayName(incoming.displayName || existing?.displayName),
      primaryCategory: incoming.primaryCategory || existing?.primaryCategory || 'General Worker',
      categories: incoming.categories?.length ? incoming.categories : existing?.categories || ['General Worker'],
      city: incoming.city && incoming.city !== 'Unspecified' ? incoming.city : existing?.city || 'Unspecified',
      state: incoming.state && incoming.state !== 'Unspecified' ? incoming.state : existing?.state || 'Unspecified',
      lat: incoming.lat ?? existing?.lat ?? null,
      lng: incoming.lng ?? existing?.lng ?? null,
      verificationStatus: incoming.verificationStatus || existing?.verificationStatus || 'UNVERIFIED',
      onboardingStatus: isDelete ? 'INACTIVE' : incoming.onboardingStatus || existing?.onboardingStatus || 'ACTIVE',
      publicConsentStatus: incoming.publicConsentStatus || existing?.publicConsentStatus || 'PENDING',
      availabilityStatus: isDelete ? 'OFFLINE' : incoming.availabilityStatus || existing?.availabilityStatus || 'AVAILABLE',
      isPublicVisible: isDelete ? false : Boolean(incoming.isPublicVisible),
      experienceBand: incoming.experienceBand ?? existing?.experienceBand ?? null,
      languages: incoming.languages?.length ? incoming.languages : existing?.languages || [],
      originProvenance: (incoming.originProvenance?.length ? incoming.originProvenance : existing?.originProvenance || []) as any,
      version: incomingVersion,
      deletedAt: isDelete ? new Date() : null,
    },
  });

  await prisma.talentSyncEvent.create({
    data: {
      eventId: input.eventId,
      source: input.source,
      talentId: canonicalId,
      eventType: input.eventType,
      version: incomingVersion,
      status: 'PROCESSED',
    },
  });

  return { status: 'PROCESSED', talentId: canonicalId };
}

export async function getChangesSince(sinceIso: string | undefined, limitRaw: number) {
  const limit = Math.min(200, Math.max(1, Number(limitRaw) || 50));
  const sinceDate = sinceIso ? new Date(sinceIso) : new Date(0);
  const validSince = Number.isNaN(sinceDate.getTime()) ? new Date(0) : sinceDate;

  const rows = await prisma.talentProfile.findMany({
    where: { updatedAt: { gt: validSince } },
    orderBy: { updatedAt: 'asc' },
    take: limit,
  });

  return {
    items: rows.map((r) => ({
      talentId: r.talentId,
      phoneHash: r.phoneHash,
      phonePrivate: r.phonePrivate,
      emailPrivate: r.emailPrivate,
      displayName: r.displayName,
      maskedName: r.maskedName,
      primaryCategory: r.primaryCategory,
      categories: r.categories,
      city: r.city,
      state: r.state,
      lat: r.lat,
      lng: r.lng,
      verificationStatus: r.verificationStatus,
      onboardingStatus: r.onboardingStatus,
      publicConsentStatus: r.publicConsentStatus,
      availabilityStatus: r.availabilityStatus,
      isPublicVisible: r.isPublicVisible,
      experienceBand: r.experienceBand,
      languages: r.languages,
      originProvenance: r.originProvenance,
      version: r.version,
      deletedAt: r.deletedAt ? r.deletedAt.toISOString() : null,
      updatedAt: r.updatedAt.toISOString(),
    })),
    nextCursor: rows.length > 0 ? rows[rows.length - 1].updatedAt.toISOString() : validSince.toISOString(),
    hasMore: rows.length === limit,
  };
}
