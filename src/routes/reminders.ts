import { Router, Response } from 'express';
import { z } from 'zod';
import { pool } from '../db';
import { validate } from '../middleware/validate';
import { AuthRequest } from '../middleware/auth';
import { ensureTicketsSchema } from './tickets';
import { ensureSourceClaimColumns } from '../services/quoteClaim';
import { getCompletedDebtSummary } from './receivables';

export const remindersRouter = Router();

let snoozeSchemaReady: Promise<void> | null = null;
function ensureSnoozeSchema(): Promise<void> {
  if (!snoozeSchemaReady) {
    snoozeSchemaReady = (async () => {
      await pool.query(`
        CREATE TABLE IF NOT EXISTS reminder_snoozes (
          item_key      TEXT PRIMARY KEY,
          snoozed_until TIMESTAMPTZ NOT NULL,
          snoozed_by    TEXT,
          created_at    TIMESTAMPTZ NOT NULL DEFAULT NOW()
        );
      `);
    })().catch((err: Error) => {
      snoozeSchemaReady = null;
      console.error('[reminders] schema error:', err.message);
      throw err;
    });
  }
  return snoozeSchemaReady;
}

export type ReminderSeverity = 'emergency' | 'stale' | 'attention';
export type ReminderTargetTab =
  | 'service-tracking'
  | 'orders'
  | 'compressor-requests'
  | 'spare-parts-requests'
  | 'leasing-requests'
  | 'lubricant-requests'
  | 'enquiries';

export interface PendingJobAlert {
  item_key: string;
  severity: ReminderSeverity;
  reason_label: string;
  category: string;
  target_tab: ReminderTargetTab;
  ref_code: string;
  company: string;
  title: string;
  status_label: string;
  assigned_to: string | null;
  hours_open: number;
  hours_stale: number;
  created_at: string;
  updated_at: string;
}

function hoursBetween(isoDate: string | Date | null | undefined): number {
  if (!isoDate) return 0;
  const ms = Date.now() - new Date(isoDate).getTime();
  return Math.max(0, Math.round(ms / 3600000));
}

// ── Admin: GET /api/admin/reminders/uncompleted ───────────
remindersRouter.get('/uncompleted', async (_req: AuthRequest, res: Response) => {
  await Promise.all([
    ensureSnoozeSchema(),
    ensureTicketsSchema(),
    ensureSourceClaimColumns('spare_parts'),
    ensureSourceClaimColumns('compressor'),
    ensureSourceClaimColumns('leasing'),
    ensureSourceClaimColumns('lubricants'),
    ensureSourceClaimColumns('order'),
    ensureSourceClaimColumns('enquiry'),
  ]);

  const [
    snoozeRes,
    ticketsRes,
    ordersRes,
    spareRes,
    compRes,
    leaseRes,
    lubRes,
    inqRes,
    debtData,
  ] = await Promise.all([
    pool.query('SELECT item_key, snoozed_until FROM reminder_snoozes WHERE snoozed_until > NOW()'),
    pool.query(`SELECT * FROM service_tickets WHERE status NOT IN ('completed', 'cancelled')`),
    pool.query(`SELECT * FROM orders WHERE status NOT IN ('delivered', 'cancelled')`),
    pool.query(`SELECT * FROM spare_parts_requests WHERE status IN ('new', 'contacted')`),
    pool.query(`SELECT * FROM compressor_requests WHERE status IN ('new', 'contacted')`),
    pool.query(`SELECT * FROM leasing_requests WHERE status IN ('new', 'contacted')`),
    pool.query(`SELECT * FROM lubricant_requests WHERE status IN ('new', 'contacted')`),
    pool.query(`SELECT * FROM inquiries WHERE status IN ('new', 'in_review')`),
    getCompletedDebtSummary(),
  ]);

  const activeSnoozes = new Set<string>(snoozeRes.rows.map((r) => r.item_key));
  const alerts: PendingJobAlert[] = [];

  // 1. Open Field Service Tickets (Immediate if Emergency, 24h+ if unassigned, 72h+ without update)
  for (const t of ticketsRes.rows) {
    const key = `ticket:${t.id}`;
    if (activeSnoozes.has(key)) continue;

    const hoursOpen = hoursBetween(t.created_at);
    const hoursStale = hoursBetween(t.updated_at || t.created_at);
    const isEmergency = String(t.urgency || '').toLowerCase().includes('emergency');
    const isUnassigned = !String(t.assigned_engineer || '').trim();

    let severity: ReminderSeverity | null = null;
    let reason = '';

    if (isEmergency) {
      severity = 'emergency';
      reason = 'Emergency Site Breakdown';
    } else if (hoursStale >= 72) {
      severity = 'stale';
      reason = `No update in ${Math.floor(hoursStale / 24)}d`;
    } else if (isUnassigned && hoursOpen >= 24) {
      severity = 'attention';
      reason = `Unassigned (${Math.floor(hoursOpen / 24)}d+)`;
    }

    if (!severity) continue;

    alerts.push({
      item_key: key,
      severity,
      reason_label: reason,
      category: 'Field Service',
      target_tab: 'service-tracking',
      ref_code: t.id,
      company: t.company_name || 'Mandtech Client',
      title: `${t.service_type || 'Servicing'} — ${t.asset_serial_id || 'Unit'}`,
      status_label: String(t.status || 'received').replace(/_/g, ' '),
      assigned_to: t.assigned_engineer || null,
      hours_open: hoursOpen,
      hours_stale: hoursStale,
      created_at: t.created_at,
      updated_at: t.updated_at || t.created_at,
    });
  }

  // 2. Open Yard Orders (24h+ waiting confirmation, 72h+ without progress update)
  for (const o of ordersRes.rows) {
    const key = `order:${o.id}`;
    if (activeSnoozes.has(key)) continue;

    const hoursOpen = hoursBetween(o.created_at);
    const hoursStale = hoursBetween(o.updated_at || o.created_at);

    let severity: ReminderSeverity | null = null;
    let reason = '';

    if (hoursStale >= 72) {
      severity = 'stale';
      reason = `Stalled ${Math.floor(hoursStale / 24)}d in ${String(o.status).replace(/_/g, ' ')}`;
    } else if (o.status === 'order_placed' && hoursOpen >= 24) {
      severity = 'attention';
      reason = `Awaiting confirmation (${Math.floor(hoursOpen / 24)}d+)`;
    }

    if (!severity) continue;

    alerts.push({
      item_key: key,
      severity,
      reason_label: reason,
      category: 'Yard Order',
      target_tab: 'orders',
      ref_code: o.id,
      company: o.company || o.customer_name || 'Yard Customer',
      title: `Yard Order (${Array.isArray(o.items) ? o.items.length : 0} item(s))`,
      status_label: String(o.status || 'order_placed').replace(/_/g, ' '),
      assigned_to: o.assigned_name || null,
      hours_open: hoursOpen,
      hours_stale: hoursStale,
      created_at: o.created_at,
      updated_at: o.updated_at || o.created_at,
    });
  }

  // 3. Unquoted / Unattended Requests (24h+ with no quotation issued)
  const pushUnquoted = (
    rows: any[],
    prefix: string,
    tab: ReminderTargetTab,
    category: string,
    getCompany: (r: any) => string,
    getTitle: (r: any) => string,
    getRef: (r: any) => string
  ) => {
    for (const r of rows) {
      if (r.quoted_invoice_id) continue;
      const key = `${prefix}:${r.id}`;
      if (activeSnoozes.has(key)) continue;

      const hoursOpen = hoursBetween(r.created_at);
      if (hoursOpen < 24) continue;

      const hoursStale = hoursBetween(r.updated_at || r.created_at);
      const severity: ReminderSeverity = hoursOpen >= 72 ? 'stale' : 'attention';

      alerts.push({
        item_key: key,
        severity,
        reason_label: `Unquoted (${Math.floor(hoursOpen / 24)}d+)`,
        category,
        target_tab: tab,
        ref_code: getRef(r),
        company: getCompany(r),
        title: getTitle(r),
        status_label: String(r.status || 'new').replace(/_/g, ' '),
        assigned_to: r.assigned_name || null,
        hours_open: hoursOpen,
        hours_stale: hoursStale,
        created_at: r.created_at,
        updated_at: r.updated_at || r.created_at,
      });
    }
  };

  pushUnquoted(
    spareRes.rows,
    'spare_parts',
    'spare-parts-requests',
    'Spare Parts RFQ',
    (r) => r.company_name || 'Parts Client',
    (r) => `${r.brand || ''} ${r.part_name || 'Spare Part'}${r.requires_servicing ? ' (+ Servicing)' : ''}`.trim(),
    (r) => `SPR-${String(r.id).slice(0, 8).toUpperCase()}`
  );

  pushUnquoted(
    compRes.rows,
    'compressor',
    'compressor-requests',
    'Compressor RFQ',
    (r) => r.company_name || 'Compressor Client',
    (r) => `${r.brand || ''} ${r.compressor_type || 'Compressor'} Request`.trim(),
    (r) => `CMP-${String(r.id).slice(0, 8).toUpperCase()}`
  );

  pushUnquoted(
    leaseRes.rows,
    'leasing',
    'leasing-requests',
    'Leasing RFQ',
    (r) => r.company_name || 'Leasing Client',
    (r) => `${r.brand || ''} Lease (${r.duration || 'Fleet'})`.trim(),
    (r) => `LSE-${String(r.id).slice(0, 8).toUpperCase()}`
  );

  pushUnquoted(
    lubRes.rows,
    'lubricants',
    'lubricant-requests',
    'Lubricants RFQ',
    (r) => r.company_name || 'Lubricants Client',
    (r) => `${r.brand || ''} ${r.fluid_type || 'Fluid'} (${r.volume || ''})`.trim(),
    (r) => `LUB-${String(r.id).slice(0, 8).toUpperCase()}`
  );

  pushUnquoted(
    inqRes.rows,
    'enquiry',
    'enquiries',
    'Enquiry / RFQ',
    (r) => r.company || r.name || 'Enquiry',
    (r) => `${r.requires_servicing ? '[Servicing] ' : ''}${(r.message || 'Customer Enquiry').slice(0, 65)}`,
    (r) => `RFQ-${String(r.id).slice(0, 8).toUpperCase()}`
  );

  // Sort: emergency -> stale -> attention, then oldest/most stale first
  const sevRank: Record<ReminderSeverity, number> = { emergency: 0, stale: 1, attention: 2 };
  alerts.sort((a, b) => {
    if (sevRank[a.severity] !== sevRank[b.severity]) {
      return sevRank[a.severity] - sevRank[b.severity];
    }
    return b.hours_stale - a.hours_stale || b.hours_open - a.hours_open;
  });

  res.json({
    alerts,
    counts: {
      total_alerts: alerts.length,
      emergency_count: alerts.filter((a) => a.severity === 'emergency').length,
      stale_count: alerts.filter((a) => a.severity === 'stale').length,
      attention_count: alerts.filter((a) => a.severity === 'attention').length,
      total_active_tickets: ticketsRes.rows.length,
      total_open_orders: ordersRes.rows.length,
    },
    debt_summary: {
      total_debt: debtData.summary.total_debt,
      overdue_total: debtData.summary.overdue_total,
      overdue_count: debtData.summary.overdue_count,
      unbilled_count: debtData.summary.unbilled_count,
      total_open_debt_jobs: debtData.summary.total_open_debt_jobs,
    },
  });
});

// ── Admin: POST /api/admin/reminders/snooze ───────────────
const snoozeSchema = z.object({
  item_key: z.string().min(3),
  hours: z.number().min(1).max(168).optional().default(24),
});

remindersRouter.post('/snooze', validate(snoozeSchema), async (req: AuthRequest, res: Response) => {
  await ensureSnoozeSchema();
  const { item_key, hours } = req.body as z.infer<typeof snoozeSchema>;
  const snoozedUntil = new Date(Date.now() + hours * 3600000);

  await pool.query(
    `INSERT INTO reminder_snoozes (item_key, snoozed_until, snoozed_by)
     VALUES ($1, $2, $3)
     ON CONFLICT (item_key) DO UPDATE SET
       snoozed_until = EXCLUDED.snoozed_until,
       snoozed_by = EXCLUDED.snoozed_by`,
    [item_key, snoozedUntil.toISOString(), req.user?.email || null]
  );

  res.json({
    success: true,
    item_key,
    snoozed_until: snoozedUntil.toISOString(),
  });
});

export default remindersRouter;
