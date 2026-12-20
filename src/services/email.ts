/**
 * Mandtech Email Service — Supports Gmail SMTP (Nodemailer) & Resend
 * Provides branded HTML email templates for all transactional events.
 *
 * For Gmail:
 *   GMAIL_USER         — your Gmail address (e.g. mandtechservices@gmail.com)
 *   GMAIL_APP_PASSWORD — 16-character Google App Password (not your normal password)
 *   EMAIL_FROM         — (optional) display name e.g. "Mandtech Services <mandtechservices@gmail.com>"
 *
 * For Resend (optional fallback):
 *   RESEND_API_KEY     — from https://resend.com
 *
 * When neither is set, emails are skipped safely.
 */

import nodemailer, { Transporter } from 'nodemailer';
import { Resend } from 'resend';
import { pool } from '../db';
import { generateInvoicePdf, InvoicePdfData, generateWaybillPdf, WaybillPdfData } from './pdf';

export interface EmailAttachment {
  filename: string;
  content: Buffer;
  contentType?: string;
}

let _gmailTransporter: Transporter | null = null;
function getGmailTransporter(): Transporter | null {
  const user = process.env.GMAIL_USER || process.env.SMTP_USER;
  const rawPass = process.env.GMAIL_APP_PASSWORD || process.env.SMTP_PASS || process.env.SMTP_PASSWORD;
  if (!user || !rawPass) return null;

  const pass = rawPass.replace(/\s+/g, '');

  if (!_gmailTransporter) {
    _gmailTransporter = nodemailer.createTransport({
      service: 'gmail',
      auth: { user: user.trim(), pass },
    });
  }
  return _gmailTransporter;
}

let _resendClient: Resend | null = null;
function getResendClient(): Resend | null {
  if (!_resendClient && process.env.RESEND_API_KEY) {
    _resendClient = new Resend(process.env.RESEND_API_KEY);
  }
  return _resendClient;
}

const SITE = (process.env.SITE_URL || 'https://mandtech-1chv.vercel.app').replace(/\/+$/, '');
const ADMIN_PORTAL = (process.env.ADMIN_PORTAL_URL || 'https://mandtech-admin.vercel.app').replace(/\/+$/, '');
const getAdminEmail = () => process.env.ADMIN_ALERT_EMAIL || process.env.ADMIN_EMAIL || process.env.GMAIL_USER || 'mandtechserviceslimited@gmail.com';

export async function getAdminAlertRecipients(): Promise<string[]> {
  try {
    const res = await pool.query("SELECT value FROM system_settings WHERE key = 'alert_notifications'");
    if (res.rows.length > 0 && Array.isArray(res.rows[0].value?.emails) && res.rows[0].value.emails.length > 0) {
      const valid = res.rows[0].value.emails.map((e: string) => String(e).trim().toLowerCase()).filter(Boolean);
      if (valid.length > 0) return Array.from(new Set(valid));
    }
  } catch (err) {
    // Non-fatal, fallback to default
  }
  return [getAdminEmail()];
}

export async function sendEmailToAdmins(subject: string, html: string): Promise<void> {
  const recipients = await getAdminAlertRecipients();
  await Promise.allSettled(recipients.map((to) => sendEmail(to, subject, html)));
}

/* ─── safe send wrapper ─────────────────────────────────────── */
async function sendEmail(to: string, subject: string, html: string): Promise<void> {
  return sendEmailWithAttachment(to, subject, html);
}

export function getEmailConfigStatus(): {
  gmailConfigured: boolean;
  resendConfigured: boolean;
  gmailUser?: string;
  from: string;
} {
  const user = process.env.GMAIL_USER || process.env.SMTP_USER;
  const rawPass = process.env.GMAIL_APP_PASSWORD || process.env.SMTP_PASS || process.env.SMTP_PASSWORD;
  const gmailConfigured = Boolean(user && rawPass);
  const resendConfigured = Boolean(process.env.RESEND_API_KEY);
  const from = process.env.EMAIL_FROM || (user ? `Mandtech Services <${user}>` : 'Mandtech Services <onboarding@resend.dev>');

  return {
    gmailConfigured,
    resendConfigured,
    gmailUser: user ? `${user.slice(0, 3)}***@${user.split('@')[1] || ''}` : undefined,
    from,
  };
}

export async function sendEmailWithAttachment(
  to: string,
  subject: string,
  html: string,
  attachments?: EmailAttachment[]
): Promise<void> {
  const gmail = getGmailTransporter();
  const gmailUser = process.env.GMAIL_USER || process.env.SMTP_USER;
  const from = process.env.EMAIL_FROM || (gmailUser ? `Mandtech Services <${gmailUser}>` : 'Mandtech Services <onboarding@resend.dev>');

  let lastError: Error | null = null;

  // 1. Try Gmail SMTP if configured
  if (gmail) {
    try {
      const info = await gmail.sendMail({
        from,
        to,
        subject,
        html,
        attachments: attachments?.map((a) => ({
          filename: a.filename,
          content: a.content,
          contentType: a.contentType || 'application/pdf',
        })),
      });
      console.log(`[GMAIL SENT] To: ${to} | ${subject} (messageId: ${info.messageId})`);
      return;
    } catch (err: any) {
      console.error('[GMAIL SEND ERROR]', err);
      lastError = new Error(`Gmail SMTP failed: ${err.message || err}`);
    }
  }

  // 2. Fallback to Resend if configured
  const resend = getResendClient();
  if (resend) {
    try {
      const { data, error } = await resend.emails.send({
        from,
        to,
        subject,
        html,
        attachments: attachments?.map((a) => ({
          filename: a.filename,
          content: a.content,
        })),
      });
      if (error) {
        console.error('[RESEND ERROR]', error);
        lastError = new Error(`Resend API failed: ${error.message || JSON.stringify(error)}`);
      } else {
        console.log(`[RESEND SENT] To: ${to} | ${subject} (id: ${data?.id})`);
        return;
      }
    } catch (err: any) {
      console.error('[RESEND EXCEPTION]', err);
      lastError = new Error(`Resend exception: ${err.message || err}`);
    }
  }

  // If neither provider succeeded
  if (!gmail && !resend) {
    const msg = 'Email delivery skipped: Neither GMAIL (GMAIL_USER + GMAIL_APP_PASSWORD) nor RESEND (RESEND_API_KEY) is configured in Vercel backend environment variables.';
    console.error(`[EMAIL CONFIG ERROR] ${msg}`);
    throw new Error(msg);
  }

  if (lastError) {
    throw lastError;
  }
}

/* ─── shared layout wrapper ─────────────────────────────────── */
function layout(innerHtml: string): string {
  return `<!DOCTYPE html>
<html>
<head>
  <meta charset="UTF-8"/>
  <meta name="viewport" content="width=device-width, initial-scale=1.0"/>
  <style>
    body { margin:0; padding:0; background:#f1f5f9; font-family: -apple-system, BlinkMacSystemFont, 'Segoe UI', Roboto, sans-serif; }
    .wrap { max-width:600px; margin:32px auto; background:#ffffff; border-radius:12px; overflow:hidden; border:1px solid #e2e8f0; }
    .header { background:#0f172a; padding:28px 32px; text-align:center; }
    .header-title { color:#ffffff; font-size:20px; font-weight:800; letter-spacing:0.5px; margin:0; }
    .header-sub { color:rgba(255,255,255,0.6); font-size:11px; margin:4px 0 0; letter-spacing:1.5px; text-transform:uppercase; }
    .body { padding:32px; color:#1e293b; }
    .greeting { font-size:18px; font-weight:700; margin:0 0 8px; }
    p { font-size:14px; line-height:1.7; color:#475569; margin:0 0 16px; }
    .info-box { background:#f8fafc; border:1px solid #e2e8f0; border-radius:8px; padding:16px 20px; margin:20px 0; }
    .info-row { display:flex; justify-content:space-between; padding:6px 0; border-bottom:1px solid #f1f5f9; font-size:13px; }
    .info-row:last-child { border-bottom:none; }
    .info-label { color:#94a3b8; font-weight:600; }
    .info-value { color:#1e293b; font-weight:600; text-align:right; max-width:60%; }
    .status-pill { display:inline-block; padding:5px 14px; border-radius:9999px; font-size:12px; font-weight:800; text-transform:uppercase; letter-spacing:0.5px; }
    .btn { display:inline-block; background:#0f172a; color:#ffffff; text-decoration:none; padding:12px 28px; border-radius:8px; font-size:14px; font-weight:700; margin:16px 0; }
    .item-row { background:#f8fafc; border:1px solid #e2e8f0; border-radius:6px; padding:10px 14px; margin-bottom:8px; font-size:13px; }
    .item-title { font-weight:700; color:#0f172a; }
    .item-meta { color:#94a3b8; font-size:11px; margin-top:2px; }
    .footer { background:#f8fafc; border-top:1px solid #e2e8f0; padding:20px 32px; text-align:center; }
    .footer p { font-size:11px; color:#94a3b8; margin:4px 0; }
    .footer strong { color:#475569; }
    .divider { height:1px; background:#f1f5f9; margin:20px 0; }
    .orange { color:#ea580c; }
    .green  { color:#16a34a; }
  </style>
</head>
<body>
  <div class="wrap">
    <div class="header">
      <p class="header-title">MANDTECH SERVICES</p>
      <p class="header-sub">Industrial Equipment Solutions · Nigeria &amp; West Africa</p>
    </div>
    <div class="body">${innerHtml}</div>
    <div class="footer">
      <p><strong>Mandtech Services Ltd.</strong></p>
      <p>42 Old Refinery Rd, Elelenwo, Port-Harcourt | Lagos | Abuja</p>
      <p>📞 08064204187 / 08027779298 | 🌐 <a href="${SITE}" style="color:#0f172a">mandtech.com.ng</a></p>
      <p style="margin-top:12px; font-size:10px;">This is an automated transactional email from Mandtech Services. Please do not reply directly.</p>
    </div>
  </div>
</body>
</html>`;
}

/* ══════════════════════════════════════════════════════════════
   EMAIL TEMPLATES
══════════════════════════════════════════════════════════════ */

/* ── 1. Order Confirmation (to customer) ─────────────────── */
export async function sendOrderConfirmation(order: {
  id: string;
  customer_name: string;
  company: string;
  email: string;
  phone: string;
  fulfillment_hub: string;
  delivery_address: string;
  items: Array<{ title: string; category?: string; sku?: string; quantity?: number }>;
  notes?: string | null;
}): Promise<void> {
  const itemsHtml = order.items.map(it => `
    <div class="item-row">
      <div class="item-title">📦 ${it.title}</div>
      <div class="item-meta">${it.category || ''}${it.sku ? ` &nbsp;·&nbsp; SKU: ${it.sku}` : ''}${it.quantity && it.quantity > 1 ? ` &nbsp;·&nbsp; Qty: ${it.quantity}` : ''}</div>
    </div>`).join('');

  const html = layout(`
    <p class="greeting">Order Confirmed, ${order.customer_name}!</p>
    <p>Thank you for your yard requisition. Your order has been received and logged at our <strong>${order.fulfillment_hub}</strong>. Our logistics team is now reviewing stock availability and scheduling mobilization.</p>

    <div class="info-box">
      <div class="info-row"><span class="info-label">Tracking Reference</span><span class="info-value" style="font-family:monospace;font-size:16px;color:#0f172a;">${order.id}</span></div>
      <div class="info-row"><span class="info-label">Company</span><span class="info-value">${order.company}</span></div>
      <div class="info-row"><span class="info-label">Fulfillment Hub</span><span class="info-value">${order.fulfillment_hub}</span></div>
      <div class="info-row"><span class="info-label">Delivery Address</span><span class="info-value">${order.delivery_address}</span></div>
      <div class="info-row"><span class="info-label">Phone</span><span class="info-value">${order.phone}</span></div>
      <div class="info-row"><span class="info-label">Status</span><span class="info-value"><span class="status-pill" style="background:#dbeafe;color:#1e40af;">Order Placed</span></span></div>
    </div>

    <p style="font-weight:700;color:#0f172a;margin-bottom:8px;">Items Ordered (${order.items.length})</p>
    ${itemsHtml}

    ${order.notes ? `<p style="margin-top:16px;"><strong>Your Notes:</strong> ${order.notes}</p>` : ''}

    <div class="divider"></div>
    <p>You can track your order at any time using your reference ID:</p>
    <a href="${SITE}" class="btn">Track Order → ${order.id}</a>

    <p>Our team will confirm your order and provide a logistics timeline within <strong>2–4 business hours</strong>. For urgent inquiries call <strong>08064204187</strong>.</p>
  `);

  await sendEmail(order.email, `Order Confirmed — ${order.id} | Mandtech Services`, html);
}

/* ── 2. Order Status Update (to customer) ────────────────── */
export async function sendOrderStatusUpdate(order: {
  id: string;
  customer_name: string;
  email: string;
  company: string;
  status: string;
  fulfillment_hub: string;
  note?: string;
}): Promise<void> {
  const statusConfig: Record<string, { label: string; color: string; bg: string; message: string }> = {
    confirmed:    { label: 'Yard Confirmed',           color: '#92400e', bg: '#fef3c7', message: 'Your order has been confirmed by our logistics yard. Stock verification and QC inspection are underway.' },
    processing:   { label: 'Staging & QC in Progress', color: '#6d28d9', bg: '#ede9fe', message: 'Your items are being staged and inspected for quality compliance before dispatch.' },
    in_transit:   { label: 'Dispatched & In Transit',  color: '#9a3412', bg: '#ffedd5', message: 'Your equipment / parts are now on the way! Our dispatch team will coordinate delivery at your site address.' },
    delivered:    { label: 'Delivered ✓',              color: '#14532d', bg: '#dcfce7', message: 'Your order has been successfully delivered. We hope our equipment meets your operational requirements.' },
    cancelled:    { label: 'Order Cancelled',           color: '#7f1d1d', bg: '#fee2e2', message: 'Your order has been cancelled. Please contact our team if you believe this is an error or wish to re-order.' },
    order_placed: { label: 'Order Placed',              color: '#1e3a8a', bg: '#dbeafe', message: 'Your order has been logged in our system.' },
  };

  const cfg = statusConfig[order.status] || { label: order.status, color: '#374151', bg: '#f3f4f6', message: `Your order status has been updated to: ${order.status}.` };

  const html = layout(`
    <p class="greeting">Order Update — ${order.id}</p>
    <p>Hi <strong>${order.customer_name}</strong>, here's a status update on your Mandtech order for <strong>${order.company}</strong>.</p>

    <div style="text-align:center;padding:24px;background:${cfg.bg};border-radius:10px;margin:20px 0;">
      <p style="margin:0 0 8px;font-size:12px;color:${cfg.color};font-weight:700;text-transform:uppercase;letter-spacing:1px;">Current Status</p>
      <p style="margin:0;font-size:22px;font-weight:800;color:${cfg.color};">${cfg.label}</p>
    </div>

    <p>${cfg.message}</p>
    ${order.note ? `<div class="info-box"><p style="margin:0;font-size:13px;color:#374151;"><strong>Update note:</strong> ${order.note}</p></div>` : ''}

    <div class="info-box">
      <div class="info-row"><span class="info-label">Reference</span><span class="info-value" style="font-family:monospace;">${order.id}</span></div>
      <div class="info-row"><span class="info-label">Fulfillment Hub</span><span class="info-value">${order.fulfillment_hub}</span></div>
    </div>

    <a href="${SITE}" class="btn">Track Full Timeline →</a>

    <p>Questions? Call us on <strong>08064204187</strong> or reply to this email and we'll be in touch.</p>
  `);

  await sendEmail(order.email, `Order Update: ${cfg.label} — ${order.id} | Mandtech`, html);
}

/* ── 3. Admin New Order Alert ────────────────────────────── */
export async function sendAdminOrderAlert(order: {
  id: string;
  customer_name: string;
  company: string;
  email: string;
  phone: string;
  fulfillment_hub: string;
  delivery_address: string;
  items: Array<{ title?: string; name?: string; category?: string; sku?: string; quantity?: number; price?: number }>;
  notes?: string | null;
}): Promise<void> {
  const itemsHtml = order.items.map(it =>
    `<div class="item-row"><div class="item-title">${it.title || it.name || 'Component'}</div><div class="item-meta">${it.category || ''}${it.sku ? ` · SKU: ${it.sku}` : ''}${it.quantity && it.quantity > 1 ? ` · Qty: ${it.quantity}` : ''}</div></div>`
  ).join('');

  const html = layout(`
    <p class="greeting" style="color:#dc2626;">🚨 New Yard Requisition Order</p>
    <p>A customer has just submitted an order on the storefront and requires logistics confirmation / quotation.</p>

    <div class="info-box">
      <div class="info-row"><span class="info-label">Order Ref</span><span class="info-value" style="font-family:monospace;font-size:15px;color:#1e3a8a;">${order.id}</span></div>
      <div class="info-row"><span class="info-label">Customer</span><span class="info-value"><strong>${order.customer_name}</strong></span></div>
      <div class="info-row"><span class="info-label">Company</span><span class="info-value">${order.company}</span></div>
      <div class="info-row"><span class="info-label">Email</span><span class="info-value"><a href="mailto:${order.email}">${order.email}</a></span></div>
      <div class="info-row"><span class="info-label">Phone</span><span class="info-value"><a href="tel:${order.phone}">${order.phone}</a></span></div>
      <div class="info-row"><span class="info-label">Fulfillment Hub</span><span class="info-value">${order.fulfillment_hub}</span></div>
      <div class="info-row"><span class="info-label">Delivery To</span><span class="info-value">${order.delivery_address}</span></div>
      ${order.notes ? `<div class="info-row"><span class="info-label">Notes</span><span class="info-value">${order.notes}</span></div>` : ''}
    </div>

    <p style="font-weight:700;margin-bottom:8px;">Ordered Items (${order.items.length})</p>
    ${itemsHtml}

    <div style="text-align: center; margin: 24px 0;">
      <a href="${ADMIN_PORTAL}" class="btn" style="background:#dc2626;">Open in Admin Dashboard →</a>
    </div>
  `);

  await sendEmailToAdmins(`🛒 NEW ORDER ${order.id} — ${order.company || order.customer_name} (${order.items.length} items)`, html);
}

/* ── 3b. Admin Compressor Quote Request Alert ────────────── */
export async function sendAdminCompressorAlert(req: {
  id: string;
  compressor_type: string;
  brand: string;
  condition?: string;
  company_name: string;
  email: string;
  phone: string;
  notes?: string | null;
}): Promise<void> {
  const html = layout(`
    <p class="greeting" style="color:#059669;">💨 New Air Compressor Quotation Request</p>
    <p>A new quotation request for industrial air compressors has been submitted from the storefront.</p>

    <div class="info-box">
      <div class="info-row"><span class="info-label">Reference ID</span><span class="info-value" style="font-family:monospace;font-size:14px;color:#059669;">CMP-${req.id.slice(0, 8).toUpperCase()}</span></div>
      <div class="info-row"><span class="info-label">Company</span><span class="info-value"><strong>${req.company_name}</strong></span></div>
      <div class="info-row"><span class="info-label">Compressor Type</span><span class="info-value">${req.compressor_type}</span></div>
      <div class="info-row"><span class="info-label">Brand / Make</span><span class="info-value">${req.brand}</span></div>
      <div class="info-row"><span class="info-label">Condition</span><span class="info-value">${req.condition || 'NEW'}</span></div>
      <div class="info-row"><span class="info-label">Contact Email</span><span class="info-value"><a href="mailto:${req.email}">${req.email}</a></span></div>
      <div class="info-row"><span class="info-label">Telephone</span><span class="info-value"><a href="tel:${req.phone}">${req.phone}</a></span></div>
      ${req.notes ? `<div class="info-row"><span class="info-label">Project Notes</span><span class="info-value">${req.notes}</span></div>` : ''}
    </div>

    <div style="text-align: center; margin: 24px 0;">
      <a href="${ADMIN_PORTAL}" class="btn" style="background:#059669;">Prepare Quotation in Admin →</a>
    </div>
  `);

  await sendEmailToAdmins(`💨 COMPRESSOR RFQ — ${req.company_name} (${req.brand} ${req.compressor_type})`, html);
}

/* ── 3c. Admin Spare Parts Request Alert ─────────────────── */
export async function sendAdminSparePartsAlert(req: {
  id: string;
  brand: string;
  part_name: string;
  company_name: string;
  email: string;
  phone: string;
  notes?: string | null;
  requires_servicing?: boolean;
}): Promise<void> {
  const html = layout(`
    <p class="greeting" style="color:#7c3aed;">🔧 New OEM Spare Parts Request</p>
    <p>A new spare parts requisition has been submitted from the storefront.</p>

    ${req.requires_servicing ? `
    <div style="margin: 14px 0; padding: 12px 14px; border-radius: 8px; background: #fffbeb; border: 1px solid #f59e0b; color: #92400e; font-size: 13px; font-weight: 700;">
      🛠️ SERVICING REQUESTED — Supply Parts + Mandtech On-Site Servicing
    </div>` : ''}

    <div class="info-box">
      <div class="info-row"><span class="info-label">Reference ID</span><span class="info-value" style="font-family:monospace;font-size:14px;color:#7c3aed;">SPR-${req.id.slice(0, 8).toUpperCase()}</span></div>
      <div class="info-row"><span class="info-label">Company</span><span class="info-value"><strong>${req.company_name}</strong></span></div>
      <div class="info-row"><span class="info-label">Brand</span><span class="info-value">${req.brand}</span></div>
      <div class="info-row"><span class="info-label">Part / Component</span><span class="info-value"><strong>${req.part_name}</strong></span></div>
      <div class="info-row"><span class="info-label">Service Scope</span><span class="info-value">${req.requires_servicing ? '<strong>Parts + Mandtech On-Site Servicing</strong>' : 'Supply Parts Only'}</span></div>
      <div class="info-row"><span class="info-label">Contact Email</span><span class="info-value"><a href="mailto:${req.email}">${req.email}</a></span></div>
      <div class="info-row"><span class="info-label">Telephone</span><span class="info-value"><a href="tel:${req.phone}">${req.phone}</a></span></div>
      ${req.notes ? `<div class="info-row"><span class="info-label">Notes</span><span class="info-value">${req.notes}</span></div>` : ''}
    </div>

    <div style="text-align: center; margin: 24px 0;">
      <a href="${ADMIN_PORTAL}" class="btn" style="background:#7c3aed;">View &amp; Quote in Admin →</a>
    </div>
  `);

  const subjectSuffix = req.requires_servicing ? ' [+ SERVICING]' : '';
  await sendEmailToAdmins(`🔧 SPARE PARTS RFQ${subjectSuffix} — ${req.company_name} (${req.brand} - ${req.part_name})`, html);
}

/* ── 3d. Admin Leasing & Rental Request Alert ────────────── */
export async function sendAdminLeasingAlert(req: {
  id: string;
  compressor_type: string;
  brand: string;
  duration: string;
  hub: string;
  company_name: string;
  email: string;
  phone: string;
  notes?: string | null;
}): Promise<void> {
  const html = layout(`
    <p class="greeting" style="color:#d97706;">🚜 New Equipment Fleet Lease Request</p>
    <p>A new industrial compressor fleet rental inquiry has been submitted.</p>

    <div class="info-box">
      <div class="info-row"><span class="info-label">Reference ID</span><span class="info-value" style="font-family:monospace;font-size:14px;color:#d97706;">LSE-${req.id.slice(0, 8).toUpperCase()}</span></div>
      <div class="info-row"><span class="info-label">Company</span><span class="info-value"><strong>${req.company_name}</strong></span></div>
      <div class="info-row"><span class="info-label">Equipment</span><span class="info-value">${req.compressor_type} (${req.brand})</span></div>
      <div class="info-row"><span class="info-label">Tenure / Duration</span><span class="info-value">${req.duration}</span></div>
      <div class="info-row"><span class="info-label">Fulfillment Hub</span><span class="info-value">${req.hub}</span></div>
      <div class="info-row"><span class="info-label">Contact Email</span><span class="info-value"><a href="mailto:${req.email}">${req.email}</a></span></div>
      <div class="info-row"><span class="info-label">Telephone</span><span class="info-value"><a href="tel:${req.phone}">${req.phone}</a></span></div>
      ${req.notes ? `<div class="info-row"><span class="info-label">Notes</span><span class="info-value">${req.notes}</span></div>` : ''}
    </div>

    <div style="text-align: center; margin: 24px 0;">
      <a href="${ADMIN_PORTAL}" class="btn" style="background:#d97706;">Prepare Lease Contract in Admin →</a>
    </div>
  `);

  await sendEmailToAdmins(`🚜 LEASING REQUEST — ${req.company_name} (${req.duration} lease)`, html);
}

/* ── 3e. Admin Lubricants & Fluids Request Alert ─────────── */
export async function sendAdminLubricantsAlert(req: {
  id: string;
  brand: string;
  fluid_type: string;
  volume: string;
  quantity?: number;
  items?: Array<{ fluid_type: string; volume: string; quantity: number }>;
  hub: string;
  company_name: string;
  email: string;
  phone: string;
  notes?: string | null;
}): Promise<void> {
  const itemsSummaryHtml =
    Array.isArray(req.items) && req.items.length > 0
      ? req.items
          .map((it) => `<div><strong>${it.quantity}×</strong> ${it.fluid_type} (${it.volume})</div>`)
          .join('')
      : `<strong>${req.quantity || 1}×</strong> ${req.volume}`;

  const html = layout(`
    <p class="greeting" style="color:#0d9488;">🛢️ New Lubricants &amp; Special Fluids Inquiry</p>
    <p>A new OEM fluid procurement request has been submitted.</p>

    <div class="info-box">
      <div class="info-row"><span class="info-label">Reference ID</span><span class="info-value" style="font-family:monospace;font-size:14px;color:#0d9488;">LUB-${req.id.slice(0, 8).toUpperCase()}</span></div>
      <div class="info-row"><span class="info-label">Company</span><span class="info-value"><strong>${req.company_name}</strong></span></div>
      <div class="info-row"><span class="info-label">Fluid Type</span><span class="info-value"><strong>${req.fluid_type}</strong> (${req.brand})</span></div>
      <div class="info-row"><span class="info-label">Packaging &amp; Quantity</span><span class="info-value">${itemsSummaryHtml}</span></div>
      <div class="info-row"><span class="info-label">Total Units</span><span class="info-value"><strong>${req.quantity || 1} unit(s)</strong></span></div>
      <div class="info-row"><span class="info-label">Fulfillment Hub</span><span class="info-value">${req.hub}</span></div>
      <div class="info-row"><span class="info-label">Contact Email</span><span class="info-value"><a href="mailto:${req.email}">${req.email}</a></span></div>
      <div class="info-row"><span class="info-label">Telephone</span><span class="info-value"><a href="tel:${req.phone}">${req.phone}</a></span></div>
      ${req.notes ? `<div class="info-row"><span class="info-label">Notes</span><span class="info-value">${req.notes}</span></div>` : ''}
    </div>

    <div style="text-align: center; margin: 24px 0;">
      <a href="${ADMIN_PORTAL}" class="btn" style="background:#0d9488;">Quote in Admin →</a>
    </div>
  `);

  await sendEmailToAdmins(`🛢️ LUBRICANTS RFQ — ${req.company_name} (${req.brand} ${req.fluid_type})`, html);
}

/* ── 3f. Admin General Inquiry Alert ─────────────────────── */
export async function sendAdminInquiryAlert(inquiry: {
  id?: string;
  name: string;
  company: string;
  email: string;
  phone?: string;
  message: string;
  equipment_interests?: string[];
}): Promise<void> {
  const interests = (inquiry.equipment_interests || []).join(', ');
  const html = layout(`
    <p class="greeting" style="color:#2563eb;">📩 New Commercial RFQ / Inquiry</p>
    <p>A new customer inquiry has arrived from the storefront contact form.</p>

    <div class="info-box">
      <div class="info-row"><span class="info-label">Contact Person</span><span class="info-value"><strong>${inquiry.name}</strong></span></div>
      <div class="info-row"><span class="info-label">Company</span><span class="info-value">${inquiry.company}</span></div>
      <div class="info-row"><span class="info-label">Email</span><span class="info-value"><a href="mailto:${inquiry.email}">${inquiry.email}</a></span></div>
      ${inquiry.phone ? `<div class="info-row"><span class="info-label">Phone</span><span class="info-value"><a href="tel:${inquiry.phone}">${inquiry.phone}</a></span></div>` : ''}
      ${interests ? `<div class="info-row"><span class="info-label">Interests</span><span class="info-value">${interests}</span></div>` : ''}
    </div>

    <div style="background-color: #f8fafc; border-left: 4px solid #2563eb; padding: 12px 16px; margin: 16px 0; border-radius: 4px;">
      <div style="font-size: 11px; font-weight: 800; color: #64748b; text-transform: uppercase; margin-bottom: 4px;">Message:</div>
      <div style="font-size: 13.5px; color: #1e293b; line-height: 1.5;">${inquiry.message}</div>
    </div>

    <div style="text-align: center; margin: 24px 0;">
      <a href="${ADMIN_PORTAL}" class="btn" style="background:#2563eb;">View Inquiries in Admin →</a>
    </div>
  `);

  await sendEmailToAdmins(`📩 NEW INQUIRY — ${inquiry.company || inquiry.name}`, html);
}

/* ── 3g. Admin Test Alert Email ──────────────────────────── */
export async function sendTestAdminAlert(recipients: string[]): Promise<void> {
  const html = layout(`
    <p class="greeting" style="color:#16a34a;">✅ Admin Alert Notification Test</p>
    <p>This is a verification email confirming that your email alert recipients are properly configured and operational.</p>

    <div class="info-box">
      <div class="info-row"><span class="info-label">Status</span><span class="info-value" style="color:#16a34a;font-weight:800;">ACTIVE &amp; VERIFIED</span></div>
      <div class="info-row"><span class="info-label">Dispatched At</span><span class="info-value">${new Date().toUTCString()}</span></div>
      <div class="info-row"><span class="info-label">Configured Recipients</span><span class="info-value">${recipients.join(', ')}</span></div>
    </div>

    <p style="color:#475569;font-size:13px;">Whenever any customer submits an order, compressor RFQ, spare parts request, leasing inquiry, or message on the storefront, instant notification alerts will be delivered to this inbox.</p>

    <div style="text-align: center; margin: 24px 0;">
      <a href="${ADMIN_PORTAL}" class="btn" style="background:#16a34a;">Go to Admin Dashboard →</a>
    </div>
  `);

  await Promise.all(recipients.map((to) => sendEmail(to, `✅ Mandtech Alert Notification Test — Successful`, html)));
}

/* ── 4. Inquiry Acknowledgment (to customer) ─────────────── */
export async function sendInquiryAck(inquiry: {
  name: string;
  company: string;
  email: string;
  message: string;
  equipment_interests?: string[];
}): Promise<void> {
  const interestsHtml = inquiry.equipment_interests && inquiry.equipment_interests.length > 0
    ? `<p><strong>Interests noted:</strong> ${inquiry.equipment_interests.join(', ')}</p>`
    : '';

  const html = layout(`
    <p class="greeting">Thanks for reaching out, ${inquiry.name}!</p>
    <p>We've received your inquiry from <strong>${inquiry.company}</strong>. A regional coordinator will review your request and respond within <strong>2 business hours</strong>.</p>

    <div class="info-box">
      <p style="margin:0 0 8px;font-size:12px;color:#94a3b8;font-weight:700;text-transform:uppercase;">Your Message</p>
      <p style="margin:0;font-size:14px;color:#1e293b;line-height:1.7;">${inquiry.message}</p>
    </div>

    ${interestsHtml}

    <div class="divider"></div>
    <p>While you wait, explore our full catalog of industrial equipment and spare parts:</p>
    <a href="${SITE}" class="btn">Browse Equipment Catalog →</a>

    <p>For urgent inquiries, please call <strong>08064204187</strong> or WhatsApp us at <strong>08027779298</strong>.</p>
  `);

  await sendEmail(inquiry.email, `Inquiry Received — Mandtech Services will respond shortly`, html);
}

/* ── 5. Welcome Email (on customer registration) ─────────── */
export async function sendWelcomeEmail(user: {
  name: string;
  email: string;
  company?: string;
}): Promise<void> {
  const html = layout(`
    <p class="greeting">Welcome to Mandtech, ${user.name}! 🎉</p>
    <p>Your account has been created successfully${user.company ? ` for <strong>${user.company}</strong>` : ''}. You now have full access to our customer portal.</p>

    <div class="info-box">
      <div class="info-row"><span class="info-label">Name</span><span class="info-value">${user.name}</span></div>
      <div class="info-row"><span class="info-label">Email</span><span class="info-value">${user.email}</span></div>
      ${user.company ? `<div class="info-row"><span class="info-label">Company</span><span class="info-value">${user.company}</span></div>` : ''}
    </div>

    <p>With your account you can:</p>
    <ul style="color:#475569;font-size:14px;line-height:2;">
      <li>📦 Place yard requisition orders and track delivery in real-time</li>
      <li>📋 View your complete order history</li>
      <li>💬 Submit and track support tickets</li>
      <li>📄 Access documents (PFIs, invoices, waybills) from our DMS</li>
    </ul>

    <a href="${SITE}" class="btn">Go to Customer Portal →</a>

    <p>Questions? Our support team is reachable at <strong>08064204187</strong> or on WhatsApp at <strong>08027779298</strong>. We're here to keep your operations running.</p>
  `);

  await sendEmail(user.email, `Welcome to Mandtech Services — Account Confirmed`, html);
}

/* ── 6. Admin Quotation & Invoice Background Dispatch ──────── */
export async function sendQuotationInvoiceEmail(
  invoice: InvoicePdfData,
  publicPdfUrl?: string
): Promise<void> {
  const isInvoice = invoice.doc_type === 'invoice';
  const docTitle = isInvoice ? 'Commercial Tax Invoice' : 'Formal Commercial Quotation';
  const docRef = invoice.invoice_number;

  const pdfBuffer = await generateInvoicePdf(invoice);

  const formatNaira = (num: number) =>
    Number(num || 0).toLocaleString('en-NG', { minimumFractionDigits: 2, maximumFractionDigits: 2 });

  const lineItemsRows = (invoice.line_items || []).map((item, idx) => `
    <tr>
      <td style="padding: 10px 12px; border-bottom: 1px solid #e2e8f0; font-size: 13px; color: #475569;">${idx + 1}</td>
      <td style="padding: 10px 12px; border-bottom: 1px solid #e2e8f0; font-size: 13px; font-weight: 700; color: #0f172a;">${item.part_number || 'OEM'}</td>
      <td style="padding: 10px 12px; border-bottom: 1px solid #e2e8f0; font-size: 13px; color: #334155;">${item.product_name || item.description || 'Equipment Requisition'}</td>
      <td style="padding: 10px 12px; border-bottom: 1px solid #e2e8f0; font-size: 13px; text-align: center; color: #475569;">${item.qty}${item.uom ? ` ${item.uom}` : ''}</td>
      <td style="padding: 10px 12px; border-bottom: 1px solid #e2e8f0; font-size: 13px; text-align: right; color: #475569;">=N= ${formatNaira(item.unit_price)}</td>
      <td style="padding: 10px 12px; border-bottom: 1px solid #e2e8f0; font-size: 13px; text-align: right; font-weight: 700; color: #0f172a;">=N= ${formatNaira(item.total !== undefined ? item.total : item.qty * item.unit_price)}</td>
    </tr>
  `).join('');

  const html = layout(`
    <div style="background-color: #f8fafc; border: 1px solid #e2e8f0; border-radius: 8px; padding: 18px 22px; margin-bottom: 22px;">
      <div style="border-bottom: 1px solid #e2e8f0; padding-bottom: 12px; margin-bottom: 14px;">
        <span style="font-size: 11px; font-weight: 800; color: #16a34a; text-transform: uppercase; letter-spacing: 0.6px;">MANDTECH COMMERCIAL ENGINEERING</span>
        <h2 style="font-size: 18px; font-weight: 900; color: #0f172a; margin: 4px 0 0;">${docTitle}</h2>
        <div style="font-size: 13px; font-weight: 800; color: #15803d; font-family: monospace; margin-top: 4px;">REF: ${docRef}</div>
      </div>
      <p style="margin: 0; font-size: 13.5px; color: #334155; line-height: 1.5;">
        Dear <strong>${invoice.company}</strong> (Attn: ${invoice.contact_name || 'Procurement Desk'}),<br/>
        Please find attached our official ${docTitle.toLowerCase()} and technical pricing for your machinery &amp; component requisition.
      </p>
    </div>

    <table style="width: 100%; border-collapse: collapse; margin-bottom: 20px; border: 1px solid #e2e8f0; border-radius: 6px; overflow: hidden;">
      <thead>
        <tr style="background-color: #0f172a; color: #ffffff;">
          <th style="padding: 8px 12px; text-align: left; font-size: 11px; font-weight: 800;">S/N</th>
          <th style="padding: 8px 12px; text-align: left; font-size: 11px; font-weight: 800;">PART/CODE</th>
          <th style="padding: 8px 12px; text-align: left; font-size: 11px; font-weight: 800;">DESCRIPTION</th>
          <th style="padding: 8px 12px; text-align: center; font-size: 11px; font-weight: 800;">QTY</th>
          <th style="padding: 8px 12px; text-align: right; font-size: 11px; font-weight: 800;">UNIT (=N=)</th>
          <th style="padding: 8px 12px; text-align: right; font-size: 11px; font-weight: 800;">TOTAL (=N=)</th>
        </tr>
      </thead>
      <tbody>
        ${lineItemsRows}
      </tbody>
    </table>

    <div style="background-color: #f0fdf4; border: 1.5px solid #86efac; border-radius: 8px; padding: 16px 20px; margin-bottom: 24px; text-align: right;">
      <div style="font-size: 12px; color: #475569; margin-bottom: 4px;">Grand Total Contract Value:</div>
      <div style="font-size: 22px; font-weight: 900; color: #15803d; font-family: monospace;">=N= ${formatNaira(invoice.total)}</div>
      ${invoice.amount_in_words ? `<div style="font-size: 12px; font-weight: 700; color: #1e293b; margin-top: 4px;">(${invoice.amount_in_words})</div>` : ''}
    </div>

    <div style="background-color: #ffffff; border: 1px solid #cbd5e1; border-radius: 8px; padding: 16px 20px; margin-bottom: 24px;">
      <h4 style="font-size: 12px; font-weight: 800; color: #0f172a; margin: 0 0 8px; text-transform: uppercase; letter-spacing: 0.5px;">Designated Sterling Bank Settlement Account:</h4>
      <div style="font-size: 13px; color: #334155; line-height: 1.6;">
        <strong>Bank Name:</strong> Sterling Bank Plc<br/>
        <strong>Account Name:</strong> MANDTECH SERVICES LIMITED<br/>
        <strong>Account Number:</strong> <span style="font-size: 14px; font-weight: 900; color: #15803d;">01433839162</span> (NGN Current)<br/>
        <strong>TIN:</strong> 33865000001
      </div>
    </div>

    ${publicPdfUrl ? `
      <div style="text-align: center; margin: 26px 0;">
        <a href="${publicPdfUrl}" style="background-color: #16a34a; color: #ffffff; padding: 13px 26px; border-radius: 6px; font-size: 14px; font-weight: 800; text-decoration: none; display: inline-block;">
          📄 View / Download Official PDF Quotation
        </a>
      </div>
    ` : ''}

    <div style="font-size: 12px; color: #64748b; line-height: 1.6; border-top: 1px solid #e2e8f0; padding-top: 14px;">
      <strong>Delivery &amp; Commercial Terms:</strong><br/>
      ${(invoice.terms || 'Delivery within 21 working days after 100% advance payment & LPO. 14 calendar days quote validity.').replace(/\n/g, '<br/>')}
    </div>
  `);

  await sendEmailWithAttachment(
    invoice.email,
    `${docTitle} — Ref ${docRef} | Mandtech Services Limited`,
    html,
    [
      {
        filename: `Mandtech-${docRef}.pdf`,
        content: pdfBuffer,
        contentType: 'application/pdf',
      },
    ]
  );
}

/* ── 8. Official Waybill Dispatch Email (Print / Email Only) ── */
export async function sendWaybillEmail(waybill: WaybillPdfData): Promise<void> {
  if (!waybill.email) {
    throw new Error('Customer email address is required to send waybill');
  }
  const pdfBuffer = await generateWaybillPdf(waybill);
  const totalDelivered =
    waybill.total_qty_delivered !== undefined
      ? Number(waybill.total_qty_delivered)
      : (waybill.items || []).reduce((s, it) => s + Number(it.qty_supplied ?? 0), 0);

  const itemRows = (waybill.items || []).map((item, idx) => `
    <tr>
      <td style="padding: 8px 10px; border-bottom: 1px solid #e2e8f0; font-size: 12.5px; color: #475569;">${idx + 1}</td>
      <td style="padding: 8px 10px; border-bottom: 1px solid #e2e8f0; font-size: 12.5px; font-weight: 700; color: #0f172a;">${item.part_number || '—'}</td>
      <td style="padding: 8px 10px; border-bottom: 1px solid #e2e8f0; font-size: 12.5px; color: #334155;">${item.description}</td>
      <td style="padding: 8px 10px; border-bottom: 1px solid #e2e8f0; font-size: 12.5px; text-align: center; color: #475569;">${item.qty_needed}${item.uom ? ` ${item.uom}` : ''}</td>
      <td style="padding: 8px 10px; border-bottom: 1px solid #e2e8f0; font-size: 12.5px; text-align: center; font-weight: 700; color: #15803d;">${item.qty_supplied}${item.uom ? ` ${item.uom}` : ''}</td>
      <td style="padding: 8px 10px; border-bottom: 1px solid #e2e8f0; font-size: 12.5px; text-align: center; color: #334155;">${item.remarks || 'SUPPLIED'}</td>
    </tr>
  `).join('');

  const html = layout(`
    <div style="background-color: #f0fdf4; border: 1px solid #bbf7d0; border-radius: 8px; padding: 18px 22px; margin-bottom: 20px;">
      <span style="font-size: 11px; font-weight: 800; color: #15803d; text-transform: uppercase; letter-spacing: 0.6px;">MANDTECH DISPATCH &amp; DELIVERY NOTE</span>
      <h2 style="font-size: 18px; font-weight: 900; color: #0f172a; margin: 4px 0 0;">Official Waybill — ${waybill.waybill_number}</h2>
      ${waybill.your_ref ? `<div style="font-size: 12.5px; font-weight: 700; color: #334155; font-family: monospace; margin-top: 4px;">REF: ${waybill.your_ref}</div>` : ''}
      <p style="margin: 10px 0 0; font-size: 13.5px; color: #334155; line-height: 1.5;">
        Dear <strong>${waybill.company}</strong> (Attn: ${waybill.contact_name || 'Receiving Desk'}),<br/>
        Please find attached our official Waybill <strong>${waybill.waybill_number}</strong> for the items listed below.
      </p>
    </div>

    ${waybill.subject_line ? `<div style="font-size: 12.5px; font-weight: 800; color: #0f172a; text-transform: uppercase; margin-bottom: 8px;">${waybill.subject_line}</div>` : ''}

    <table style="width: 100%; border-collapse: collapse; margin-bottom: 18px; border: 1px solid #e2e8f0;">
      <thead>
        <tr style="background-color: #0f172a; color: #ffffff;">
          <th style="padding: 8px 10px; text-align: left; font-size: 11px;">S/N</th>
          <th style="padding: 8px 10px; text-align: left; font-size: 11px;">PRODUCT NO.</th>
          <th style="padding: 8px 10px; text-align: left; font-size: 11px;">DESCRIPTION</th>
          <th style="padding: 8px 10px; text-align: center; font-size: 11px;">QTY NEEDED</th>
          <th style="padding: 8px 10px; text-align: center; font-size: 11px;">QTY SUPPLIED</th>
          <th style="padding: 8px 10px; text-align: center; font-size: 11px;">REMARKS</th>
        </tr>
      </thead>
      <tbody>
        ${itemRows}
      </tbody>
    </table>

    <div style="background-color: #f8fafc; border: 1px solid #cbd5e1; border-radius: 8px; padding: 14px 18px; margin-bottom: 18px; font-size: 13px; color: #0f172a; font-weight: 800;">
      A total of ${totalDelivered} Items has been delivered / dispatched.
    </div>

    <div style="background-color: #fef9c3; border: 1px solid #facc15; border-radius: 6px; padding: 10px 14px; font-size: 11.5px; font-weight: 700; color: #713f12;">
      ${waybill.terms || 'T & C: Return of goods is only with 15% deduction, items being unused and undamaged. Only the original invoice/receipt is recognized.'}
    </div>
  `);

  await sendEmailWithAttachment(
    waybill.email,
    `Official Waybill — ${waybill.waybill_number}${waybill.your_ref ? ` (${waybill.your_ref})` : ''} | Mandtech Services Limited`,
    html,
    [
      {
        filename: `Mandtech-Waybill-${waybill.waybill_number}.pdf`,
        content: pdfBuffer,
        contentType: 'application/pdf',
      },
    ]
  );
}


/* ── 7. Payment Reminder / Outstanding Debt Notice ─────────── */
export async function sendPaymentReminderEmail(
  invoice: InvoicePdfData & {
    amount_paid?: number;
    balance_due?: number;
    due_date?: string | null;
    payment_terms?: string | null;
  },
  publicPdfUrl?: string,
  customNote?: string
): Promise<void> {
  const docRef = invoice.invoice_number;
  const total = Number(invoice.total || 0);
  const paid = Number(invoice.amount_paid || 0);
  const balance = invoice.balance_due !== undefined ? Number(invoice.balance_due) : Math.max(total - paid, 0);
  const dueDateStr = invoice.due_date
    ? new Date(invoice.due_date).toLocaleDateString('en-NG', { year: 'numeric', month: 'short', day: 'numeric' })
    : null;

  const pdfBuffer = await generateInvoicePdf(invoice);

  const formatNaira = (num: number) =>
    Number(num || 0).toLocaleString('en-NG', { minimumFractionDigits: 2, maximumFractionDigits: 2 });

  const html = layout(`
    <div style="background-color: #fff7ed; border: 1px solid #fed7aa; border-radius: 8px; padding: 18px 22px; margin-bottom: 22px;">
      <span style="font-size: 11px; font-weight: 800; color: #c2410c; text-transform: uppercase; letter-spacing: 0.6px;">ACCOUNTS RECEIVABLE REMINDER</span>
      <h2 style="font-size: 18px; font-weight: 900; color: #0f172a; margin: 4px 0 0;">Outstanding Balance Notice — ${docRef}</h2>
      <p style="margin: 10px 0 0; font-size: 13.5px; color: #334155; line-height: 1.5;">
        Dear <strong>${invoice.company}</strong> (Attn: ${invoice.contact_name || 'Accounts Payable'}),<br/>
        This is a friendly reminder regarding the outstanding balance on completed work covered by Invoice / Ref <strong>${docRef}</strong>.
      </p>
      ${customNote ? `<p style="margin: 10px 0 0; padding: 10px 12px; background: #ffffff; border-left: 3px solid #ea580c; font-size: 13px; color: #1e293b;">${customNote}</p>` : ''}
    </div>

    <table style="width: 100%; border-collapse: collapse; margin-bottom: 22px; border: 1px solid #e2e8f0;">
      <tr>
        <td style="padding: 10px 14px; border-bottom: 1px solid #e2e8f0; font-size: 13px; color: #475569;">Invoice Total</td>
        <td style="padding: 10px 14px; border-bottom: 1px solid #e2e8f0; font-size: 13px; font-weight: 700; text-align: right; font-family: monospace;">=N= ${formatNaira(total)}</td>
      </tr>
      <tr>
        <td style="padding: 10px 14px; border-bottom: 1px solid #e2e8f0; font-size: 13px; color: #475569;">Amount Paid to Date</td>
        <td style="padding: 10px 14px; border-bottom: 1px solid #e2e8f0; font-size: 13px; font-weight: 700; text-align: right; color: #15803d; font-family: monospace;">=N= ${formatNaira(paid)}</td>
      </tr>
      <tr style="background-color: #fef2f2;">
        <td style="padding: 12px 14px; font-size: 14px; font-weight: 900; color: #991b1b;">Outstanding Balance Due</td>
        <td style="padding: 12px 14px; font-size: 16px; font-weight: 900; text-align: right; color: #b91c1c; font-family: monospace;">=N= ${formatNaira(balance)}</td>
      </tr>
      ${dueDateStr ? `
      <tr>
        <td style="padding: 10px 14px; border-top: 1px solid #e2e8f0; font-size: 13px; color: #475569;">Payment Due Date</td>
        <td style="padding: 10px 14px; border-top: 1px solid #e2e8f0; font-size: 13px; font-weight: 700; text-align: right; color: #c2410c;">${dueDateStr}</td>
      </tr>` : ''}
    </table>

    <div style="background-color: #ffffff; border: 1px solid #cbd5e1; border-radius: 8px; padding: 16px 20px; margin-bottom: 22px;">
      <h4 style="font-size: 12px; font-weight: 800; color: #0f172a; margin: 0 0 8px; text-transform: uppercase; letter-spacing: 0.5px;">Remittance Account Details:</h4>
      <div style="font-size: 13px; color: #334155; line-height: 1.6;">
        <strong>Bank Name:</strong> Sterling Bank Plc<br/>
        <strong>Account Name:</strong> MANDTECH SERVICES LIMITED<br/>
        <strong>Account Number:</strong> <span style="font-size: 14px; font-weight: 900; color: #15803d;">01433839162</span> (NGN Current)<br/>
        <strong>Reference:</strong> ${docRef}
      </div>
    </div>

    ${publicPdfUrl ? `
      <div style="text-align: center; margin: 24px 0;">
        <a href="${publicPdfUrl}" style="background-color: #0f172a; color: #ffffff; padding: 12px 24px; border-radius: 6px; font-size: 13px; font-weight: 800; text-decoration: none; display: inline-block;">
          View / Download Invoice PDF
        </a>
      </div>
    ` : ''}

    <p style="font-size: 12.5px; color: #475569;">Please share your remittance advice / payment receipt upon transfer so we can update your account ledger promptly.</p>
  `);

  await sendEmailWithAttachment(
    invoice.email,
    `Payment Reminder: Outstanding Balance =N= ${formatNaira(balance)} — Ref ${docRef} | Mandtech Services`,
    html,
    [
      {
        filename: `Mandtech-${docRef}.pdf`,
        content: pdfBuffer,
        contentType: 'application/pdf',
      },
    ]
  );
}



