import { getMailer } from '@config/mailer';
import { env } from '@config/env';
import { logger } from '@shared/logger';

// ─────────────────────────────────────────────────────────────────────────────
// Email Service — Zoho Mail via Nodemailer
// All admin-facing transactional emails go through here.
// ─────────────────────────────────────────────────────────────────────────────

const FROM_NAME = 'Parther Admin';
const FROM_EMAIL = env.ZOHO_FROM_EMAIL ?? 'admin@gomytruck.com';
const FROM = `"${FROM_NAME}" <${FROM_EMAIL}>`;

/**
 * Sends a password reset email to an admin user.
 * The reset link is valid for 1 hour.
 */
export async function sendPasswordResetEmail(
  to: string,
  adminName: string,
  resetToken: string
): Promise<void> {
  const resetLink = `${env.ADMIN_PANEL_URL}/reset-password?token=${resetToken}`;

  const html = `
<!DOCTYPE html>
<html>
<head>
  <meta charset="utf-8" />
  <meta name="viewport" content="width=device-width, initial-scale=1" />
  <title>Reset your Parther Admin password</title>
  <style>
    body { font-family: 'Inter', -apple-system, sans-serif; background: #f4f5f7; margin: 0; padding: 20px; color: #1a1a2e; }
    .container { max-width: 520px; margin: 40px auto; background: #ffffff; border-radius: 12px; overflow: hidden; box-shadow: 0 4px 24px rgba(0,0,0,0.08); }
    .header { background: #1e2235; padding: 32px; text-align: center; }
    .header h1 { color: #f4a31b; margin: 0; font-size: 22px; font-weight: 700; letter-spacing: -0.5px; }
    .header p { color: #8892a4; margin: 8px 0 0; font-size: 13px; }
    .body { padding: 32px; }
    .body p { font-size: 15px; line-height: 1.6; color: #374151; margin: 0 0 16px; }
    .button { display: block; width: fit-content; margin: 24px auto; background: #f4a31b; color: #1a1a2e; text-decoration: none; padding: 14px 32px; border-radius: 8px; font-weight: 700; font-size: 15px; }
    .note { font-size: 12px; color: #9ca3af; text-align: center; margin-top: 20px; }
    .link { word-break: break-all; font-size: 12px; color: #6b7280; margin-top: 16px; padding: 12px; background: #f9fafb; border-radius: 6px; }
    .footer { background: #f9fafb; padding: 20px; text-align: center; font-size: 12px; color: #9ca3af; border-top: 1px solid #e5e7eb; }
  </style>
</head>
<body>
  <div class="container">
    <div class="header">
      <h1>Parther Admin</h1>
      <p>gomytruck.com — Operations Dashboard</p>
    </div>
    <div class="body">
      <p>Hi ${adminName},</p>
      <p>We received a request to reset the password for your <strong>Parther Admin</strong> account.</p>
      <p>Click the button below to reset your password. This link will expire in <strong>1 hour</strong>.</p>
      <a href="${resetLink}" class="button">Reset Password</a>
      <p class="note">If the button doesn't work, copy and paste this link into your browser:</p>
      <div class="link">${resetLink}</div>
      <p style="margin-top: 24px; font-size: 13px; color: #6b7280;">
        If you did not request a password reset, you can safely ignore this email. 
        Your password will not change.
      </p>
    </div>
    <div class="footer">
      &copy; ${new Date().getFullYear()} Parther Technologies Pvt Ltd &nbsp;·&nbsp; CIN: U62099WR2026PTC293183
    </div>
  </div>
</body>
</html>`;

  const text = `Hi ${adminName},\n\nReset your Parther Admin password by visiting:\n${resetLink}\n\nThis link expires in 1 hour.\n\nIf you did not request this, ignore this email.\n\n— Parther Admin Team`;

  try {
    const mailer = getMailer();
    const info = await mailer.sendMail({
      from: FROM,
      to,
      subject: 'Reset your Parther Admin password',
      html,
      text,
    });
    logger.info(`[Email] Password reset email sent to ${to} — messageId: ${info.messageId}`);
  } catch (err: any) {
    // Log but don't crash — caller should surface a safe error message
    logger.error(`[Email] Failed to send password reset email to ${to}:`, err.message);
    throw new Error('Email delivery failed. Please try again later.');
  }
}

/**
 * Sends a 6-digit verification OTP email to a user.
 * Valid for 5 minutes.
 */
export async function sendOtpEmail(to: string, otp: string): Promise<void> {
  const html = `
<!DOCTYPE html>
<html>
<head>
  <meta charset="utf-8" />
  <meta name="viewport" content="width=device-width, initial-scale=1" />
  <title>Your MetroMitra Verification Code</title>
  <style>
    body { font-family: 'Inter', -apple-system, sans-serif; background: #f8fafc; margin: 0; padding: 20px; color: #0f172a; }
    .container { max-width: 480px; margin: 30px auto; background: #ffffff; border-radius: 16px; overflow: hidden; box-shadow: 0 4px 20px rgba(0,0,0,0.06); border: 1px solid #e2e8f0; }
    .header { background: #0f172a; padding: 28px; text-align: center; }
    .header h1 { color: #ffffff; margin: 0; font-size: 22px; font-weight: 800; letter-spacing: -0.5px; }
    .header p { color: #94a3b8; margin: 6px 0 0; font-size: 13px; }
    .body { padding: 32px; text-align: center; }
    .otp-box { display: inline-block; background: #f1f5f9; border: 2px dashed #3b82f6; border-radius: 12px; padding: 14px 32px; margin: 24px 0; }
    .otp-code { font-size: 32px; font-weight: 900; letter-spacing: 8px; color: #1e3a8a; }
    .note { font-size: 13px; color: #64748b; line-height: 1.5; margin: 12px 0 0; }
    .footer { background: #f8fafc; padding: 16px; text-align: center; font-size: 11px; color: #94a3b8; border-top: 1px solid #e2e8f0; }
  </style>
</head>
<body>
  <div class="container">
    <div class="header">
      <h1>MetroMitra & GoMyTruck</h1>
      <p>Secure Verification</p>
    </div>
    <div class="body">
      <p style="font-size: 15px; color: #334155; margin: 0;">Use the verification code below to sign in:</p>
      <div class="otp-box">
        <div class="otp-code">${otp}</div>
      </div>
      <p class="note">This code is valid for <strong>5 minutes</strong>. Do not share this code with anyone.</p>
    </div>
    <div class="footer">
      &copy; ${new Date().getFullYear()} Parther Technologies Pvt Ltd · All rights reserved.
    </div>
  </div>
</body>
</html>`;

  const text = `Your MetroMitra verification code is: ${otp}\nValid for 5 minutes. Do not share with anyone.\n\n— MetroMitra Team`;

  try {
    const mailer = getMailer();
    const info = await mailer.sendMail({
      from: FROM,
      to,
      subject: `🔐 Your MetroMitra Verification Code: ${otp}`,
      html,
      text,
    });
    logger.info(`[Email] OTP email sent to ${to} — messageId: ${info.messageId}`);
  } catch (err: any) {
    logger.error(`[Email] Failed to send OTP email to ${to}:`, err.message);
  }
}

function escapeHtml(val: unknown): string {
  return String(val ?? '')
    .replace(/&/g, '&amp;')
    .replace(/</g, '&lt;')
    .replace(/>/g, '&gt;')
    .replace(/"/g, '&quot;')
    .replace(/'/g, '&#39;');
}

/**
 * Sends a rich HTML Booking Inquiry + Top 10 Ranked Verified Drivers alert email
 * to authorized GoMyTruck ops recipients via existing Zoho Mail SMTP.
 */
export async function sendBookingMatchAlertEmail(
  recipients: string[],
  lead: {
    inquiryNumber: string;
    sourceType: string;
    intent: string;
    customerName: string;
    customerPhone: string;
    customerEmail: string | null;
    companyName: string | null;
    pickupRaw: string;
    pickupCity: string;
    pickupState: string;
    dropRaw: string;
    dropCity: string;
    dropState: string;
    vehicleRequestedLabel: string;
    vehicleConfidence: string;
    goodsType: string;
    weightKg: number | null;
    urgency: string;
    pickupTimingLabel: string;
    monthlyRequirement: string | null;
    query: string | null;
    dataQualityFlags: string[];
    truckCode: string | null;
  },
  match: {
    candidates: Array<{
      tier: string;
      tierLabel: string;
      name: string;
      phone: string;
      vehicleLabel: string;
      vehicleNumber: string;
      locationLabel: string;
      score: number;
      matchTags: string[];
    }>;
    tier1Count: number;
    tier2Count: number;
    tier3Count: number;
    poolSizeScanned: number;
    status: string;
    shortageNote: string | null;
  },
): Promise<void> {
  if (!recipients || recipients.length === 0) return;

  const isUrgent = lead.urgency === 'IMMEDIATE' || lead.urgency === 'UNDER_4H';
  const badgeColor = isUrgent ? '#dc2626' : lead.sourceType === 'WA_ENTERPRISE' ? '#1e3a8a' : '#d97706';
  const routeLabel = lead.dropCity
    ? `${lead.pickupCity || lead.pickupRaw} → ${lead.dropCity}`
    : lead.dropState
      ? `${lead.pickupCity || lead.pickupRaw} → ${lead.dropState}`
      : lead.pickupCity || lead.pickupRaw || 'Pan India';

  const subject = `[GMT BOOKING • ${lead.urgency}] ${routeLabel} | ${lead.vehicleRequestedLabel} | ${lead.inquiryNumber} (${match.candidates.length} Verified Matches)`;

  const driverRowsHtml =
    match.candidates.length === 0
      ? `<tr><td colspan="6" style="padding:18px;text-align:center;color:#b91c1c;background:#fef2f2;font-weight:600;">
           ⚠ 0 verified drivers matched automatically — manual dispatch required.
         </td></tr>`
      : match.candidates
          .map((c, idx) => {
            const tierBg =
              c.tier === 'TIER_1_VERIFIED_READY'
                ? '#dcfce7'
                : c.tier === 'TIER_2_VERIFIED_PARTIAL'
                  ? '#fef3c7'
                  : '#fee2e2';
            const tierFg =
              c.tier === 'TIER_1_VERIFIED_READY'
                ? '#166534'
                : c.tier === 'TIER_2_VERIFIED_PARTIAL'
                  ? '#92400e'
                  : '#991b1b';
            const shortTier =
              c.tier === 'TIER_1_VERIFIED_READY'
                ? 'T1 DL+RC'
                : c.tier === 'TIER_2_VERIFIED_PARTIAL'
                  ? 'T2 Verified'
                  : 'T3 Pending KYC';
            return `
            <tr style="border-bottom:1px solid #e5e7eb;">
              <td style="padding:10px 8px;font-weight:700;color:#0f172a;">#${idx + 1}</td>
              <td style="padding:10px 8px;">
                <span style="display:inline-block;background:${tierBg};color:${tierFg};padding:2px 8px;border-radius:999px;font-size:11px;font-weight:700;">${escapeHtml(shortTier)}</span>
                <div style="font-size:11px;color:#475569;margin-top:3px;">Score: <strong>${c.score}/100</strong></div>
              </td>
              <td style="padding:10px 8px;font-weight:600;color:#0f172a;">${escapeHtml(c.name)}</td>
              <td style="padding:10px 8px;font-size:12px;color:#334155;">
                ${escapeHtml(c.vehicleLabel)}<br/>
                <span style="color:#64748b;font-family:monospace;">${escapeHtml(c.vehicleNumber)}</span>
              </td>
              <td style="padding:10px 8px;font-size:12px;color:#334155;">${escapeHtml(c.locationLabel)}</td>
              <td style="padding:10px 8px;white-space:nowrap;">
                <a href="tel:+91${escapeHtml(c.phone)}" style="display:inline-block;background:#0f172a;color:#fff;text-decoration:none;padding:5px 9px;border-radius:6px;font-size:11px;font-weight:600;margin-right:4px;">Call</a>
                <a href="https://wa.me/91${escapeHtml(c.phone)}" style="display:inline-block;background:#16a34a;color:#fff;text-decoration:none;padding:5px 9px;border-radius:6px;font-size:11px;font-weight:600;">WA</a>
                <div style="font-size:11px;color:#475569;margin-top:3px;">+91${escapeHtml(c.phone)}</div>
              </td>
            </tr>`;
          })
          .join('');

  const warningHtml =
    lead.dataQualityFlags.length > 0 || match.shortageNote
      ? `<div style="margin:16px 0;padding:12px 14px;background:#fffbeb;border-left:4px solid #d97706;border-radius:6px;font-size:12px;color:#78350f;">
           ${match.shortageNote ? `<div><strong>Dispatch Note:</strong> ${escapeHtml(match.shortageNote)}</div>` : ''}
           ${lead.dataQualityFlags.length > 0 ? `<div style="margin-top:4px;"><strong>Data Flags:</strong> ${escapeHtml(lead.dataQualityFlags.join(', '))}</div>` : ''}
         </div>`
      : '';

  const html = `<!DOCTYPE html>
<html>
<head><meta charset="utf-8" /><title>${escapeHtml(subject)}</title></head>
<body style="font-family:-apple-system,BlinkMacSystemFont,'Segoe UI',Roboto,sans-serif;background:#f1f5f9;margin:0;padding:16px;color:#0f172a;">
  <div style="max-width:760px;margin:0 auto;background:#ffffff;border-radius:12px;overflow:hidden;border:1px solid #e2e8f0;">
    <div style="background:#0f172a;padding:20px 24px;color:#ffffff;">
      <div style="display:inline-block;background:${badgeColor};color:#fff;padding:3px 10px;border-radius:999px;font-size:11px;font-weight:700;letter-spacing:0.3px;">${escapeHtml(lead.urgency)} • ${escapeHtml(lead.sourceType)}</div>
      <h2 style="margin:10px 0 4px;font-size:20px;color:#f8fafc;">${escapeHtml(routeLabel)}</h2>
      <div style="font-size:13px;color:#cbd5e1;">Inquiry <strong>${escapeHtml(lead.inquiryNumber)}</strong> · ${escapeHtml(lead.vehicleRequestedLabel)} · ${escapeHtml(lead.goodsType)}</div>
    </div>
    <div style="padding:20px 24px;">
      <table style="width:100%;border-collapse:collapse;background:#f8fafc;border:1px solid #e2e8f0;border-radius:8px;margin-bottom:16px;">
        <tr>
          <td style="padding:12px 14px;font-size:13px;vertical-align:top;width:55%;">
            <div><strong>Customer:</strong> ${escapeHtml(lead.customerName)}</div>
            ${lead.companyName ? `<div style="margin-top:4px;"><strong>Company:</strong> ${escapeHtml(lead.companyName)}</div>` : ''}
            <div style="margin-top:4px;"><strong>Pickup:</strong> ${escapeHtml(lead.pickupRaw || lead.pickupCity)}</div>
            <div style="margin-top:4px;"><strong>Drop:</strong> ${escapeHtml(lead.dropRaw || lead.dropCity || lead.dropState || 'TBD')}</div>
            <div style="margin-top:4px;"><strong>Timing:</strong> ${escapeHtml(lead.pickupTimingLabel)}</div>
            ${lead.weightKg ? `<div style="margin-top:4px;"><strong>Weight:</strong> ${(lead.weightKg / 1000).toFixed(2)} Ton</div>` : ''}
            ${lead.monthlyRequirement ? `<div style="margin-top:4px;"><strong>Monthly Req:</strong> ${escapeHtml(lead.monthlyRequirement)}</div>` : ''}
            ${lead.query ? `<div style="margin-top:4px;"><strong>Query:</strong> ${escapeHtml(lead.query)}</div>` : ''}
          </td>
          <td style="padding:12px 14px;font-size:13px;vertical-align:top;text-align:right;">
            <a href="tel:+91${escapeHtml(lead.customerPhone)}" style="display:inline-block;background:#ea580c;color:#fff;text-decoration:none;padding:9px 14px;border-radius:8px;font-weight:700;font-size:12px;margin-bottom:6px;">📞 Call Customer</a><br/>
            <a href="https://wa.me/91${escapeHtml(lead.customerPhone)}" style="display:inline-block;background:#16a34a;color:#fff;text-decoration:none;padding:9px 14px;border-radius:8px;font-weight:700;font-size:12px;">💬 WhatsApp Customer</a>
            <div style="font-size:12px;color:#475569;margin-top:6px;">+91${escapeHtml(lead.customerPhone)}</div>
            ${lead.customerEmail ? `<div style="font-size:11px;color:#64748b;">${escapeHtml(lead.customerEmail)}</div>` : ''}
          </td>
        </tr>
      </table>

      ${warningHtml}

      <h3 style="margin:18px 0 8px;font-size:15px;color:#0f172a;">
        Matched Verified Drivers (${match.candidates.length})
        <span style="font-size:12px;font-weight:400;color:#64748b;"> — T1: ${match.tier1Count} · T2: ${match.tier2Count}${match.tier3Count ? ` · T3 Backup: ${match.tier3Count}` : ''} (Scanned ${match.poolSizeScanned} real verified drivers)</span>
      </h3>
      <table style="width:100%;border-collapse:collapse;border:1px solid #e2e8f0;font-size:12px;">
        <thead>
          <tr style="background:#f8fafc;border-bottom:2px solid #cbd5e1;text-align:left;color:#475569;">
            <th style="padding:8px;">#</th>
            <th style="padding:8px;">Tier / Score</th>
            <th style="padding:8px;">Driver</th>
            <th style="padding:8px;">Vehicle</th>
            <th style="padding:8px;">Location</th>
            <th style="padding:8px;">Contact</th>
          </tr>
        </thead>
        <tbody>${driverRowsHtml}</tbody>
      </table>
      <p style="font-size:11px;color:#94a3b8;margin-top:16px;">
        Source guarantee: 100% real verified GoMyTruck DB records (FormDriverLead &amp; FormGigLead strictly excluded). Internal ops alert — do not forward publicly.
      </p>
    </div>
  </div>
</body>
</html>`;

  const textLines = [
    subject,
    `Customer: ${lead.customerName} (+91${lead.customerPhone})`,
    `Route: ${lead.pickupRaw || lead.pickupCity} -> ${lead.dropRaw || lead.dropCity || lead.dropState || 'TBD'}`,
    `Timing: ${lead.pickupTimingLabel}`,
    `Vehicle: ${lead.vehicleRequestedLabel} | Goods: ${lead.goodsType}`,
    '',
    'Top Matched Verified Drivers:',
    ...match.candidates.map(
      (c, i) => `${i + 1}. [${c.score}/100 | ${c.tierLabel}] ${c.name} — ${c.vehicleLabel} (${c.vehicleNumber}) | ${c.locationLabel} | +91${c.phone}`,
    ),
  ];

  const mailer = getMailer();
  const info = await mailer.sendMail({
    from: FROM,
    to: recipients.join(', '),
    subject,
    html,
    text: textLines.join('\n'),
  });
  logger.info(`[Email] Booking match alert sent for ${lead.inquiryNumber} to ${recipients.length} recipient(s) — messageId: ${info.messageId}`);
}

