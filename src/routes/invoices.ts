import { Router, Request, Response } from 'express';
import { z } from 'zod';
import { pool } from '../db';
import { validate } from '../middleware/validate';
import { AuthRequest } from '../middleware/auth';
import { generateInvoicePdf } from '../services/pdf';
import { sendQuotationInvoiceEmail, sendPaymentReminderEmail } from '../services/email';

const router = Router();

let invoicesSchemaReady: Promise<void> | null = null;

export function ensureInvoicesSchema(): Promise<void> {
  if (!invoicesSchemaReady) {
    invoicesSchemaReady = (async () => {
      await pool.query(`
        ALTER TABLE invoices
          ADD COLUMN IF NOT EXISTS show_signature BOOLEAN NOT NULL DEFAULT TRUE,
          ADD COLUMN IF NOT EXISTS source_type TEXT,
          ADD COLUMN IF NOT EXISTS source_id TEXT,
          ADD COLUMN IF NOT EXISTS created_by_email TEXT,
          ADD COLUMN IF NOT EXISTS amount_paid NUMERIC(12,2) NOT NULL DEFAULT 0,
          ADD COLUMN IF NOT EXISTS balance_due NUMERIC(12,2) NOT NULL DEFAULT 0,
          ADD COLUMN IF NOT EXISTS due_date DATE,
          ADD COLUMN IF NOT EXISTS payment_terms TEXT,
          ADD COLUMN IF NOT EXISTS last_payment_at TIMESTAMPTZ,
          ADD COLUMN IF NOT EXISTS paid_at TIMESTAMPTZ,
          ADD COLUMN IF NOT EXISTS last_reminder_at TIMESTAMPTZ;
      `);
      await pool.query(`
        ALTER TABLE invoices DROP CONSTRAINT IF EXISTS invoices_status_check;
        ALTER TABLE invoices ADD CONSTRAINT invoices_status_check
          CHECK (status IN ('draft', 'sent', 'partial', 'paid', 'overdue', 'cancelled'));
      `);
      await pool.query(`
        UPDATE invoices
        SET amount_paid = CASE
              WHEN status = 'paid' AND COALESCE(amount_paid, 0) = 0 THEN total
              ELSE COALESCE(amount_paid, 0)
            END,
            balance_due = CASE
              WHEN status IN ('paid', 'cancelled') THEN 0
              ELSE GREATEST(total - COALESCE(amount_paid, 0), 0)
            END,
            paid_at = CASE
              WHEN status = 'paid' AND paid_at IS NULL THEN COALESCE(updated_at, created_at)
              ELSE paid_at
            END
        WHERE (status = 'paid' AND (balance_due > 0 OR amount_paid = 0))
           OR (status = 'cancelled' AND balance_due > 0)
           OR (status NOT IN ('paid', 'cancelled') AND amount_paid = 0 AND balance_due = 0 AND total > 0);
      `);
      await pool.query(`
        CREATE TABLE IF NOT EXISTS invoice_payments (
          id                UUID PRIMARY KEY DEFAULT gen_random_uuid(),
          invoice_id        UUID NOT NULL REFERENCES invoices(id) ON DELETE CASCADE,
          amount            NUMERIC(12,2) NOT NULL CHECK (amount > 0),
          payment_date      DATE NOT NULL DEFAULT CURRENT_DATE,
          payment_method    VARCHAR(60) NOT NULL DEFAULT 'Bank Transfer',
          reference_no      TEXT,
          notes             TEXT,
          recorded_by       UUID REFERENCES users(id) ON DELETE SET NULL,
          recorded_by_email TEXT,
          created_at        TIMESTAMPTZ NOT NULL DEFAULT NOW()
        );
        CREATE INDEX IF NOT EXISTS idx_invoice_payments_invoice
          ON invoice_payments(invoice_id, payment_date DESC);
      `);
      await pool.query(`
        CREATE INDEX IF NOT EXISTS idx_invoices_source
          ON invoices(source_type, source_id)
          WHERE source_type IS NOT NULL AND source_id IS NOT NULL;
      `);
      await pool.query(`
        CREATE TABLE IF NOT EXISTS document_counters (
          prefix   TEXT PRIMARY KEY,
          last_seq INTEGER NOT NULL DEFAULT 0
        );
      `);
    })().catch((err: Error) => {
      invoicesSchemaReady = null;
      console.error('[invoices] schema migration error:', err.message);
      throw err;
    });
  }
  return invoicesSchemaReady;
}

ensureInvoicesSchema().catch(() => {});

function getDocPrefix(docType: string = 'quotation', templateMode?: string): string {
  const year = new Date().getFullYear();
  if (templateMode === 'leasing') return `ELC-${year}`;
  if (docType === 'quotation') return `QT-${year}`;
  return `MI-${year}`;
}

async function getMaxExistingSeq(prefix: string): Promise<number> {
  const res = await pool.query(
    `SELECT invoice_number FROM invoices WHERE invoice_number LIKE $1`,
    [`${prefix}-%`]
  );
  let maxSeq = 0;
  for (const row of res.rows) {
    const numStr: string = row.invoice_number || '';
    const suffix = numStr.slice(prefix.length + 1);
    if (/^\d+$/.test(suffix)) {
      const val = parseInt(suffix, 10);
      if (val > maxSeq) maxSeq = val;
    }
  }
  return maxSeq;
}

/** Preview next sequential document number without incrementing counter */
async function peekNextDocNumber(docType: string = 'quotation', templateMode?: string): Promise<{ invoice_number: string; prefix: string }> {
  await ensureInvoicesSchema();
  const prefix = getDocPrefix(docType, templateMode);
  const [counterRes, maxExisting] = await Promise.all([
    pool.query('SELECT last_seq FROM document_counters WHERE prefix = $1', [prefix]),
    getMaxExistingSeq(prefix),
  ]);
  const counterSeq = counterRes.rows[0]?.last_seq ? Number(counterRes.rows[0].last_seq) : 0;
  const nextSeq = Math.max(counterSeq, maxExisting) + 1;
  return {
    prefix,
    invoice_number: `${prefix}-${String(nextSeq).padStart(4, '0')}`,
  };
}

/** Atomically allocate next unique sequential document number */
async function allocateNextDocNumber(docType: string = 'quotation', templateMode?: string): Promise<string> {
  await ensureInvoicesSchema();
  const prefix = getDocPrefix(docType, templateMode);
  const maxExisting = await getMaxExistingSeq(prefix);

  for (let attempt = 0; attempt < 10; attempt++) {
    const seed = maxExisting + 1 + attempt;
    const seqRes = await pool.query(
      `INSERT INTO document_counters (prefix, last_seq)
       VALUES ($1, $2)
       ON CONFLICT (prefix) DO UPDATE
         SET last_seq = GREATEST(document_counters.last_seq, $3) + 1
       RETURNING last_seq`,
      [prefix, seed, maxExisting]
    );
    const seq = Number(seqRes.rows[0].last_seq);
    const candidate = `${prefix}-${String(seq).padStart(4, '0')}`;
    const collision = await pool.query(
      'SELECT id FROM invoices WHERE invoice_number = $1',
      [candidate]
    );
    if (!collision.rows[0]) {
      return candidate;
    }
  }
  return `${prefix}-${Date.now().toString().slice(-6)}`;
}

const lineItemSchema = z.object({
  sn:           z.number().optional(),
  part_number:  z.string().optional().default(''),
  product_name: z.string().optional().default(''),
  description:  z.string().optional().default(''),
  qty:          z.number().min(1),
  unit_price:   z.number().min(0),
  total:        z.number().optional(),
});

const invoiceSchema = z.object({
  invoice_id:         z.string().uuid().optional().nullable(),
  doc_type:           z.enum(['quotation', 'invoice']).optional().default('quotation'),
  template_mode:      z.enum(['parts', 'leasing']).optional(),
  invoice_number:     z.string().optional(),
  auto_assign_number: z.boolean().optional(),
  allow_auto_bump:    z.boolean().optional().default(true),
  source_type:        z.string().optional().nullable(),
  source_id:          z.string().optional().nullable(),
  company:            z.string().min(1),
  contact_name:       z.string().min(1),
  contact_phone:      z.string().optional().default(''),
  email:              z.string().email(),
  billing_address:    z.string().optional().default(''),
  sales_person:       z.string().optional().default(''),
  client_ref:         z.string().optional().default(''),
  line_items:         z.array(lineItemSchema).min(1),
  discount_pct:       z.number().min(0).max(100).default(0),
  vat_rate_pct:       z.number().min(0).max(100).default(7.5),
  delivery_terms:     z.string().optional().default('EXW - Ex Works'),
  bank_details:       z.string().optional().default(''),
  amount_in_words:    z.string().optional().default(''),
  terms:              z.string().optional().default(''),
  currency:           z.string().optional().default('NGN'),
  notes:              z.string().optional().default(''),
  status:             z.enum(['draft', 'sent', 'partial', 'paid', 'overdue', 'cancelled']).default('draft'),
  due_date:           z.string().optional().nullable(),
  payment_terms:      z.string().optional().nullable(),
  show_signature:     z.boolean().optional().default(true),
});

async function syncSourceInvoiceLink(
  sourceType: string | null | undefined,
  sourceId: string | null | undefined,
  invoiceId: string,
  invoiceNumber: string,
  userId: string | null,
  userEmail: string | null
): Promise<void> {
  if (!sourceType || !sourceId) return;
  const tableMap: Record<string, string> = {
    spare_parts: 'spare_parts_requests',
    compressor: 'compressor_requests',
    leasing: 'leasing_requests',
    lubricants: 'lubricant_requests',
    order: 'orders',
    enquiry: 'inquiries',
  };
  const tableName = tableMap[sourceType];
  if (!tableName) return;

  try {
    await pool.query(
      `UPDATE ${tableName}
       SET quoted_invoice_id = $1,
           quoted_invoice_number = $2,
           assigned_to = COALESCE(assigned_to, $3),
           assigned_name = COALESCE(assigned_name, $4),
           updated_at = NOW()
       WHERE id::text = $5`,
      [invoiceId, invoiceNumber, userId, userEmail, sourceId]
    );
  } catch (err: any) {
    // Non-fatal if source columns are still migrating or invalid source_id
    console.warn(`[invoices] syncSourceInvoiceLink skipped (${sourceType}:${sourceId}):`, err.message);
  }
}

function calcTotals(
  lineItems: Array<{ qty: number; unit_price: number }>,
  discountPct: number,
  vatRatePct: number
) {
  const subtotal = lineItems.reduce((sum, item) => sum + item.qty * item.unit_price, 0);
  const discountAmount = +(subtotal * (discountPct / 100)).toFixed(2);
  const taxable = subtotal - discountAmount;
  const vatAmount = +(taxable * (vatRatePct / 100)).toFixed(2);
  const total = +(taxable + vatAmount).toFixed(2);
  return { subtotal: +subtotal.toFixed(2), discountAmount, vatAmount, total };
}

// ── Admin: GET /api/admin/invoices/next-number ────────────
router.get(['/next-number', '/admin/next-number'], async (req: Request, res: Response) => {
  const docType = (req.query.doc_type as string) || 'quotation';
  const templateMode = req.query.template_mode as string | undefined;
  const next = await peekNextDocNumber(docType, templateMode);
  res.json({ data: next });
});

// ── Admin: GET /api/admin/invoices/by-source ──────────────
router.get(['/by-source', '/admin/by-source'], async (req: Request, res: Response) => {
  await ensureInvoicesSchema();
  const sourceType = ((req.query.source_type as string) || '').trim();
  const sourceId = ((req.query.source_id as string) || '').trim();
  if (!sourceId) {
    res.status(400).json({ error: 'source_id is required' });
    return;
  }

  const result = await pool.query(
    `SELECT * FROM invoices
     WHERE status != 'cancelled'
       AND (
         (source_id = $1 AND ($2 = '' OR source_type = $2 OR source_type IS NULL))
         OR notes ILIKE $3
         OR notes ILIKE $4
       )
     ORDER BY updated_at DESC, created_at DESC`,
    [sourceId, sourceType, `%ID: ${sourceId}]%`, `%[ID: ${sourceId}]%`]
  );
  res.json({ data: result.rows });
});

// ── Admin: GET /api/admin/invoices ────────────────────────
router.get(['/', '/admin'], async (req: Request, res: Response) => {
  await ensureInvoicesSchema();
  const { status, page = '1', limit = '20' } = req.query;
  const offset = (Number(page) - 1) * Number(limit);

  let where = '';
  const params: unknown[] = [];
  if (status) {
    where = 'WHERE status = $1';
    params.push(status);
  }

  const countResult = await pool.query(`SELECT COUNT(*) FROM invoices ${where}`, params);
  const total = Number(countResult.rows[0].count);

  const dataResult = await pool.query(
    `SELECT * FROM invoices ${where} ORDER BY created_at DESC LIMIT $${params.length + 1} OFFSET $${params.length + 2}`,
    [...params, Number(limit), offset]
  );

  res.json({
    data:  dataResult.rows,
    total,
    page:  Number(page),
    limit: Number(limit),
    pages: Math.ceil(total / Number(limit)),
  });
});

// ── Admin: GET /api/admin/invoices/:id ────────────────────
router.get(['/:id', '/admin/:id'], async (req: Request, res: Response) => {
  const result = await pool.query('SELECT * FROM invoices WHERE id = $1', [req.params.id]);
  if (!result.rows[0]) {
    res.status(404).json({ error: 'Invoice not found' });
    return;
  }
  res.json({ data: result.rows[0] });
});

// ── Admin: POST /api/admin/invoices ───────────────────────
router.post(['/', '/admin'], validate(invoiceSchema), async (req: AuthRequest, res: Response) => {
  await ensureInvoicesSchema();
  const d = req.body as z.infer<typeof invoiceSchema>;
  const { subtotal, discountAmount, vatAmount, total } = calcTotals(
    d.line_items, d.discount_pct, d.vat_rate_pct
  );

  const createdBy = req.user?.id ?? null;
  const createdByEmail = req.user?.email ?? null;

  // Explicit update of an existing saved draft/document by ID
  if (d.invoice_id) {
    const requestedNo = d.invoice_number?.trim();
    if (requestedNo) {
      const collision = await pool.query(
        'SELECT id, invoice_number, created_by_email, status FROM invoices WHERE invoice_number = $1 AND id != $2',
        [requestedNo, d.invoice_id]
      );
      if (collision.rows[0]) {
        res.status(409).json({
          error: `Document number ${requestedNo} is already used by another quotation/invoice.`,
          conflict: collision.rows[0],
        });
        return;
      }
    }

    const updated = await pool.query(
      `UPDATE invoices SET
         invoice_number = COALESCE(NULLIF($1, ''), invoice_number),
         company = $2, contact_name = $3, contact_phone = $4, email = $5, billing_address = $6,
         sales_person = $7, client_ref = $8, doc_type = $9, bank_details = $10, amount_in_words = $11,
         terms = $12, line_items = $13, discount_pct = $14, vat_rate_pct = $15, delivery_terms = $16,
         currency = $17, notes = $18, status = $19, show_signature = $20,
         source_type = COALESCE($21, source_type), source_id = COALESCE($22, source_id),
         due_date = COALESCE($23::date, due_date),
         payment_terms = COALESCE($24, payment_terms),
         subtotal = $25, discount_amount = $26, vat_amount = $27, total = $28,
         amount_paid = CASE WHEN $19 = 'paid' THEN $28 ELSE amount_paid END,
         balance_due = CASE
           WHEN $19 IN ('paid', 'cancelled') THEN 0
           ELSE GREATEST($28 - amount_paid, 0)
         END,
         paid_at = CASE WHEN $19 = 'paid' THEN COALESCE(paid_at, NOW()) ELSE paid_at END,
         updated_at = NOW()
       WHERE id = $29
       RETURNING *`,
      [
        requestedNo || '', d.company, d.contact_name, d.contact_phone || '', d.email, d.billing_address || '',
        d.sales_person || '', d.client_ref || '', d.doc_type || 'quotation', d.bank_details || '',
        d.amount_in_words || '', d.terms || '', JSON.stringify(d.line_items), d.discount_pct,
        d.vat_rate_pct, d.delivery_terms, d.currency, d.notes, d.status, d.show_signature !== false,
        d.source_type ?? null, d.source_id ?? null,
        d.due_date || null, d.payment_terms || null,
        subtotal, discountAmount, vatAmount, total, d.invoice_id,
      ]
    );
    if (!updated.rows[0]) {
      res.status(404).json({ error: 'Invoice not found' });
      return;
    }
    const row = updated.rows[0];
    await syncSourceInvoiceLink(d.source_type ?? row.source_type, d.source_id ?? row.source_id, row.id, row.invoice_number, createdBy, createdByEmail);
    res.json({ data: row });
    return;
  }

  // Creating a brand-new quotation/invoice — never silently overwrite on invoice_number collision
  let docNumber = d.invoice_number?.trim() || '';
  if (!docNumber || d.auto_assign_number === true) {
    docNumber = await allocateNextDocNumber(d.doc_type, d.template_mode);
  } else {
    const existing = await pool.query(
      'SELECT id, invoice_number, created_by, created_by_email, status, company FROM invoices WHERE invoice_number = $1',
      [docNumber]
    );
    if (existing.rows[0]) {
      if (d.allow_auto_bump === false) {
        res.status(409).json({
          error: `Document number ${docNumber} already exists.`,
          conflict: existing.rows[0],
        });
        return;
      }
      docNumber = await allocateNextDocNumber(d.doc_type, d.template_mode);
    }
  }

  let insertedRow: any = null;
  for (let attempt = 0; attempt < 3; attempt++) {
    try {
      const initialPaid = d.status === 'paid' ? total : 0;
      const initialBalance = d.status === 'paid' || d.status === 'cancelled' ? 0 : total;
      const result = await pool.query(
        `INSERT INTO invoices
           (invoice_number, company, contact_name, contact_phone, email, billing_address,
            sales_person, client_ref, doc_type, bank_details, amount_in_words, terms,
            line_items, discount_pct, vat_rate_pct, delivery_terms, currency, notes, status,
            show_signature, source_type, source_id, created_by_email,
            due_date, payment_terms, amount_paid, balance_due, paid_at,
            subtotal, discount_amount, vat_amount, total, created_by)
         VALUES ($1,$2,$3,$4,$5,$6,$7,$8,$9,$10,$11,$12,$13,$14,$15,$16,$17,$18,$19,$20,$21,$22,$23,$24::date,$25,$26,$27,$28,$29,$30,$31,$32,$33)
         RETURNING *`,
        [
          docNumber, d.company, d.contact_name, d.contact_phone || '', d.email, d.billing_address || '',
          d.sales_person || '', d.client_ref || '', d.doc_type || 'quotation', d.bank_details || '',
          d.amount_in_words || '', d.terms || '',
          JSON.stringify(d.line_items), d.discount_pct, d.vat_rate_pct, d.delivery_terms,
          d.currency, d.notes, d.status, d.show_signature !== false,
          d.source_type ?? null, d.source_id ?? null, createdByEmail,
          d.due_date || null, d.payment_terms || null, initialPaid, initialBalance, d.status === 'paid' ? new Date() : null,
          subtotal, discountAmount, vatAmount, total, createdBy,
        ]
      );
      insertedRow = result.rows[0];
      break;
    } catch (err: any) {
      if (err?.code === '23505' && d.allow_auto_bump !== false && attempt < 2) {
        docNumber = await allocateNextDocNumber(d.doc_type, d.template_mode);
        continue;
      }
      if (err?.code === '23505') {
        res.status(409).json({ error: `Document number ${docNumber} already exists.` });
        return;
      }
      throw err;
    }
  }

  await syncSourceInvoiceLink(
    d.source_type ?? insertedRow.source_type,
    d.source_id ?? insertedRow.source_id,
    insertedRow.id,
    insertedRow.invoice_number,
    createdBy,
    createdByEmail
  );

  res.status(201).json({ data: insertedRow });
});

// ── Admin: PUT /api/admin/invoices/:id ────────────────────
router.put(['/:id', '/admin/:id'], validate(invoiceSchema), async (req: AuthRequest, res: Response) => {
  await ensureInvoicesSchema();
  const d = req.body as z.infer<typeof invoiceSchema>;
  const { subtotal, discountAmount, vatAmount, total } = calcTotals(
    d.line_items, d.discount_pct, d.vat_rate_pct
  );

  const requestedNo = d.invoice_number?.trim();
  if (requestedNo) {
    const collision = await pool.query(
      'SELECT id FROM invoices WHERE invoice_number = $1 AND id != $2',
      [requestedNo, req.params.id]
    );
    if (collision.rows[0]) {
      res.status(409).json({ error: `Document number ${requestedNo} already exists.` });
      return;
    }
  }

  const result = await pool.query(
    `UPDATE invoices SET
       invoice_number=COALESCE(NULLIF($1, ''), invoice_number),
       company=$2, contact_name=$3, contact_phone=$4, email=$5, billing_address=$6,
       sales_person=$7, client_ref=$8, doc_type=$9, bank_details=$10, amount_in_words=$11,
       terms=$12, line_items=$13, discount_pct=$14, vat_rate_pct=$15, delivery_terms=$16,
       currency=$17, notes=$18, status=$19, show_signature=$20,
       source_type=COALESCE($21, source_type), source_id=COALESCE($22, source_id),
       due_date=COALESCE($23::date, due_date),
       payment_terms=COALESCE($24, payment_terms),
       subtotal=$25, discount_amount=$26, vat_amount=$27, total=$28,
       amount_paid=CASE WHEN $19='paid' THEN $28 ELSE amount_paid END,
       balance_due=CASE WHEN $19 IN ('paid','cancelled') THEN 0 ELSE GREATEST($28 - amount_paid, 0) END,
       paid_at=CASE WHEN $19='paid' THEN COALESCE(paid_at, NOW()) ELSE paid_at END,
       updated_at=NOW()
     WHERE id=$29 RETURNING *`,
    [
      requestedNo || '', d.company, d.contact_name, d.contact_phone || '', d.email, d.billing_address || '',
      d.sales_person || '', d.client_ref || '', d.doc_type || 'quotation', d.bank_details || '',
      d.amount_in_words || '', d.terms || '',
      JSON.stringify(d.line_items), d.discount_pct, d.vat_rate_pct, d.delivery_terms,
      d.currency, d.notes, d.status, d.show_signature !== false,
      d.source_type ?? null, d.source_id ?? null,
      d.due_date || null, d.payment_terms || null,
      subtotal, discountAmount, vatAmount, total,
      req.params.id,
    ]
  );

  if (!result.rows[0]) {
    res.status(404).json({ error: 'Invoice not found' });
    return;
  }
  const row = result.rows[0];
  await syncSourceInvoiceLink(d.source_type ?? row.source_type, d.source_id ?? row.source_id, row.id, row.invoice_number, req.user?.id ?? null, req.user?.email ?? null);
  res.json({ data: row });
});

// ── Admin: PUT /api/admin/invoices/:id/status ─────────────
router.put(['/:id/status', '/admin/:id/status'], async (req: AuthRequest, res: Response) => {
  await ensureInvoicesSchema();
  const { status } = req.body as { status: string };
  const allowed = ['draft', 'sent', 'partial', 'paid', 'overdue', 'cancelled'];
  if (!allowed.includes(status)) {
    res.status(400).json({ error: 'Invalid status' });
    return;
  }

  const client = await pool.connect();
  try {
    await client.query('BEGIN');
    const existingRes = await client.query('SELECT * FROM invoices WHERE id=$1 FOR UPDATE', [req.params.id]);
    const inv = existingRes.rows[0];
    if (!inv) {
      await client.query('ROLLBACK');
      res.status(404).json({ error: 'Invoice not found' });
      return;
    }

    const totalNum = Number(inv.total || 0);
    const currentPaid = Number(inv.amount_paid || 0);

    if (status === 'paid' && currentPaid < totalNum) {
      const remainder = +(totalNum - currentPaid).toFixed(2);
      if (remainder > 0) {
        await client.query(
          `INSERT INTO invoice_payments
             (invoice_id, amount, payment_date, payment_method, reference_no, notes, recorded_by, recorded_by_email)
           VALUES ($1, $2, CURRENT_DATE, 'Marked Paid', 'STATUS-SETTLE', 'Auto-recorded when status marked Paid', $3, $4)`,
          [inv.id, remainder, req.user?.id ?? null, req.user?.email ?? null]
        );
      }
    }

    const result = await client.query(
      `UPDATE invoices
       SET status = $1,
           amount_paid = CASE WHEN $1 = 'paid' THEN total ELSE amount_paid END,
           balance_due = CASE
             WHEN $1 IN ('paid', 'cancelled') THEN 0
             ELSE GREATEST(total - amount_paid, 0)
           END,
           paid_at = CASE WHEN $1 = 'paid' THEN COALESCE(paid_at, NOW()) ELSE NULL END,
           last_payment_at = CASE WHEN $1 = 'paid' THEN COALESCE(last_payment_at, NOW()) ELSE last_payment_at END,
           updated_at = NOW()
       WHERE id = $2
       RETURNING *`,
      [status, req.params.id]
    );
    await client.query('COMMIT');
    res.json({ data: result.rows[0] });
  } catch (err) {
    await client.query('ROLLBACK');
    throw err;
  } finally {
    client.release();
  }
});

// ── Admin: GET /api/admin/invoices/:id/payments ───────────
router.get(['/:id/payments', '/admin/:id/payments'], async (req: Request, res: Response) => {
  await ensureInvoicesSchema();
  const [invRes, payRes] = await Promise.all([
    pool.query('SELECT * FROM invoices WHERE id = $1', [req.params.id]),
    pool.query('SELECT * FROM invoice_payments WHERE invoice_id = $1 ORDER BY payment_date DESC, created_at DESC', [req.params.id]),
  ]);
  if (!invRes.rows[0]) {
    res.status(404).json({ error: 'Invoice not found' });
    return;
  }
  res.json({ data: payRes.rows, invoice: invRes.rows[0] });
});

// ── Admin: POST /api/admin/invoices/:id/payments ──────────
const paymentLogSchema = z.object({
  amount:         z.number().positive(),
  payment_date:   z.string().optional(),
  payment_method: z.string().optional().default('Bank Transfer'),
  reference_no:   z.string().optional().default(''),
  notes:          z.string().optional().default(''),
});

router.post(['/:id/payments', '/admin/:id/payments'], validate(paymentLogSchema), async (req: AuthRequest, res: Response) => {
  await ensureInvoicesSchema();
  const d = req.body as z.infer<typeof paymentLogSchema>;

  const client = await pool.connect();
  try {
    await client.query('BEGIN');
    const invRes = await client.query('SELECT * FROM invoices WHERE id = $1 FOR UPDATE', [req.params.id]);
    const inv = invRes.rows[0];
    if (!inv) {
      await client.query('ROLLBACK');
      res.status(404).json({ error: 'Invoice not found' });
      return;
    }

    await client.query(
      `INSERT INTO invoice_payments
         (invoice_id, amount, payment_date, payment_method, reference_no, notes, recorded_by, recorded_by_email)
       VALUES ($1, $2, COALESCE($3::date, CURRENT_DATE), $4, $5, $6, $7, $8)`,
      [
        inv.id,
        d.amount,
        d.payment_date?.trim() || null,
        d.payment_method || 'Bank Transfer',
        d.reference_no || null,
        d.notes || null,
        req.user?.id ?? null,
        req.user?.email ?? null,
      ]
    );

    const sumRes = await client.query(
      'SELECT COALESCE(SUM(amount), 0) AS total_paid FROM invoice_payments WHERE invoice_id = $1',
      [inv.id]
    );
    const totalPaid = +Number(sumRes.rows[0].total_paid || 0).toFixed(2);
    const invTotal = Number(inv.total || 0);
    const rawBalance = +(invTotal - totalPaid).toFixed(2);
    const isSettled = rawBalance <= 0.01;
    const balanceDue = isSettled ? 0 : rawBalance;
    const nextStatus = isSettled ? 'paid' : totalPaid > 0 ? 'partial' : inv.status === 'draft' ? 'sent' : inv.status;

    const updatedInv = await client.query(
      `UPDATE invoices
       SET amount_paid = $1,
           balance_due = $2,
           status = $3,
           last_payment_at = NOW(),
           paid_at = CASE WHEN $3 = 'paid' THEN COALESCE(paid_at, NOW()) ELSE NULL END,
           updated_at = NOW()
       WHERE id = $4
       RETURNING *`,
      [totalPaid, balanceDue, nextStatus, inv.id]
    );

    const paymentsRes = await client.query(
      'SELECT * FROM invoice_payments WHERE invoice_id = $1 ORDER BY payment_date DESC, created_at DESC',
      [inv.id]
    );

    await client.query('COMMIT');
    res.status(201).json({
      data: updatedInv.rows[0],
      payments: paymentsRes.rows,
      message: isSettled
        ? `Payment logged — ${inv.invoice_number} is now fully paid.`
        : `Payment logged — outstanding balance is ${balanceDue.toFixed(2)}.`,
    });
  } catch (err) {
    await client.query('ROLLBACK');
    throw err;
  } finally {
    client.release();
  }
});

// ── Admin: DELETE /api/admin/invoices/:id/payments/:paymentId ──
router.delete(['/:id/payments/:paymentId', '/admin/:id/payments/:paymentId'], async (req: Request, res: Response) => {
  await ensureInvoicesSchema();
  const client = await pool.connect();
  try {
    await client.query('BEGIN');
    const delRes = await client.query(
      'DELETE FROM invoice_payments WHERE id = $1 AND invoice_id = $2 RETURNING id',
      [req.params.paymentId, req.params.id]
    );
    if (!delRes.rows[0]) {
      await client.query('ROLLBACK');
      res.status(404).json({ error: 'Payment entry not found' });
      return;
    }

    const invRes = await client.query('SELECT * FROM invoices WHERE id = $1 FOR UPDATE', [req.params.id]);
    const inv = invRes.rows[0];
    const sumRes = await client.query(
      'SELECT COALESCE(SUM(amount), 0) AS total_paid FROM invoice_payments WHERE invoice_id = $1',
      [req.params.id]
    );
    const totalPaid = +Number(sumRes.rows[0].total_paid || 0).toFixed(2);
    const invTotal = Number(inv.total || 0);
    const balanceDue = +Math.max(invTotal - totalPaid, 0).toFixed(2);
    const nextStatus = balanceDue <= 0.01 ? 'paid' : totalPaid > 0 ? 'partial' : 'sent';

    const updatedInv = await client.query(
      `UPDATE invoices
       SET amount_paid = $1,
           balance_due = $2,
           status = $3,
           paid_at = CASE WHEN $3 = 'paid' THEN COALESCE(paid_at, NOW()) ELSE NULL END,
           updated_at = NOW()
       WHERE id = $4
       RETURNING *`,
      [totalPaid, balanceDue, nextStatus, req.params.id]
    );

    const paymentsRes = await client.query(
      'SELECT * FROM invoice_payments WHERE invoice_id = $1 ORDER BY payment_date DESC, created_at DESC',
      [req.params.id]
    );

    await client.query('COMMIT');
    res.json({ data: updatedInv.rows[0], payments: paymentsRes.rows });
  } catch (err) {
    await client.query('ROLLBACK');
    throw err;
  } finally {
    client.release();
  }
});

// ── Admin: PATCH /api/admin/invoices/:id/payment-terms ────
router.patch(['/:id/payment-terms', '/admin/:id/payment-terms'], async (req: Request, res: Response) => {
  await ensureInvoicesSchema();
  const { due_date, payment_terms } = req.body as { due_date?: string | null; payment_terms?: string | null };
  const result = await pool.query(
    `UPDATE invoices
     SET due_date = $1::date,
         payment_terms = COALESCE($2, payment_terms),
         updated_at = NOW()
     WHERE id = $3
     RETURNING *`,
    [due_date ? due_date : null, payment_terms ?? null, req.params.id]
  );
  if (!result.rows[0]) {
    res.status(404).json({ error: 'Invoice not found' });
    return;
  }
  res.json({ data: result.rows[0] });
});

// ── Admin: POST /api/admin/invoices/:id/convert-to-invoice ──
router.post(['/:id/convert-to-invoice', '/admin/:id/convert-to-invoice'], async (req: AuthRequest, res: Response) => {
  await ensureInvoicesSchema();
  const { due_date, payment_terms } = req.body as { due_date?: string | null; payment_terms?: string | null };

  const srcRes = await pool.query('SELECT * FROM invoices WHERE id = $1', [req.params.id]);
  const src = srcRes.rows[0];
  if (!src) {
    res.status(404).json({ error: 'Source quotation not found' });
    return;
  }

  if (src.doc_type === 'invoice') {
    res.json({ data: src, message: `${src.invoice_number} is already an invoice.` });
    return;
  }

  const invoiceNumber = await allocateNextDocNumber('invoice');
  const createdBy = req.user?.id ?? null;
  const createdByEmail = req.user?.email ?? null;
  const total = Number(src.total || 0);

  const inserted = await pool.query(
    `INSERT INTO invoices
       (invoice_number, company, contact_name, contact_phone, email, billing_address,
        sales_person, client_ref, doc_type, bank_details, amount_in_words, terms,
        line_items, discount_pct, vat_rate_pct, delivery_terms, currency, notes, status,
        show_signature, source_type, source_id, created_by_email,
        due_date, payment_terms, amount_paid, balance_due,
        subtotal, discount_amount, vat_amount, total, created_by)
     VALUES ($1,$2,$3,$4,$5,$6,$7,$8,'invoice',$9,$10,$11,$12,$13,$14,$15,$16,$17,'sent',$18,$19,$20,$21,$22::date,$23,0,$24,$25,$26,$27,$28,$29)
     RETURNING *`,
    [
      invoiceNumber,
      src.company,
      src.contact_name,
      src.contact_phone || '',
      src.email,
      src.billing_address || '',
      src.sales_person || '',
      src.client_ref || src.invoice_number,
      src.bank_details || '',
      src.amount_in_words || '',
      src.terms || '',
      JSON.stringify(src.line_items || []),
      Number(src.discount_pct || 0),
      Number(src.vat_rate_pct || 7.5),
      src.delivery_terms || 'EXW - Ex Works',
      src.currency || 'NGN',
      `${src.notes ? `${src.notes}\n` : ''}Converted from Quotation ${src.invoice_number}`.trim(),
      src.show_signature !== false,
      src.source_type ?? null,
      src.source_id ?? null,
      createdByEmail,
      due_date || null,
      payment_terms || src.payment_terms || 'Due upon completion',
      total,
      Number(src.subtotal || 0),
      Number(src.discount_amount || 0),
      Number(src.vat_amount || 0),
      total,
      createdBy,
    ]
  );

  const row = inserted.rows[0];
  await syncSourceInvoiceLink(row.source_type, row.source_id, row.id, row.invoice_number, createdBy, createdByEmail);
  res.status(201).json({
    data: row,
    message: `Converted ${src.invoice_number} into Final Invoice ${row.invoice_number}.`,
  });
});

// ── Admin: POST /api/admin/invoices/:id/send-reminder ─────
router.post(['/:id/send-reminder', '/admin/:id/send-reminder'], async (req: Request, res: Response) => {
  await ensureInvoicesSchema();
  const { custom_note } = (req.body || {}) as { custom_note?: string };
  const result = await pool.query(
    'SELECT * FROM invoices WHERE id::text = $1 OR invoice_number = $1',
    [req.params.id]
  );
  if (!result.rows[0]) {
    res.status(404).json({ error: 'Invoice not found' });
    return;
  }
  const invoice = result.rows[0];
  const protocol = req.headers['x-forwarded-proto'] || req.protocol || 'https';
  const host = req.headers['x-forwarded-host'] || req.get('host') || 'mandtech-backend-rho.vercel.app';
  const publicPdfUrl = `${protocol}://${host}/api/public/invoices/${invoice.id}/pdf`;

  await sendPaymentReminderEmail(invoice, publicPdfUrl, custom_note);

  const updated = await pool.query(
    `UPDATE invoices
     SET last_reminder_at = NOW(),
         status = CASE WHEN status = 'draft' THEN 'sent' ELSE status END,
         updated_at = NOW()
     WHERE id = $1
     RETURNING *`,
    [invoice.id]
  );

  res.json({
    success: true,
    message: `Payment reminder sent to ${invoice.email} for ${invoice.invoice_number}.`,
    data: updated.rows[0],
  });
});

// ── Admin: DELETE /api/admin/invoices/:id ─────────────────
router.delete(['/:id', '/admin/:id'], async (req: Request, res: Response) => {
  await pool.query(
    "UPDATE invoices SET status='cancelled', updated_at=NOW() WHERE id=$1",
    [req.params.id]
  );
  res.json({ message: 'Invoice cancelled' });
});

// ── Public / Admin: GET /api/admin/invoices/:id/pdf ─────────────────────
router.get(['/:id/pdf', '/admin/:id/pdf'], async (req: Request, res: Response) => {
  const result = await pool.query(
    'SELECT * FROM invoices WHERE id::text = $1 OR invoice_number = $1',
    [req.params.id]
  );
  if (!result.rows[0]) {
    res.status(404).json({ error: 'Invoice not found' });
    return;
  }
  const invoice = result.rows[0];
  const pdfBuffer = await generateInvoicePdf(invoice);

  res.setHeader('Content-Type', 'application/pdf');
  res.setHeader('Content-Disposition', `inline; filename="Mandtech-${invoice.invoice_number}.pdf"`);
  res.setHeader('Content-Length', pdfBuffer.length);
  res.send(pdfBuffer);
});

// ── Admin: POST /api/admin/invoices/:id/send-email ─────────────────────
router.post(['/:id/send-email', '/admin/:id/send-email'], async (req: Request, res: Response) => {
  const result = await pool.query(
    'SELECT * FROM invoices WHERE id::text = $1 OR invoice_number = $1',
    [req.params.id]
  );
  if (!result.rows[0]) {
    res.status(404).json({ error: 'Invoice not found' });
    return;
  }
  const invoice = result.rows[0];

  const protocol = req.headers['x-forwarded-proto'] || req.protocol || 'https';
  const host = req.headers['x-forwarded-host'] || req.get('host') || 'mandtech-backend-rho.vercel.app';
  const publicPdfUrl = `${protocol}://${host}/api/public/invoices/${invoice.id}/pdf`;

  await sendQuotationInvoiceEmail(invoice, publicPdfUrl);

  const updated = await pool.query(
    "UPDATE invoices SET status='sent', updated_at=NOW() WHERE id=$1 RETURNING *",
    [invoice.id]
  );

  res.json({
    success: true,
    message: `Quotation ${invoice.invoice_number} dispatched to ${invoice.email} via background email with PDF attached.`,
    data: updated.rows[0],
    pdf_url: publicPdfUrl,
  });
});

export default router;
