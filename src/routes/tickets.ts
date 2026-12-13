import { Router, Request, Response } from 'express';
import { z } from 'zod';
import { pool } from '../db';
import { validate } from '../middleware/validate';

export const ticketsRouter = Router();
export const adminTicketsRouter = Router();

export const SERVICE_TICKET_STATUSES = [
  'received',
  'parts_staged',
  'assigned',
  'in_dispatch',
  'on_site_servicing',
  'testing_commissioning',
  'completed',
  'cancelled',
] as const;

export const SERVICE_STATUS_LABELS: Record<string, string> = {
  received: 'Service Job Logged',
  parts_staged: 'Spare Parts Staged',
  assigned: 'Engineer Assigned',
  in_dispatch: 'Engineers Mobilized / En Route',
  on_site_servicing: 'On-Site Servicing in Progress',
  testing_commissioning: 'Testing & Commissioning',
  completed: 'Servicing Completed & Verified',
  cancelled: 'Cancelled',
};

let ticketsSchemaReady: Promise<void> | null = null;

export function ensureTicketsSchema(): Promise<void> {
  if (!ticketsSchemaReady) {
    ticketsSchemaReady = (async () => {
      await pool.query(`
        ALTER TABLE service_tickets
          ALTER COLUMN status TYPE VARCHAR(40),
          ADD COLUMN IF NOT EXISTS source_type TEXT,
          ADD COLUMN IF NOT EXISTS source_id TEXT,
          ADD COLUMN IF NOT EXISTS company_name TEXT,
          ADD COLUMN IF NOT EXISTS contact_name TEXT,
          ADD COLUMN IF NOT EXISTS email TEXT,
          ADD COLUMN IF NOT EXISTS phone TEXT,
          ADD COLUMN IF NOT EXISTS site_address TEXT,
          ADD COLUMN IF NOT EXISTS quoted_invoice_number TEXT,
          ADD COLUMN IF NOT EXISTS requires_parts BOOLEAN NOT NULL DEFAULT FALSE,
          ADD COLUMN IF NOT EXISTS completed_at TIMESTAMPTZ;
      `);
      await pool.query(`
        UPDATE service_tickets
        SET completed_at = COALESCE(updated_at, created_at)
        WHERE status = 'completed' AND completed_at IS NULL;
      `);

      await pool.query(`
        ALTER TABLE service_tickets DROP CONSTRAINT IF EXISTS service_tickets_status_check;
        ALTER TABLE service_tickets ADD CONSTRAINT service_tickets_status_check
          CHECK (status IN ('received','parts_staged','assigned','in_dispatch','on_site_servicing','testing_commissioning','completed','cancelled'));
      `);

      await pool.query(`
        CREATE INDEX IF NOT EXISTS idx_service_tickets_source
          ON service_tickets(source_type, source_id)
          WHERE source_type IS NOT NULL AND source_id IS NOT NULL;
      `);

      // Ensure source tables have service_ticket_id reference column
      for (const tbl of ['spare_parts_requests', 'orders', 'inquiries']) {
        await pool.query(`
          ALTER TABLE ${tbl} ADD COLUMN IF NOT EXISTS service_ticket_id TEXT;
        `).catch(() => {});
      }
    })().catch((err: Error) => {
      ticketsSchemaReady = null;
      console.error('[tickets] schema migration error:', err.message);
      throw err;
    });
  }
  return ticketsSchemaReady;
}

ensureTicketsSchema().catch(() => {});

/** Generate MT-xxxxxx ticket ID */
function generateTicketId(): string {
  return 'MT-' + Math.floor(100000 + Math.random() * 900000).toString();
}

function nowTimeLabel(): string {
  return new Date().toLocaleTimeString('en-NG', { hour: '2-digit', minute: '2-digit' });
}

async function linkTicketToSource(
  sourceType: string | null | undefined,
  sourceId: string | null | undefined,
  ticketId: string
): Promise<void> {
  if (!sourceType || !sourceId) return;
  const tableMap: Record<string, { table: string; whereSql: string }> = {
    spare_parts: { table: 'spare_parts_requests', whereSql: 'id::text = $2' },
    order: { table: 'orders', whereSql: 'UPPER(id) = UPPER($2)' },
    enquiry: { table: 'inquiries', whereSql: 'id::text = $2' },
  };
  const cfg = tableMap[sourceType];
  if (!cfg) return;
  try {
    await pool.query(
      `UPDATE ${cfg.table} SET service_ticket_id = $1, updated_at = NOW() WHERE ${cfg.whereSql}`,
      [ticketId, sourceId]
    );
  } catch (err: any) {
    console.warn(`[tickets] Failed to link ${ticketId} to ${sourceType}:${sourceId}:`, err.message);
  }
}

const ticketSchema = z.object({
  asset_serial_id:    z.string().min(1),
  service_type:       z.enum([
    'Preventive Maintenance',
    'Emergency Breakdown Servicing',
    'Equipment Installation',
    'Calibration & Diagnostic Check',
  ]),
  description:        z.string().min(10),
  urgency:            z.enum(['Standard Route', 'High Priority', 'Emergency Site Breakdown']).default('Standard Route'),
  authorize_dispatch: z.boolean(),
});

const adminCreateTicketSchema = z.object({
  source_type:           z.enum(['spare_parts', 'order', 'enquiry', 'direct']).optional().default('direct'),
  source_id:             z.string().optional().nullable(),
  company_name:          z.string().optional().default(''),
  contact_name:          z.string().optional().default(''),
  email:                 z.string().optional().default(''),
  phone:                 z.string().optional().default(''),
  site_address:          z.string().optional().default(''),
  asset_serial_id:       z.string().optional().default('PARTS + ON-SITE SERVICING'),
  service_type:          z.string().min(1).default('Parts Replacement & On-Site Servicing'),
  description:           z.string().min(3),
  urgency:               z.enum(['Standard Route', 'High Priority', 'Emergency Site Breakdown']).optional().default('Standard Route'),
  status:                z.enum(SERVICE_TICKET_STATUSES).optional().default('received'),
  assigned_engineer:     z.string().optional().nullable(),
  eta:                   z.string().optional().nullable(),
  quoted_invoice_number: z.string().optional().nullable(),
  requires_parts:        z.boolean().optional().default(true),
  initial_note:          z.string().optional(),
});

// ── Public: POST /api/tickets ─────────────────────────────
ticketsRouter.post('/', validate(ticketSchema), async (req: Request, res: Response) => {
  await ensureTicketsSchema();
  const d = req.body as z.infer<typeof ticketSchema>;

  if (!d.authorize_dispatch) {
    res.status(400).json({ error: 'Dispatch authorization is required' });
    return;
  }

  let ticketId = generateTicketId();
  for (let i = 0; i < 3; i++) {
    const existing = await pool.query('SELECT id FROM service_tickets WHERE id = $1', [ticketId]);
    if (!existing.rows[0]) break;
    ticketId = generateTicketId();
  }

  const client = await pool.connect();
  try {
    await client.query('BEGIN');
    await client.query(
      `INSERT INTO service_tickets (id, asset_serial_id, service_type, description, urgency, authorize_dispatch, source_type)
       VALUES ($1,$2,$3,$4,$5,$6,'direct')`,
      [ticketId, d.asset_serial_id, d.service_type, d.description, d.urgency, d.authorize_dispatch]
    );
    await client.query(
      `INSERT INTO ticket_logs (ticket_id, time_label, log_text) VALUES ($1, $2, $3)`,
      [ticketId, nowTimeLabel(), 'Service ticket received and cataloged via web portal.']
    );
    await client.query('COMMIT');
  } catch (err) {
    await client.query('ROLLBACK');
    throw err;
  } finally {
    client.release();
  }

  res.status(201).json({
    message: 'Service intake ticket submitted successfully.',
    ticket_id: ticketId,
  });
});

// ── Public: GET /api/tickets/:id ──────────────────────────
ticketsRouter.get('/:id', async (req: Request, res: Response) => {
  await ensureTicketsSchema();
  const ticketId = (req.params.id as string).toUpperCase().trim();

  const ticketResult = await pool.query(
    'SELECT * FROM service_tickets WHERE UPPER(id) = $1',
    [ticketId]
  );
  const ticket = ticketResult.rows[0];
  if (!ticket) {
    res.status(404).json({
      error: 'Ticket not found. Make sure to input your correct MT ticket number (e.g. MT-824021).',
    });
    return;
  }

  const logsResult = await pool.query(
    'SELECT time_label, log_text, created_at FROM ticket_logs WHERE ticket_id = $1 ORDER BY created_at ASC',
    [ticket.id]
  );

  res.json({
    data: {
      ...ticket,
      logs: logsResult.rows.map((l) => ({ time: l.time_label, text: l.log_text, created_at: l.created_at })),
    },
  });
});

// ── Admin: GET /api/admin/tickets/stats ───────────────────
adminTicketsRouter.get(['/stats', '/admin/stats'], async (_req: Request, res: Response) => {
  await ensureTicketsSchema();
  const resCounts = await pool.query(`
    SELECT
      COUNT(*) AS total,
      COUNT(*) FILTER (WHERE status NOT IN ('completed', 'cancelled')) AS active_count,
      COUNT(*) FILTER (WHERE status = 'received') AS received_count,
      COUNT(*) FILTER (WHERE status = 'parts_staged') AS parts_staged_count,
      COUNT(*) FILTER (WHERE status = 'assigned') AS assigned_count,
      COUNT(*) FILTER (WHERE status = 'in_dispatch') AS in_dispatch_count,
      COUNT(*) FILTER (WHERE status = 'on_site_servicing') AS on_site_count,
      COUNT(*) FILTER (WHERE status = 'testing_commissioning') AS testing_count,
      COUNT(*) FILTER (WHERE status = 'completed') AS completed_count
    FROM service_tickets
  `);
  const s = resCounts.rows[0];
  res.json({
    data: {
      total: Number(s.total),
      active: Number(s.active_count),
      received: Number(s.received_count),
      parts_staged: Number(s.parts_staged_count),
      assigned: Number(s.assigned_count),
      in_dispatch: Number(s.in_dispatch_count),
      on_site_servicing: Number(s.on_site_count),
      testing_commissioning: Number(s.testing_count),
      completed: Number(s.completed_count),
    },
  });
});

// ── Admin: GET /api/admin/tickets ─────────────────────────
adminTicketsRouter.get(['/', '/all', '/admin/all', '/admin'], async (req: Request, res: Response) => {
  await ensureTicketsSchema();
  const { status, source_type, search, page = '1', limit = '25' } = req.query;
  const p = Math.max(1, parseInt(page as string, 10) || 1);
  const l = Math.min(100, Math.max(1, parseInt(limit as string, 10) || 25));
  const offset = (p - 1) * l;

  const conditions: string[] = [];
  const params: unknown[] = [];

  if (status && status !== 'all') {
    if (status === 'active') {
      conditions.push(`status NOT IN ('completed', 'cancelled')`);
    } else {
      params.push(status);
      conditions.push(`status = $${params.length}`);
    }
  }
  if (source_type && source_type !== 'all') {
    params.push(source_type);
    conditions.push(`source_type = $${params.length}`);
  }
  if (search && String(search).trim() !== '') {
    params.push(`%${String(search).trim()}%`);
    const idx = params.length;
    conditions.push(`(
      id ILIKE $${idx} OR
      asset_serial_id ILIKE $${idx} OR
      company_name ILIKE $${idx} OR
      contact_name ILIKE $${idx} OR
      email ILIKE $${idx} OR
      assigned_engineer ILIKE $${idx} OR
      quoted_invoice_number ILIKE $${idx} OR
      source_id ILIKE $${idx}
    )`);
  }

  const where = conditions.length ? `WHERE ${conditions.join(' AND ')}` : '';

  const [countResult, dataResult] = await Promise.all([
    pool.query(`SELECT COUNT(*) FROM service_tickets ${where}`, params),
    pool.query(
      `SELECT st.*,
        (SELECT json_agg(sub ORDER BY sub.created_at ASC)
         FROM (SELECT time_label AS time, log_text AS text, created_at FROM ticket_logs WHERE ticket_id = st.id ORDER BY created_at ASC) sub
        ) AS logs,
        (SELECT row_to_json(inv_sub)
         FROM (
           SELECT id, invoice_number, doc_type, status, total, amount_paid, balance_due, due_date, currency
           FROM invoices i
           WHERE i.status != 'cancelled'
             AND (
               (st.quoted_invoice_number IS NOT NULL AND i.invoice_number = st.quoted_invoice_number)
               OR (st.source_type IS NOT NULL AND st.source_id IS NOT NULL AND i.source_type = st.source_type AND i.source_id = st.source_id)
             )
           ORDER BY (CASE WHEN i.doc_type = 'invoice' THEN 0 ELSE 1 END), i.updated_at DESC
           LIMIT 1
         ) inv_sub
        ) AS invoice_summary
       FROM service_tickets st
       ${where}
       ORDER BY st.updated_at DESC, st.created_at DESC
       LIMIT $${params.length + 1} OFFSET $${params.length + 2}`,
      [...params, l, offset]
    ),
  ]);

  const total = Number(countResult.rows[0].count);
  res.json({
    data: dataResult.rows.map((r) => ({ ...r, logs: r.logs || [] })),
    total,
    page: p,
    limit: l,
    pages: Math.ceil(total / l),
  });
});

// ── Admin: POST /api/admin/tickets (Create / Link Service Job) ──
adminTicketsRouter.post(['/', '/admin'], validate(adminCreateTicketSchema), async (req: Request, res: Response) => {
  await ensureTicketsSchema();
  const d = req.body as z.infer<typeof adminCreateTicketSchema>;

  if (d.source_type && d.source_type !== 'direct' && d.source_id) {
    const existingRes = await pool.query(
      `SELECT * FROM service_tickets
       WHERE source_type = $1 AND UPPER(source_id) = UPPER($2) AND status != 'cancelled'
       ORDER BY created_at DESC LIMIT 1`,
      [d.source_type, d.source_id]
    );
    if (existingRes.rows[0]) {
      const existing = existingRes.rows[0];
      await linkTicketToSource(d.source_type, d.source_id, existing.id);
      const logsRes = await pool.query(
        'SELECT time_label AS time, log_text AS text, created_at FROM ticket_logs WHERE ticket_id = $1 ORDER BY created_at ASC',
        [existing.id]
      );
      res.status(200).json({
        already_exists: true,
        message: `Linked existing service job ${existing.id}`,
        data: { ...existing, logs: logsRes.rows },
      });
      return;
    }
  }

  let ticketId = generateTicketId();
  for (let i = 0; i < 4; i++) {
    const existing = await pool.query('SELECT id FROM service_tickets WHERE id = $1', [ticketId]);
    if (!existing.rows[0]) break;
    ticketId = generateTicketId();
  }

  const effectiveStatus = d.assigned_engineer && d.status === 'received' ? 'assigned' : d.status;
  const initialLog =
    d.initial_note?.trim() ||
    (d.source_type && d.source_type !== 'direct'
      ? `Service job created from ${d.source_type.replace('_', ' ')} request${d.assigned_engineer ? ` and assigned to ${d.assigned_engineer}` : ''}.`
      : 'Service job logged by Mandtech operations desk.');

  const client = await pool.connect();
  try {
    await client.query('BEGIN');
    await client.query(
      `INSERT INTO service_tickets (
         id, asset_serial_id, service_type, description, urgency, status,
         assigned_engineer, eta, authorize_dispatch,
         source_type, source_id, company_name, contact_name, email, phone,
         site_address, quoted_invoice_number, requires_parts
       )
       VALUES ($1,$2,$3,$4,$5,$6,$7,$8,TRUE,$9,$10,$11,$12,$13,$14,$15,$16,$17)`,
      [
        ticketId,
        d.asset_serial_id,
        d.service_type,
        d.description,
        d.urgency,
        effectiveStatus,
        d.assigned_engineer?.trim() || null,
        d.eta?.trim() || null,
        d.source_type,
        d.source_id ?? null,
        d.company_name || null,
        d.contact_name || null,
        d.email || null,
        d.phone || null,
        d.site_address || null,
        d.quoted_invoice_number || null,
        Boolean(d.requires_parts),
      ]
    );
    await client.query(
      `INSERT INTO ticket_logs (ticket_id, time_label, log_text) VALUES ($1, $2, $3)`,
      [ticketId, nowTimeLabel(), initialLog]
    );
    await client.query('COMMIT');
  } catch (err) {
    await client.query('ROLLBACK');
    throw err;
  } finally {
    client.release();
  }

  await linkTicketToSource(d.source_type, d.source_id, ticketId);

  const [createdRes, logsRes] = await Promise.all([
    pool.query('SELECT * FROM service_tickets WHERE id = $1', [ticketId]),
    pool.query('SELECT time_label AS time, log_text AS text, created_at FROM ticket_logs WHERE ticket_id = $1 ORDER BY created_at ASC', [ticketId]),
  ]);

  res.status(201).json({
    already_exists: false,
    message: `Service job ${ticketId} created.`,
    data: { ...createdRes.rows[0], logs: logsRes.rows },
  });
});

// ── Admin: GET /api/admin/tickets/:id ─────────────────────
adminTicketsRouter.get(['/:id', '/admin/:id'], async (req: Request, res: Response) => {
  await ensureTicketsSchema();
  const ticketId = (req.params.id as string).toUpperCase().trim();

  const ticketResult = await pool.query(
    'SELECT * FROM service_tickets WHERE UPPER(id) = $1',
    [ticketId]
  );
  const ticket = ticketResult.rows[0];
  if (!ticket) {
    res.status(404).json({ error: 'Ticket not found.' });
    return;
  }

  const logsResult = await pool.query(
    'SELECT time_label, log_text, created_at FROM ticket_logs WHERE ticket_id = $1 ORDER BY created_at ASC',
    [ticket.id]
  );

  res.json({
    data: {
      ...ticket,
      logs: logsResult.rows.map((l) => ({ time: l.time_label, text: l.log_text, created_at: l.created_at })),
    },
  });
});

// ── Admin: PUT /api/admin/tickets/:id ─────────────────────
adminTicketsRouter.put(['/:id', '/admin/:id'], async (req: Request, res: Response) => {
  await ensureTicketsSchema();
  const {
    status,
    assigned_engineer,
    eta,
    service_type,
    site_address,
    quoted_invoice_number,
    log_note,
  } = req.body as {
    status?: string;
    assigned_engineer?: string;
    eta?: string;
    service_type?: string;
    site_address?: string;
    quoted_invoice_number?: string;
    log_note?: string;
  };

  if (status && !(SERVICE_TICKET_STATUSES as readonly string[]).includes(status)) {
    res.status(400).json({ error: 'Invalid status' });
    return;
  }

  const ticketId = (req.params.id as string).toUpperCase().trim();
  const prevRes = await pool.query('SELECT * FROM service_tickets WHERE UPPER(id) = $1', [ticketId]);
  const prev = prevRes.rows[0];
  if (!prev) {
    res.status(404).json({ error: 'Ticket not found' });
    return;
  }

  const result = await pool.query(
    `UPDATE service_tickets SET
       status = COALESCE($1, status),
       assigned_engineer = COALESCE($2, assigned_engineer),
       eta = COALESCE($3, eta),
       service_type = COALESCE($4, service_type),
       site_address = COALESCE($5, site_address),
       quoted_invoice_number = COALESCE($6, quoted_invoice_number),
       completed_at = CASE
         WHEN $1 = 'completed' THEN COALESCE(completed_at, NOW())
         WHEN $1 IS NOT NULL AND $1 != 'completed' THEN NULL
         ELSE completed_at
       END,
       updated_at = NOW()
     WHERE UPPER(id) = $7 RETURNING *`,
    [
      status ?? null,
      assigned_engineer !== undefined ? (assigned_engineer.trim() || null) : null,
      eta !== undefined ? (eta.trim() || null) : null,
      service_type ?? null,
      site_address ?? null,
      quoted_invoice_number ?? null,
      ticketId,
    ]
  );

  const autoNotes: string[] = [];
  if (status && status !== prev.status) {
    autoNotes.push(`Status updated to "${SERVICE_STATUS_LABELS[status] || status}"`);
  }
  if (assigned_engineer && assigned_engineer.trim() !== (prev.assigned_engineer || '')) {
    autoNotes.push(`Assigned Engineer: ${assigned_engineer.trim()}`);
  }
  if (eta && eta.trim() !== (prev.eta || '')) {
    autoNotes.push(`Schedule / ETA: ${eta.trim()}`);
  }
  if (log_note?.trim()) {
    autoNotes.push(log_note.trim());
  }

  if (autoNotes.length > 0) {
    await pool.query(
      `INSERT INTO ticket_logs (ticket_id, time_label, log_text) VALUES ($1, $2, $3)`,
      [prev.id, nowTimeLabel(), autoNotes.join(' — ')]
    );
  }

  const logsRes = await pool.query(
    'SELECT time_label AS time, log_text AS text, created_at FROM ticket_logs WHERE ticket_id = $1 ORDER BY created_at ASC',
    [prev.id]
  );

  res.json({ data: { ...result.rows[0], logs: logsRes.rows } });
});

// ── Admin: POST /api/admin/tickets/:id/logs ───────────────
adminTicketsRouter.post(['/:id/logs', '/admin/:id/logs'], async (req: Request, res: Response) => {
  await ensureTicketsSchema();
  const { time_label, log_text } = req.body as { time_label?: string; log_text: string };
  if (!log_text?.trim()) {
    res.status(400).json({ error: 'log_text is required' });
    return;
  }

  const ticketId = (req.params.id as string).toUpperCase().trim();
  const timeLabel = time_label || nowTimeLabel();

  const result = await pool.query(
    `INSERT INTO ticket_logs (ticket_id, time_label, log_text) VALUES ($1,$2,$3) RETURNING *`,
    [ticketId, timeLabel, log_text.trim()]
  );
  await pool.query('UPDATE service_tickets SET updated_at = NOW() WHERE UPPER(id) = $1', [ticketId]);
  res.status(201).json({ data: result.rows[0] });
});

// ── Admin: DELETE /api/admin/tickets/:id ─────────────────
adminTicketsRouter.delete(['/:id', '/admin/:id'], async (req: Request, res: Response) => {
  await ensureTicketsSchema();
  const ticketId = (req.params.id as string).toUpperCase().trim();
  const result = await pool.query('DELETE FROM service_tickets WHERE UPPER(id) = $1 RETURNING id', [ticketId]);
  if (!result.rows[0]) {
    res.status(404).json({ error: 'Ticket not found.' });
    return;
  }
  res.json({ message: 'Ticket deleted' });
});

export default ticketsRouter;
