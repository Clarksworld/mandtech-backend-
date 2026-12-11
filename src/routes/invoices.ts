import { Router, Request, Response } from 'express';
import { z } from 'zod';
import { pool } from '../db';
import { validate } from '../middleware/validate';
import { AuthRequest } from '../middleware/auth';
import { generateInvoicePdf } from '../services/pdf';
import { sendQuotationInvoiceEmail } from '../services/email';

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
          ADD COLUMN IF NOT EXISTS created_by_email TEXT;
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
  status:             z.enum(['draft', 'sent', 'paid', 'cancelled']).default('draft'),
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
         subtotal = $23, discount_amount = $24, vat_amount = $25, total = $26,
         updated_at = NOW()
       WHERE id = $27
       RETURNING *`,
      [
        requestedNo || '', d.company, d.contact_name, d.contact_phone || '', d.email, d.billing_address || '',
        d.sales_person || '', d.client_ref || '', d.doc_type || 'quotation', d.bank_details || '',
        d.amount_in_words || '', d.terms || '', JSON.stringify(d.line_items), d.discount_pct,
        d.vat_rate_pct, d.delivery_terms, d.currency, d.notes, d.status, d.show_signature !== false,
        d.source_type ?? null, d.source_id ?? null,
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
      const result = await pool.query(
        `INSERT INTO invoices
           (invoice_number, company, contact_name, contact_phone, email, billing_address,
            sales_person, client_ref, doc_type, bank_details, amount_in_words, terms,
            line_items, discount_pct, vat_rate_pct, delivery_terms, currency, notes, status,
            show_signature, source_type, source_id, created_by_email,
            subtotal, discount_amount, vat_amount, total, created_by)
         VALUES ($1,$2,$3,$4,$5,$6,$7,$8,$9,$10,$11,$12,$13,$14,$15,$16,$17,$18,$19,$20,$21,$22,$23,$24,$25,$26,$27,$28)
         RETURNING *`,
        [
          docNumber, d.company, d.contact_name, d.contact_phone || '', d.email, d.billing_address || '',
          d.sales_person || '', d.client_ref || '', d.doc_type || 'quotation', d.bank_details || '',
          d.amount_in_words || '', d.terms || '',
          JSON.stringify(d.line_items), d.discount_pct, d.vat_rate_pct, d.delivery_terms,
          d.currency, d.notes, d.status, d.show_signature !== false,
          d.source_type ?? null, d.source_id ?? null, createdByEmail,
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
       subtotal=$23, discount_amount=$24, vat_amount=$25, total=$26,
       updated_at=NOW()
     WHERE id=$27 RETURNING *`,
    [
      requestedNo || '', d.company, d.contact_name, d.contact_phone || '', d.email, d.billing_address || '',
      d.sales_person || '', d.client_ref || '', d.doc_type || 'quotation', d.bank_details || '',
      d.amount_in_words || '', d.terms || '',
      JSON.stringify(d.line_items), d.discount_pct, d.vat_rate_pct, d.delivery_terms,
      d.currency, d.notes, d.status, d.show_signature !== false,
      d.source_type ?? null, d.source_id ?? null,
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
router.put(['/:id/status', '/admin/:id/status'], async (req: Request, res: Response) => {
  const { status } = req.body as { status: string };
  const allowed = ['draft', 'sent', 'paid', 'cancelled'];
  if (!allowed.includes(status)) {
    res.status(400).json({ error: 'Invalid status' });
    return;
  }

  const result = await pool.query(
    'UPDATE invoices SET status=$1, updated_at=NOW() WHERE id=$2 RETURNING *',
    [status, req.params.id]
  );
  if (!result.rows[0]) {
    res.status(404).json({ error: 'Invoice not found' });
    return;
  }
  res.json({ data: result.rows[0] });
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
