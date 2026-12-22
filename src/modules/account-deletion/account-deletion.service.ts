import { prisma } from '@shared/db/prisma';
import { logger } from '@shared/logger';
import { CreateAccountDeletionRequestInput } from './account-deletion.schema';

export function normalizeIndianPhoneDigits(raw?: string | null): string | null {
  if (!raw) return null;
  const digits = raw.replace(/\D/g, '');
  if (digits.length >= 10) return digits.slice(-10);
  return digits.length > 0 ? digits : null;
}

const USER_CONTEXT_SELECT = {
  id: true,
  name: true,
  phone: true,
  email: true,
  role: true,
  addresses: {
    orderBy: [{ isDefault: 'desc' as const }, { createdAt: 'desc' as const }],
    take: 1,
    select: { city: true, state: true },
  },
};

export async function lookupUserContextByPhoneOrEmail(phone?: string | null, email?: string | null) {
  const digits = normalizeIndianPhoneDigits(phone);
  const cleanEmail = email?.trim().toLowerCase() || null;

  const orClauses: any[] = [];
  if (digits) {
    orClauses.push(
      { phone: digits },
      { phone: `+91${digits}` },
      { phone: `91${digits}` },
      { phone: { endsWith: digits } },
    );
  }
  if (cleanEmail) {
    orClauses.push({ email: { equals: cleanEmail, mode: 'insensitive' } });
  }

  if (orClauses.length === 0) return null;

  return prisma.user.findFirst({
    where: { OR: orClauses },
    select: USER_CONTEXT_SELECT,
  });
}

export async function recordAccountDeletionRequest(
  input: CreateAccountDeletionRequestInput,
  authenticatedUserId?: string,
) {
  const digits = normalizeIndianPhoneDigits(input.phone);
  const matchedUser = authenticatedUserId
    ? await prisma.user.findUnique({
        where: { id: authenticatedUserId },
        select: USER_CONTEXT_SELECT,
      })
    : await lookupUserContextByPhoneOrEmail(digits, input.email);

  const phoneForPoster = digits || normalizeIndianPhoneDigits(matchedUser?.phone);
  const posterCity = !matchedUser?.addresses?.[0]?.city && phoneForPoster
    ? await prisma.truckPoster.findFirst({
        where: { phone: { endsWith: phoneForPoster } },
        select: { city: true, state: true },
      })
    : null;

  const city =
    matchedUser?.addresses?.[0]?.city ||
    posterCity?.city ||
    null;
  const state =
    matchedUser?.addresses?.[0]?.state ||
    posterCity?.state ||
    null;

  const normalizedPhone = digits || normalizeIndianPhoneDigits(matchedUser?.phone) || null;
  const normalizedEmail = input.email?.trim().toLowerCase() || matchedUser?.email || null;
  const nextReason = input.reason?.trim() || null;

  // Reuse an existing PENDING request instead of creating duplicates
  const duplicateOr: any[] = [];
  if (matchedUser?.id) duplicateOr.push({ userId: matchedUser.id });
  if (normalizedPhone) duplicateOr.push({ phone: normalizedPhone });
  if (normalizedEmail) duplicateOr.push({ email: { equals: normalizedEmail, mode: 'insensitive' } });

  if (duplicateOr.length > 0) {
    const existingPending = await prisma.accountDeletionRequest.findFirst({
      where: { status: 'PENDING', OR: duplicateOr },
      orderBy: { createdAt: 'desc' },
    });
    if (existingPending) {
      const updated = nextReason
        ? await prisma.accountDeletionRequest.update({
            where: { id: existingPending.id },
            data: { reason: nextReason },
          })
        : existingPending;
      return {
        id: updated.id,
        status: updated.status,
        matchedRole: updated.userRole,
        city: updated.city,
        createdAt: updated.createdAt,
        alreadyPending: true,
      };
    }
  }

  const created = await prisma.accountDeletionRequest.create({
    data: {
      phone: normalizedPhone,
      email: normalizedEmail,
      userId: matchedUser?.id || null,
      userRole: matchedUser?.role || null,
      userName: matchedUser?.name || null,
      city,
      state,
      reason: nextReason,
      source: input.source || 'WEB_DELETE_PAGE',
      status: 'PENDING',
    },
  });

  // Also log a SupportTicket for matched accounts so support ops sees it in /support immediately
  if (matchedUser?.id) {
    try {
      const ticket = await prisma.supportTicket.create({
        data: {
          userId: matchedUser.id,
          subject: `Account Deletion Request (${input.source || 'WEB_DELETE_PAGE'})`,
          status: 'OPEN',
        },
      });
      await prisma.supportMessage.create({
        data: {
          ticketId: ticket.id,
          senderId: matchedUser.id,
          isAgent: false,
          content: `Source: ${input.source || 'WEB_DELETE_PAGE'}\nPhone: ${created.phone || 'N/A'}\nReason: ${created.reason || 'Not provided'}`,
        },
      });
    } catch (err) {
      logger.warn('[AccountDeletion] Failed to mirror ticket in SupportTicket:', err);
    }
  }

  return {
    id: created.id,
    status: created.status,
    matchedRole: created.userRole,
    city: created.city,
    createdAt: created.createdAt,
  };
}
