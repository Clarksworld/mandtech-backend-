import { pool } from '../db';

export type DocNumberKind = 'quotation' | 'invoice' | 'leasing' | 'waybill';

/** Return YYMMDD string in Africa/Lagos (WAT) */
export function getYYMMDD(date: Date = new Date()): string {
  const parts = new Intl.DateTimeFormat('en-GB', {
    timeZone: 'Africa/Lagos',
    year: '2-digit',
    month: '2-digit',
    day: '2-digit',
  }).formatToParts(date);

  const map: Record<string, string> = {};
  for (const p of parts) {
    if (p.type !== 'literal') map[p.type] = p.value;
  }
  return `${map.year || '26'}${map.month || '01'}${map.day || '01'}`;
}

export function resolveDailyDocPrefix(
  docType: string = 'quotation',
  templateMode?: string
): { prefix: string; targetTable: 'invoices' | 'waybills'; numberCol: 'invoice_number' | 'waybill_number' } {
  const yymmdd = getYYMMDD();
  if (docType === 'waybill') {
    return { prefix: `MWB${yymmdd}`, targetTable: 'waybills', numberCol: 'waybill_number' };
  }
  if (templateMode === 'leasing' || docType === 'leasing') {
    return { prefix: `ELC${yymmdd}`, targetTable: 'invoices', numberCol: 'invoice_number' };
  }
  if (docType === 'quotation') {
    return { prefix: `QT${yymmdd}`, targetTable: 'invoices', numberCol: 'invoice_number' };
  }
  return { prefix: `IV${yymmdd}`, targetTable: 'invoices', numberCol: 'invoice_number' };
}

async function ensureCounterTable(): Promise<void> {
  await pool.query(`
    CREATE TABLE IF NOT EXISTS document_counters (
      prefix   TEXT PRIMARY KEY,
      last_seq INTEGER NOT NULL DEFAULT 0
    );
  `);
}

async function getMaxExistingDailySeq(
  prefix: string,
  targetTable: 'invoices' | 'waybills',
  numberCol: 'invoice_number' | 'waybill_number'
): Promise<number> {
  try {
    const res = await pool.query(
      `SELECT ${numberCol} AS doc_no FROM ${targetTable} WHERE ${numberCol} LIKE $1`,
      [`${prefix}%`]
    );
    let maxSeq = 0;
    for (const row of res.rows) {
      const numStr: string = row.doc_no || '';
      const suffix = numStr.slice(prefix.length);
      if (/^\d+$/.test(suffix)) {
        const val = parseInt(suffix, 10);
        if (val > maxSeq) maxSeq = val;
      }
    }
    return maxSeq;
  } catch {
    return 0;
  }
}

export function formatDailyDocNumber(prefix: string, seq: number): string {
  return `${prefix}${String(seq).padStart(2, '0')}`;
}

export async function peekNextDailyDocNumber(
  docType: string = 'quotation',
  templateMode?: string
): Promise<{ invoice_number: string; prefix: string }> {
  await ensureCounterTable();
  const { prefix, targetTable, numberCol } = resolveDailyDocPrefix(docType, templateMode);
  const [counterRes, maxExisting] = await Promise.all([
    pool.query('SELECT last_seq FROM document_counters WHERE prefix = $1', [prefix]),
    getMaxExistingDailySeq(prefix, targetTable, numberCol),
  ]);
  const counterSeq = counterRes.rows[0]?.last_seq ? Number(counterRes.rows[0].last_seq) : 0;
  const nextSeq = Math.max(counterSeq, maxExisting) + 1;
  return {
    prefix,
    invoice_number: formatDailyDocNumber(prefix, nextSeq),
  };
}

export async function allocateNextDailyDocNumber(
  docType: string = 'quotation',
  templateMode?: string
): Promise<string> {
  await ensureCounterTable();
  const { prefix, targetTable, numberCol } = resolveDailyDocPrefix(docType, templateMode);
  const maxExisting = await getMaxExistingDailySeq(prefix, targetTable, numberCol);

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
    const candidate = formatDailyDocNumber(prefix, seq);
    const collision = await pool.query(
      `SELECT id FROM ${targetTable} WHERE ${numberCol} = $1`,
      [candidate]
    );
    if (!collision.rows[0]) {
      return candidate;
    }
  }
  return `${prefix}${Date.now().toString().slice(-4)}`;
}
