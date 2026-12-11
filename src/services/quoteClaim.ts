import { Response } from 'express';
import { pool } from '../db';
import { AuthRequest } from '../middleware/auth';
import { ensureInvoicesSchema } from '../routes/invoices';

export type QuoteSourceType =
  | 'spare_parts'
  | 'compressor'
  | 'leasing'
  | 'lubricants'
  | 'order'
  | 'enquiry';

const TABLE_MAP: Record<QuoteSourceType, { table: string; whereSql: string }> = {
  spare_parts: { table: 'spare_parts_requests', whereSql: 'id::text = $1' },
  compressor:  { table: 'compressor_requests',  whereSql: 'id::text = $1' },
  leasing:     { table: 'leasing_requests',     whereSql: 'id::text = $1' },
  lubricants:  { table: 'lubricant_requests',   whereSql: 'id::text = $1' },
  order:       { table: 'orders',               whereSql: 'UPPER(id) = UPPER($1)' },
  enquiry:     { table: 'inquiries',            whereSql: 'id::text = $1' },
};

const schemaPromises = new Map<QuoteSourceType, Promise<void>>();

export function ensureSourceClaimColumns(sourceType: QuoteSourceType): Promise<void> {
  const existing = schemaPromises.get(sourceType);
  if (existing) return existing;

  const { table } = TABLE_MAP[sourceType];
  const promise = (async () => {
    await pool.query(`
      ALTER TABLE ${table}
        ADD COLUMN IF NOT EXISTS assigned_to UUID,
        ADD COLUMN IF NOT EXISTS assigned_name TEXT,
        ADD COLUMN IF NOT EXISTS assigned_at TIMESTAMPTZ,
        ADD COLUMN IF NOT EXISTS quoted_invoice_id UUID,
        ADD COLUMN IF NOT EXISTS quoted_invoice_number TEXT,
        ADD COLUMN IF NOT EXISTS service_ticket_id TEXT;
    `);
  })().catch((err: Error) => {
    schemaPromises.delete(sourceType);
    console.error(`[quoteClaim] migration error for ${table}:`, err.message);
    throw err;
  });

  schemaPromises.set(sourceType, promise);
  return promise;
}

export async function findActiveInvoicesForSource(sourceType: QuoteSourceType, sourceId: string) {
  await ensureInvoicesSchema();
  const res = await pool.query(
    `SELECT * FROM invoices
     WHERE status != 'cancelled'
       AND (
         (source_id = $1 AND (source_type = $2 OR source_type IS NULL))
         OR notes ILIKE $3
         OR notes ILIKE $4
       )
     ORDER BY updated_at DESC, created_at DESC
     LIMIT 5`,
    [sourceId, sourceType, `%ID: ${sourceId}]%`, `%[ID: ${sourceId}]%`]
  );
  return res.rows;
}

export async function handleClaimSourceRequest(
  req: AuthRequest,
  res: Response,
  sourceType: QuoteSourceType,
  recordId: string
): Promise<void> {
  await ensureSourceClaimColumns(sourceType);
  const { table, whereSql } = TABLE_MAP[sourceType];
  const userId = req.user?.id || null;
  const userEmail = req.user?.email || 'Admin';
  const force = Boolean(req.body?.force);

  const currentRes = await pool.query(`SELECT * FROM ${table} WHERE ${whereSql}`, [recordId]);
  const record = currentRes.rows[0];
  if (!record) {
    res.status(404).json({ error: 'Record not found' });
    return;
  }

  const activeInvoices = await findActiveInvoicesForSource(sourceType, String(record.id));
  const existingInvoice = activeInvoices[0] || null;

  const claimedByOther =
    Boolean(record.assigned_to && userId && String(record.assigned_to) !== String(userId)) ||
    Boolean(!record.assigned_to && record.assigned_name && record.assigned_name !== userEmail);

  if (!force && (claimedByOther || existingInvoice)) {
    const conflictType = existingInvoice && !claimedByOther
      ? 'existing_invoice'
      : claimedByOther
      ? 'claimed_by_other'
      : 'existing_invoice';

    const message = claimedByOther
      ? `This request is currently being quoted by ${record.assigned_name || 'another admin'}.`
      : `An active quotation (${existingInvoice.invoice_number}) already exists for this request.`;

    res.status(409).json({
      claimed: false,
      conflict_type: conflictType,
      error: message,
      claimed_by: record.assigned_name || null,
      claimed_at: record.assigned_at || null,
      existing_invoice: existingInvoice,
      data: record,
    });
    return;
  }

  const updated = await pool.query(
    `UPDATE ${table}
     SET assigned_to = $2,
         assigned_name = $3,
         assigned_at = NOW(),
         updated_at = NOW()
     WHERE ${whereSql}
     RETURNING *`,
    [recordId, userId, userEmail]
  );

  res.json({
    claimed: true,
    data: updated.rows[0],
    existing_invoice: existingInvoice,
  });
}

export async function handleReleaseSourceClaim(
  req: AuthRequest,
  res: Response,
  sourceType: QuoteSourceType,
  recordId: string
): Promise<void> {
  await ensureSourceClaimColumns(sourceType);
  const { table, whereSql } = TABLE_MAP[sourceType];
  const userId = req.user?.id || null;
  const force = Boolean(req.body?.force);

  const updated = await pool.query(
    `UPDATE ${table}
     SET assigned_to = NULL,
         assigned_name = NULL,
         assigned_at = NULL,
         updated_at = NOW()
     WHERE ${whereSql}
       AND ($2::boolean = TRUE OR assigned_to IS NULL OR assigned_to::text = $3)
     RETURNING *`,
    [recordId, force, userId || '']
  );

  if (!updated.rows[0]) {
    res.status(404).json({ error: 'Record not found or locked by another admin' });
    return;
  }

  res.json({ released: true, data: updated.rows[0] });
}
