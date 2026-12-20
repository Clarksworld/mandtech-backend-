import { Router, Request, Response } from 'express';
import { z } from 'zod';
import { pool } from '../db';
import { validate } from '../middleware/validate';
import { AuthRequest } from '../middleware/auth';
import { allocateNextDailyDocNumber, peekNextDailyDocNumber } from '../services/docNumber';
import { generateWaybillPdf } from '../services/pdf';
import { sendWaybillEmail } from '../services/email';

export const waybillsRouter = Router();

let waybillsSchemaReady: Promise<void> | null = null;

export function ensureWaybillsSchema(): Promise<void> {
  if (!waybillsSchemaReady) {
    waybillsSchemaReady = (async () => {
      await pool.query(`
        CREATE TABLE IF NOT EXISTS waybills (
          id                  UUID PRIMARY KEY DEFAULT gen_random_uuid(),
          waybill_number      VARCHAR(50) NOT NULL UNIQUE,
          invoice_id          UUID REFERENCES invoices(id) ON DELETE SET NULL,
          invoice_number      VARCHAR(50),
          source_type         TEXT,
          source_id           TEXT,
          company             VARCHAR(255) NOT NULL,
          contact_name        VARCHAR(255) NOT NULL,
          contact_phone       VARCHAR(100),
          email               VARCHAR(255),
          delivery_address    TEXT,
          your_ref            TEXT,
          sales_person        TEXT,
          intro_text          TEXT,
          subject_line        TEXT,
          items               JSONB NOT NULL DEFAULT '[]',
          total_qty_delivered NUMERIC(12,2) NOT NULL DEFAULT 0,
          delivered_by        TEXT,
          received_by         TEXT,
          received_date       DATE,
          delivery_status     VARCHAR(30) NOT NULL DEFAULT 'prepared'
                              CHECK (delivery_status IN ('prepared', 'dispatched', 'partially_delivered', 'delivered', 'cancelled')),
          terms               TEXT,
          show_signature      BOOLEAN NOT NULL DEFAULT TRUE,
          notes               TEXT,
          created_by          UUID REFERENCES users(id) ON DELETE SET NULL,
          created_by_email    TEXT,
          last_emailed_at     TIMESTAMPTZ,
          created_at          TIMESTAMPTZ NOT NULL DEFAULT NOW(),
          updated_at          TIMESTAMPTZ NOT NULL DEFAULT NOW()
        );
        CREATE INDEX IF NOT EXISTS idx_waybills_invoice ON waybills(invoice_id);
        CREATE INDEX IF NOT EXISTS idx_waybills_status  ON waybills(delivery_status);
      `);
    })().catch((err: Error) => {
      waybillsSchemaReady = null;
      console.error('[waybills] schema error:', err.message);
      throw err;
    });
  }
  return waybillsSchemaReady;
}

ensureWaybillsSchema().catch(() => {});

const waybillItemSchema = z.object({
  sn:           z.number().optional(),
  part_number:  z.string().optional().default(''),
  description:  z.string().min(1),
  qty_needed:   z.number().min(0),
  qty_supplied: z.number().min(0),
  uom:          z.string().optional().default(''),
  remarks:      z.string().optional().default('SUPPLIED'),
});

const waybillSchema = z.object({
  waybill_number:   z.string().optional(),
  auto_assign:      z.boolean().optional().default(true),
  invoice_id:       z.string().uuid().optional().nullable(),
  invoice_number:   z.string().optional().nullable(),
  source_type:      z.string().optional().nullable(),
  source_id:        z.string().optional().nullable(),
  company:          z.string().min(1),
  contact_name:     z.string().min(1),
  contact_phone:    z.string().optional().default(''),
  email:            z.string().optional().default(''),
  delivery_address: z.string().optional().default(''),
  your_ref:         z.string().optional().default(''),
  sales_person:     z.string().optional().default(''),
  intro_text:       z.string().optional().default(''),
  subject_line:     z.string().optional().default(''),
  items:            z.array(waybillItemSchema).min(1),
  delivered_by:     z.string().optional().default(''),
  received_by:      z.string().optional().default(''),
  received_date:    z.string().optional().nullable(),
  delivery_status:  z.enum(['prepared', 'dispatched', 'partially_delivered', 'delivered', 'cancelled']).optional().default('prepared'),
  terms:            z.string().optional().default('T & C: Return of goods is only with 15% deduction, items being unused and undamaged. Only the original invoice/receipt is recognized.'),
  show_signature:   z.boolean().optional().default(true),
  notes:            z.string().optional().default(''),
});

function calcTotalSupplied(items: Array<{ qty_supplied: number }>): number {
  return +items.reduce((sum, it) => sum + Number(it.qty_supplied || 0), 0).toFixed(2);
}

// ── Admin: GET /api/admin/waybills/next-number ────────────
waybillsRouter.get('/next-number', async (_req: Request, res: Response) => {
  await ensureWaybillsSchema();
  const next = await peekNextDailyDocNumber('waybill');
  res.json({ data: { waybill_number: next.invoice_number, prefix: next.prefix } });
});

// ── Admin: GET /api/admin/waybills ────────────────────────
waybillsRouter.get('/', async (req: Request, res: Response) => {
  await ensureWaybillsSchema();
  const { invoice_id, status, search } = req.query;

  const conditions: string[] = [];
  const params: unknown[] = [];

  if (invoice_id) {
    params.push(String(invoice_id));
    conditions.push(`invoice_id = $${params.length}`);
  }
  if (status && status !== 'all') {
    params.push(String(status));
    conditions.push(`delivery_status = $${params.length}`);
  }
  if (search && String(search).trim()) {
    params.push(`%${String(search).trim()}%`);
    const idx = params.length;
    conditions.push(`(
      waybill_number ILIKE $${idx} OR
      invoice_number ILIKE $${idx} OR
      company ILIKE $${idx} OR
      contact_name ILIKE $${idx} OR
      your_ref ILIKE $${idx}
    )`);
  }

  const where = conditions.length ? `WHERE ${conditions.join(' AND ')}` : '';
  const result = await pool.query(
    `SELECT * FROM waybills ${where} ORDER BY created_at DESC LIMIT 200`,
    params
  );
  res.json({ data: result.rows });
});

// ── Admin: GET /api/admin/waybills/:id ────────────────────
waybillsRouter.get('/:id', async (req: Request, res: Response) => {
  await ensureWaybillsSchema();
  const result = await pool.query('SELECT * FROM waybills WHERE id = $1', [req.params.id]);
  if (!result.rows[0]) {
    res.status(404).json({ error: 'Waybill not found' });
    return;
  }
  res.json({ data: result.rows[0] });
});

// ── Admin: POST /api/admin/waybills ───────────────────────
waybillsRouter.post('/', validate(waybillSchema), async (req: AuthRequest, res: Response) => {
  await ensureWaybillsSchema();
  const d = req.body as z.infer<typeof waybillSchema>;
  const totalDelivered = calcTotalSupplied(d.items);

  let wbNumber = d.waybill_number?.trim() || '';
  if (!wbNumber || d.auto_assign) {
    wbNumber = await allocateNextDailyDocNumber('waybill');
  } else {
    const existing = await pool.query('SELECT id FROM waybills WHERE waybill_number = $1', [wbNumber]);
    if (existing.rows[0]) {
      wbNumber = await allocateNextDailyDocNumber('waybill');
    }
  }

  let inserted: any = null;
  for (let attempt = 0; attempt < 3; attempt++) {
    try {
      const result = await pool.query(
        `INSERT INTO waybills (
           waybill_number, invoice_id, invoice_number, source_type, source_id,
           company, contact_name, contact_phone, email, delivery_address,
           your_ref, sales_person, intro_text, subject_line, items,
           total_qty_delivered, delivered_by, received_by, received_date,
           delivery_status, terms, show_signature, notes, created_by, created_by_email
         )
         VALUES ($1,$2,$3,$4,$5,$6,$7,$8,$9,$10,$11,$12,$13,$14,$15,$16,$17,$18,$19::date,$20,$21,$22,$23,$24,$25)
         RETURNING *`,
        [
          wbNumber,
          d.invoice_id || null,
          d.invoice_number || null,
          d.source_type || null,
          d.source_id || null,
          d.company,
          d.contact_name,
          d.contact_phone || '',
          d.email || '',
          d.delivery_address || '',
          d.your_ref || d.invoice_number || '',
          d.sales_person || '',
          d.intro_text || '',
          d.subject_line || '',
          JSON.stringify(d.items),
          totalDelivered,
          d.delivered_by || '',
          d.received_by || '',
          d.received_date || null,
          d.delivery_status,
          d.terms,
          d.show_signature !== false,
          d.notes || '',
          req.user?.id ?? null,
          req.user?.email ?? null,
        ]
      );
      inserted = result.rows[0];
      break;
    } catch (err: any) {
      if (err?.code === '23505' && attempt < 2) {
        wbNumber = await allocateNextDailyDocNumber('waybill');
        continue;
      }
      throw err;
    }
  }

  res.status(201).json({ data: inserted, message: `Waybill ${wbNumber} created.` });
});

// ── Admin: PUT /api/admin/waybills/:id ────────────────────
waybillsRouter.put('/:id', validate(waybillSchema), async (req: Request, res: Response) => {
  await ensureWaybillsSchema();
  const d = req.body as z.infer<typeof waybillSchema>;
  const totalDelivered = calcTotalSupplied(d.items);

  const result = await pool.query(
    `UPDATE waybills SET
       company = $1,
       contact_name = $2,
       contact_phone = $3,
       email = $4,
       delivery_address = $5,
       your_ref = $6,
       sales_person = $7,
       intro_text = $8,
       subject_line = $9,
       items = $10,
       total_qty_delivered = $11,
       delivered_by = $12,
       received_by = $13,
       received_date = $14::date,
       delivery_status = $15,
       terms = $16,
       show_signature = $17,
       notes = $18,
       updated_at = NOW()
     WHERE id = $19
     RETURNING *`,
    [
      d.company,
      d.contact_name,
      d.contact_phone || '',
      d.email || '',
      d.delivery_address || '',
      d.your_ref || '',
      d.sales_person || '',
      d.intro_text || '',
      d.subject_line || '',
      JSON.stringify(d.items),
      totalDelivered,
      d.delivered_by || '',
      d.received_by || '',
      d.received_date || null,
      d.delivery_status,
      d.terms,
      d.show_signature !== false,
      d.notes || '',
      req.params.id,
    ]
  );

  if (!result.rows[0]) {
    res.status(404).json({ error: 'Waybill not found' });
    return;
  }
  res.json({ data: result.rows[0], message: `Waybill ${result.rows[0].waybill_number} updated.` });
});

// ── Admin: GET /api/admin/waybills/:id/pdf ────────────────
waybillsRouter.get('/:id/pdf', async (req: Request, res: Response) => {
  await ensureWaybillsSchema();
  const result = await pool.query(
    'SELECT * FROM waybills WHERE id::text = $1 OR waybill_number = $1',
    [req.params.id]
  );
  if (!result.rows[0]) {
    res.status(404).json({ error: 'Waybill not found' });
    return;
  }
  const wb = result.rows[0];
  const pdfBuffer = await generateWaybillPdf(wb);

  res.setHeader('Content-Type', 'application/pdf');
  res.setHeader('Content-Disposition', `inline; filename="Mandtech-Waybill-${wb.waybill_number}.pdf"`);
  res.setHeader('Content-Length', pdfBuffer.length);
  res.send(pdfBuffer);
});

// ── Admin: POST /api/admin/waybills/:id/send-email ────────
waybillsRouter.post('/:id/send-email', async (req: Request, res: Response) => {
  await ensureWaybillsSchema();
  const result = await pool.query('SELECT * FROM waybills WHERE id = $1', [req.params.id]);
  if (!result.rows[0]) {
    res.status(404).json({ error: 'Waybill not found' });
    return;
  }
  const wb = result.rows[0];
  if (!wb.email) {
    res.status(400).json({ error: 'No customer email address on this waybill.' });
    return;
  }

  await sendWaybillEmail(wb);

  const updated = await pool.query(
    `UPDATE waybills
     SET last_emailed_at = NOW(),
         delivery_status = CASE WHEN delivery_status = 'prepared' THEN 'dispatched' ELSE delivery_status END,
         updated_at = NOW()
     WHERE id = $1
     RETURNING *`,
    [wb.id]
  );

  res.json({
    success: true,
    message: `Waybill ${wb.waybill_number} emailed with PDF attached to ${wb.email}.`,
    data: updated.rows[0],
  });
});

// ── Admin: DELETE /api/admin/waybills/:id ─────────────────
waybillsRouter.delete('/:id', async (req: Request, res: Response) => {
  await ensureWaybillsSchema();
  await pool.query(
    "UPDATE waybills SET delivery_status = 'cancelled', updated_at = NOW() WHERE id = $1",
    [req.params.id]
  );
  res.json({ message: 'Waybill cancelled' });
});

export default waybillsRouter;
