import QRCode from 'qrcode';
import sharp from 'sharp';
import PDFDocument from 'pdfkit';

export interface PosterRenderPayload {
  truckSlug: string;
  truckCode: string;
  driverName: string;
  vehicleLabel: string;
  capacityLabel: string;
  city: string;
  permitLabel: string;
  stickerSize: '6x6' | '12x12';
  qrTargetUrl: string;
}

const NAVY = '#0B2241';
const YELLOW = '#FBBF24';
const DARK_SLATE = '#1E293B';
const BORDER_GRAY = '#CBD5E1';

function escapeXml(str: string): string {
  return String(str || '')
    .replace(/&/g, '&amp;')
    .replace(/</g, '&lt;')
    .replace(/>/g, '&gt;')
    .replace(/"/g, '&quot;')
    .replace(/'/g, '&apos;');
}

function truncateText(text: string, maxLen: number): string {
  const s = String(text || '').trim();
  return s.length > maxLen ? `${s.slice(0, maxLen - 1)}…` : s;
}

interface QrMatrix {
  size: number;
  isDark: (r: number, c: number) => boolean;
}

function createQrMatrix(url: string): QrMatrix {
  const qr = QRCode.create(url, { errorCorrectionLevel: 'H' });
  const size = qr.modules.size;
  const data = qr.modules.data;
  return {
    size,
    isDark: (r: number, c: number) => Boolean(data[r * size + c]),
  };
}

/**
 * Check if a QR module falls inside the central logo safe zone (~21% center square).
 * Level H error correction recovers up to 30%, so ~4-5% area in center scans cleanly.
 */
function isInCenterLogoZone(row: number, col: number, size: number): boolean {
  const center = size / 2;
  const halfCutout = Math.max(3, Math.floor(size * 0.125));
  return (
    Math.abs(row + 0.5 - center) < halfCutout &&
    Math.abs(col + 0.5 - center) < halfCutout
  );
}

/**
 * Draw crisp SVG vector truck icon inside a square box at (x, y, boxSize).
 */
function buildSvgTruckLogo(x: number, y: number, boxSize: number): string {
  const radius = Math.round(boxSize * 0.22);
  const s = boxSize / 100;
  return `
    <g transform="translate(${x}, ${y})">
      <rect width="${boxSize}" height="${boxSize}" rx="${radius}" ry="${radius}" fill="${YELLOW}" />
      <g transform="scale(${s})">
        <!-- Speed lines -->
        <rect x="14" y="34" width="16" height="4.5" rx="2.2" fill="${NAVY}" />
        <rect x="10" y="43" width="20" height="4.5" rx="2.2" fill="${NAVY}" />
        <rect x="16" y="52" width="14" height="4.5" rx="2.2" fill="${NAVY}" />
        <!-- Cargo body -->
        <rect x="31" y="28" width="35" height="30" rx="3" fill="${NAVY}" />
        <!-- Cab -->
        <path d="M68 38 H81 L88 47 V58 H68 Z" fill="${NAVY}" />
        <!-- Cab window -->
        <path d="M71 41 H79 L83 47 H71 Z" fill="${YELLOW}" />
        <!-- Wheels -->
        <circle cx="43" cy="60" r="6" fill="${NAVY}" stroke="${YELLOW}" stroke-width="2.5" />
        <circle cx="77" cy="60" r="6" fill="${NAVY}" stroke="${YELLOW}" stroke-width="2.5" />
        <!-- Smile curve under truck -->
        <path d="M24 68 Q54 81 84 65" fill="none" stroke="${NAVY}" stroke-width="4.5" stroke-linecap="round" />
      </g>
    </g>
  `;
}

/**
 * Render the 1080x1350 PNG Visiting Card using crisp vector SVG -> sharp (under 300ms, zero Chrome).
 */
export async function renderPosterPng(payload: PosterRenderPayload): Promise<Buffer> {
  const W = 1080;
  const H = 1350;
  const HEADER_H = 195;
  const FOOTER_H = 175;

  const waUrl = `${payload.qrTargetUrl}${payload.qrTargetUrl.includes('?') ? '&' : '?'}src=wa_card`;
  const matrix = createQrMatrix(waUrl);

  const driverName = escapeXml(truncateText(payload.driverName.toUpperCase(), 26));
  const subtitle = escapeXml(truncateText(`${payload.vehicleLabel} • ${payload.capacityLabel}`, 38));
  const truckIdText = escapeXml(`TRUCK ID: ${payload.truckCode}`);
  const locLine = escapeXml(truncateText(`${payload.city} • ${payload.permitLabel}`, 42));
  const shortUrlDisplay = escapeXml(`www.gomytruck.com/t/${payload.truckSlug}`);

  // QR Frame geometry (with >=4 module white quiet zone)
  const cardSize = 460;
  const cardX = (W - cardSize) / 2;
  const cardY = 585;
  const padding = 32;
  const qrArea = cardSize - padding * 2;
  const modulePx = qrArea / matrix.size;

  let qrPathD = '';
  for (let r = 0; r < matrix.size; r++) {
    for (let c = 0; c < matrix.size; c++) {
      if (matrix.isDark(r, c) && !isInCenterLogoZone(r, c, matrix.size)) {
        const rx = (cardX + padding + c * modulePx).toFixed(2);
        const ry = (cardY + padding + r * modulePx).toFixed(2);
        const mw = (modulePx + 0.35).toFixed(2);
        qrPathD += `M${rx},${ry}h${mw}v${mw}h-${mw}z`;
      }
    }
  }

  const centerLogoSize = 86;
  const centerLogoX = Math.round(W / 2 - centerLogoSize / 2);
  const centerLogoY = Math.round(cardY + cardSize / 2 - centerLogoSize / 2);

  // Compute Truck ID pill width dynamically
  const pillWidth = Math.max(480, Math.min(760, 140 + truckIdText.length * 22));
  const pillX = (W - pillWidth) / 2;

  const svg = `
    <svg xmlns="http://www.w3.org/2000/svg" width="${W}" height="${H}" viewBox="0 0 ${W} ${H}">
      <rect width="${W}" height="${H}" fill="#FFFFFF" />

      <!-- Header -->
      <rect x="0" y="0" width="${W}" height="${HEADER_H}" fill="${NAVY}" />
      ${buildSvgTruckLogo(58, 45, 108)}
      <text x="195" y="116" font-family="DejaVu Sans, Arial, Helvetica, sans-serif" font-size="60" font-weight="800" fill="#FFFFFF" letter-spacing="-1">GoMyTruck</text>
      <rect x="780" y="64" width="242" height="68" rx="34" ry="34" fill="${YELLOW}" />
      <text x="901" y="110" text-anchor="middle" font-family="DejaVu Sans, Arial, Helvetica, sans-serif" font-size="30" font-weight="800" fill="${NAVY}" letter-spacing="1.5">PARTNER</text>

      <!-- Driver Details -->
      <text x="${W / 2}" y="295" text-anchor="middle" font-family="DejaVu Sans, Arial, Helvetica, sans-serif" font-size="56" font-weight="800" fill="${NAVY}" letter-spacing="0.5">${driverName}</text>
      <text x="${W / 2}" y="356" text-anchor="middle" font-family="DejaVu Sans, Arial, Helvetica, sans-serif" font-size="32" font-weight="500" fill="${DARK_SLATE}">${subtitle}</text>

      <!-- TRUCK ID Pill -->
      <rect x="${pillX}" y="394" width="${pillWidth}" height="74" rx="20" ry="20" fill="${YELLOW}" />
      <text x="${W / 2}" y="444" text-anchor="middle" font-family="DejaVu Sans, Arial, Helvetica, sans-serif" font-size="36" font-weight="800" fill="${NAVY}" letter-spacing="1">${truckIdText}</text>

      <!-- City + Permit -->
      <text x="${W / 2}" y="532" text-anchor="middle" font-family="DejaVu Sans, Arial, Helvetica, sans-serif" font-size="33" font-weight="500" fill="${DARK_SLATE}">${locLine}</text>

      <!-- QR Card Frame (4+ module quiet zone inside) -->
      <rect x="${cardX}" y="${cardY}" width="${cardSize}" height="${cardSize}" rx="24" ry="24" fill="#FFFFFF" stroke="${BORDER_GRAY}" stroke-width="3" />
      <path d="${qrPathD}" fill="#0B1320" />
      <rect x="${centerLogoX - 8}" y="${centerLogoY - 8}" width="${centerLogoSize + 16}" height="${centerLogoSize + 16}" rx="20" ry="20" fill="#FFFFFF" />
      ${buildSvgTruckLogo(centerLogoX, centerLogoY, centerLogoSize)}

      <!-- Scan CTA -->
      <text x="${W / 2}" y="1116" text-anchor="middle" font-family="DejaVu Sans, Arial, Helvetica, sans-serif" font-size="30" font-weight="800" fill="${NAVY}" letter-spacing="1">SCAN TO BOOK DIRECTLY</text>

      <!-- Footer -->
      <rect x="0" y="${H - FOOTER_H}" width="${W}" height="${FOOTER_H}" fill="${NAVY}" />
      <text x="${W / 2}" y="${H - FOOTER_H + 66}" text-anchor="middle" font-family="DejaVu Sans, Arial, Helvetica, sans-serif" font-size="25" font-weight="700" fill="${YELLOW}" letter-spacing="1.8">0% COMMISSION • DIRECT TRUCK BOOKING</text>
      <text x="${W / 2}" y="${H - FOOTER_H + 124}" text-anchor="middle" font-family="DejaVu Sans, Arial, Helvetica, sans-serif" font-size="38" font-weight="800" fill="#FFFFFF">${shortUrlDisplay}</text>
    </svg>
  `;

  return sharp(Buffer.from(svg))
    .png({ compressionLevel: 9, palette: false })
    .toBuffer();
}

/**
 * Draw crisp vector truck logo on PDFKit doc inside (x, y, boxSize).
 */
function drawPdfTruckLogo(doc: PDFKit.PDFDocument, x: number, y: number, boxSize: number) {
  const s = boxSize / 100;
  doc.save();
  doc.roundedRect(x, y, boxSize, boxSize, boxSize * 0.22).fill(YELLOW);

  // Speed lines
  doc.roundedRect(x + 14 * s, y + 34 * s, 16 * s, 4.5 * s, 2 * s).fill(NAVY);
  doc.roundedRect(x + 10 * s, y + 43 * s, 20 * s, 4.5 * s, 2 * s).fill(NAVY);
  doc.roundedRect(x + 16 * s, y + 52 * s, 14 * s, 4.5 * s, 2 * s).fill(NAVY);

  // Cargo box
  doc.roundedRect(x + 31 * s, y + 28 * s, 35 * s, 30 * s, 3 * s).fill(NAVY);

  // Cab polygon
  doc
    .moveTo(x + 68 * s, y + 38 * s)
    .lineTo(x + 81 * s, y + 38 * s)
    .lineTo(x + 88 * s, y + 47 * s)
    .lineTo(x + 88 * s, y + 58 * s)
    .lineTo(x + 68 * s, y + 58 * s)
    .closePath()
    .fill(NAVY);

  // Cab window
  doc
    .moveTo(x + 71 * s, y + 41 * s)
    .lineTo(x + 79 * s, y + 41 * s)
    .lineTo(x + 83 * s, y + 47 * s)
    .lineTo(x + 71 * s, y + 47 * s)
    .closePath()
    .fill(YELLOW);

  // Wheels
  doc.circle(x + 43 * s, y + 60 * s, 6 * s).fillAndStroke(NAVY, YELLOW);
  doc.circle(x + 77 * s, y + 60 * s, 6 * s).fillAndStroke(NAVY, YELLOW);

  // Smile curve
  doc
    .lineWidth(Math.max(1.2, 4.5 * s))
    .lineCap('round')
    .moveTo(x + 24 * s, y + 68 * s)
    .quadraticCurveTo(x + 54 * s, y + 81 * s, x + 84 * s, y + 65 * s)
    .stroke(NAVY);

  doc.restore();
}

/**
 * Render print-ready true-vector PDF sticker using PDFKit:
 *  - 6"x6" (432x432 pt) for LCV / SCV
 *  - 12"x12" (864x864 pt) for HCV
 *  Includes 3mm (8.5 pt) outer bleed + 4-module pure-white QR quiet zone.
 */
export async function renderStickerPdf(payload: PosterRenderPayload): Promise<Buffer> {
  const isLarge = payload.stickerSize === '12x12';
  const pageSize = isLarge ? 864 : 432; // 72 pt = 1 inch
  const u = pageSize / 432; // scale factor relative to 6" base
  const bleed = 8.5; // ~3mm trim safety inset

  const printUrl = `${payload.qrTargetUrl}${payload.qrTargetUrl.includes('?') ? '&' : '?'}src=qr_print`;
  const matrix = createQrMatrix(printUrl);

  return new Promise<Buffer>((resolve, reject) => {
    const doc = new PDFDocument({
      size: [pageSize, pageSize],
      margin: 0,
      info: {
        Title: `GoMyTruck Sticker - ${payload.truckCode}`,
        Author: 'Parther Technologies Private Limited',
        Subject: `Direct Truck Booking QR Sticker (${payload.stickerSize})`,
      },
    });

    const chunks: Buffer[] = [];
    doc.on('data', (chunk: Buffer) => chunks.push(chunk));
    doc.on('end', () => resolve(Buffer.concat(chunks)));
    doc.on('error', reject);

    // Pure white canvas
    doc.rect(0, 0, pageSize, pageSize).fill('#FFFFFF');

    // Header band (extends full width for bleed-safe navy print edge)
    const headerH = 66 * u;
    doc.rect(0, 0, pageSize, headerH).fill(NAVY);
    drawPdfTruckLogo(doc, (20 + bleed * 0.4) * u, 13 * u, 40 * u);

    doc
      .fillColor('#FFFFFF')
      .font('Helvetica-Bold')
      .fontSize(24 * u)
      .text('GoMyTruck', 70 * u, 21 * u, { lineBreak: false });

    const badgeW = 90 * u;
    const badgeH = 26 * u;
    const badgeX = pageSize - badgeW - (20 * u + bleed * 0.4);
    const badgeY = 20 * u;
    doc.roundedRect(badgeX, badgeY, badgeW, badgeH, 13 * u).fill(YELLOW);
    doc
      .fillColor(NAVY)
      .font('Helvetica-Bold')
      .fontSize(11 * u)
      .text('PARTNER', badgeX, badgeY + 7.5 * u, { width: badgeW, align: 'center', lineBreak: false });

    // Driver details
    const safeW = pageSize - bleed * 2 - 24 * u;
    const safeX = bleed + 12 * u;

    doc
      .fillColor(NAVY)
      .font('Helvetica-Bold')
      .fontSize(19 * u)
      .text(truncateText(payload.driverName.toUpperCase(), 26), safeX, 78 * u, {
        width: safeW,
        align: 'center',
        lineBreak: false,
      });

    doc
      .fillColor(DARK_SLATE)
      .font('Helvetica')
      .fontSize(11.5 * u)
      .text(truncateText(`${payload.vehicleLabel} • ${payload.capacityLabel}`, 40), safeX, 102 * u, {
        width: safeW,
        align: 'center',
        lineBreak: false,
      });

    // Truck ID yellow pill
    const truckIdText = `TRUCK ID: ${payload.truckCode}`;
    const pillW = Math.max(195 * u, Math.min(310 * u, (60 + truckIdText.length * 7.8) * u));
    const pillX = (pageSize - pillW) / 2;
    const pillY = 120 * u;
    const pillH = 25 * u;
    doc.roundedRect(pillX, pillY, pillW, pillH, 7 * u).fill(YELLOW);
    doc
      .fillColor(NAVY)
      .font('Helvetica-Bold')
      .fontSize(12.5 * u)
      .text(truckIdText, pillX, pillY + 6.5 * u, { width: pillW, align: 'center', lineBreak: false });

    // City + permit
    doc
      .fillColor(DARK_SLATE)
      .font('Helvetica')
      .fontSize(11 * u)
      .text(truncateText(`${payload.city} • ${payload.permitLabel}`, 44), safeX, 152 * u, {
        width: safeW,
        align: 'center',
        lineBreak: false,
      });

    // QR card with >=4 module pure white quiet zone
    const qrBoxSize = 170 * u;
    const qrBoxX = (pageSize - qrBoxSize) / 2;
    const qrBoxY = 172 * u;
    doc.roundedRect(qrBoxX, qrBoxY, qrBoxSize, qrBoxSize, 10 * u).fillAndStroke('#FFFFFF', BORDER_GRAY);

    const modSize = (qrBoxSize * 0.80) / matrix.size;
    const quietOffset = (qrBoxSize - modSize * matrix.size) / 2; // ensures >= 4 modules white quiet zone
    doc.fillColor('#0B1320');
    for (let r = 0; r < matrix.size; r++) {
      for (let c = 0; c < matrix.size; c++) {
        if (matrix.isDark(r, c) && !isInCenterLogoZone(r, c, matrix.size)) {
          doc.rect(
            qrBoxX + quietOffset + c * modSize,
            qrBoxY + quietOffset + r * modSize,
            modSize + 0.15,
            modSize + 0.15,
          ).fill('#0B1320');
        }
      }
    }

    // Centered truck icon inside QR cutout
    const centerLogoSize = 32 * u;
    const cLogoX = pageSize / 2 - centerLogoSize / 2;
    const cLogoY = qrBoxY + qrBoxSize / 2 - centerLogoSize / 2;
    doc.roundedRect(cLogoX - 3 * u, cLogoY - 3 * u, centerLogoSize + 6 * u, centerLogoSize + 6 * u, 6 * u).fill('#FFFFFF');
    drawPdfTruckLogo(doc, cLogoX, cLogoY, centerLogoSize);

    // Scan caption
    doc
      .fillColor(NAVY)
      .font('Helvetica-Bold')
      .fontSize(11.5 * u)
      .text('SCAN TO BOOK DIRECTLY', safeX, 349 * u, {
        width: safeW,
        align: 'center',
        lineBreak: false,
      });

    // Footer band (full bleed)
    const footerH = 60 * u;
    const footerY = pageSize - footerH;
    doc.rect(0, footerY, pageSize, footerH).fill(NAVY);

    doc
      .fillColor(YELLOW)
      .font('Helvetica-Bold')
      .fontSize(9 * u)
      .text('0% COMMISSION • DIRECT TRUCK BOOKING', safeX, footerY + 14 * u, {
        width: safeW,
        align: 'center',
        lineBreak: false,
      });

    doc
      .fillColor('#FFFFFF')
      .font('Helvetica-Bold')
      .fontSize(13.5 * u)
      .text(`www.gomytruck.com/t/${payload.truckSlug}`, safeX, footerY + 30 * u, {
        width: safeW,
        align: 'center',
        lineBreak: false,
      });

    // Subtle 3mm trim-safe crop corner marks for flex/radium print shops
    doc.lineWidth(0.5).strokeColor('#CBD5E1');
    doc.rect(bleed, bleed, pageSize - bleed * 2, pageSize - bleed * 2).stroke();

    doc.end();
  });
}
