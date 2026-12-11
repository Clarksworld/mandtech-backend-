import { Router, Request, Response } from 'express';
import { z } from 'zod';
import { pool } from '../db';
import { validate } from '../middleware/validate';
import { AuthRequest } from '../middleware/auth';
import { sendAdminLeasingAlert } from '../services/email';
import {
  ensureSourceClaimColumns,
  handleClaimSourceRequest,
  handleReleaseSourceClaim,
} from '../services/quoteClaim';

export const leasingRequestsRouter = Router();
export const adminLeasingRequestsRouter = Router();

// ── Zod Schemas ──────────────────────────────────────────────────────────────
const createLeasingRequestSchema = z.object({
  compressor_type:  z.string().optional(),
  brand:            z.string().optional(),
  duration:         z.string().optional(),
  hub:              z.string().optional(),
  company_name:     z.string().min(1, 'Company name is required'),
  email:            z.string().email('Valid email address is required'),
  phone:            z.string().min(5, 'Valid phone number is required'),
  notes:            z.string().optional().default(''),
  name:             z.string().optional(),
  contact_name:     z.string().optional(),
  delivery_address: z.string().optional(),
  equipment_needed: z.string().optional(),
  flow_rate_cfm:    z.string().optional(),
  desired_pressure: z.string().optional(),
});

const updateStatusSchema = z.object({
  status: z.enum(['new', 'contacted', 'quoted', 'closed']),
  notes:  z.string().optional(),
});

// ── Public: POST /api/leasing-requests ──────────────────────────────────────
leasingRequestsRouter.post('/', validate(createLeasingRequestSchema), async (req: Request, res: Response) => {
  const d = req.body as z.infer<typeof createLeasingRequestSchema>;

  const contactName = d.contact_name || d.name || '';
  const deliveryAddress = d.delivery_address || '';
  const equipment = d.equipment_needed || d.compressor_type || 'Air Compressor';
  const cfm = d.flow_rate_cfm || '';
  const pressure = d.desired_pressure || '';
  const hub = d.hub || deliveryAddress || 'Port Harcourt Yard Dispatch';
  const duration = d.duration || 'Flexible Project Lease';
  const brand = d.brand || equipment;
  const compressorType = cfm && pressure 
    ? `${equipment} (${cfm} @ ${pressure})`
    : (d.compressor_type || equipment);

  const formattedNotes = [
    d.notes,
    contactName ? `Contact Name: ${contactName}` : '',
    deliveryAddress ? `Delivery Address: ${deliveryAddress}` : '',
    cfm ? `CFM / Flow Rate: ${cfm}` : '',
    pressure ? `Desired Pressure: ${pressure}` : '',
  ].filter(Boolean).join('\n');

  const result = await pool.query(
    `INSERT INTO leasing_requests (
      compressor_type, brand, duration, hub, company_name, email, phone, notes,
      contact_name, delivery_address, equipment_needed, flow_rate_cfm, desired_pressure
    )
    VALUES ($1, $2, $3, $4, $5, $6, $7, $8, $9, $10, $11, $12, $13)
    RETURNING *`,
    [
      compressorType,
      brand,
      duration,
      hub,
      d.company_name,
      d.email,
      d.phone,
      formattedNotes || null,
      contactName || null,
      deliveryAddress || null,
      equipment || null,
      cfm || null,
      pressure || null,
    ]
  );

  res.status(201).json({
    message: 'Leasing and rental inquiry submitted successfully. A Mandtech fleet specialist will contact you within 24 hours.',
    data: result.rows[0],
  });

  // Fire-and-forget real-time admin alert email
  const row = result.rows[0];
  sendAdminLeasingAlert({
    id: row.id,
    compressor_type: row.compressor_type || row.equipment_needed || 'Air Compressor',
    brand: row.brand,
    duration: row.duration,
    hub: row.hub,
    company_name: row.company_name,
    email: row.email,
    phone: row.phone,
    notes: row.notes,
  }).catch((err) => console.error('[EmailAlert] Failed to dispatch leasing alert:', err.message));
});

// ── Admin: GET /api/admin/leasing-requests/stats ────────────────────────────
adminLeasingRequestsRouter.get('/stats', async (_req: Request, res: Response) => {
  const [counts, brandCounts, typeCounts] = await Promise.all([
    pool.query(`
      SELECT
        COUNT(*) AS total,
        COUNT(*) FILTER (WHERE status = 'new')       AS new_count,
        COUNT(*) FILTER (WHERE status = 'contacted') AS contacted_count,
        COUNT(*) FILTER (WHERE status = 'quoted')    AS quoted_count,
        COUNT(*) FILTER (WHERE status = 'closed')    AS closed_count
      FROM leasing_requests
    `),
    pool.query(`
      SELECT
        COUNT(*) FILTER (WHERE brand ILIKE '%ATLAS COPCO%')    AS atlas_copco,
        COUNT(*) FILTER (WHERE brand ILIKE '%SULLAIR%')        AS sullair,
        COUNT(*) FILTER (WHERE brand ILIKE '%INGERSOLL RAND%') AS ingersoll_rand,
        COUNT(*) FILTER (WHERE brand ILIKE '%DENAIR%')         AS denair
      FROM leasing_requests
    `),
    pool.query(`
      SELECT
        COUNT(*) FILTER (WHERE compressor_type ILIKE '%ELECTRIC%') AS electric,
        COUNT(*) FILTER (WHERE compressor_type ILIKE '%DIESEL%')   AS diesel
      FROM leasing_requests
    `),
  ]);

  const c = counts.rows[0];
  const b = brandCounts.rows[0];
  const t = typeCounts.rows[0];
  res.json({
    data: {
      total:     Number(c.total),
      new:       Number(c.new_count),
      contacted: Number(c.contacted_count),
      quoted:    Number(c.quoted_count),
      closed:    Number(c.closed_count),
      brands: {
        atlas_copco:    Number(b.atlas_copco),
        sullair:        Number(b.sullair),
        ingersoll_rand: Number(b.ingersoll_rand),
        denair:         Number(b.denair),
      },
      types: {
        electric: Number(t.electric),
        diesel:   Number(t.diesel),
      },
    },
  });
});

// ── Admin: GET /api/admin/leasing-requests ──────────────────────────────────
adminLeasingRequestsRouter.get('/', async (req: Request, res: Response) => {
  await ensureSourceClaimColumns('leasing');
  const { status, brand, compressor_type, search, page = '1', limit = '20' } = req.query;
  const p = Math.max(1, parseInt(page as string, 10));
  const l = Math.min(100, Math.max(1, parseInt(limit as string, 10)));
  const offset = (p - 1) * l;

  const conditions: string[] = [];
  const params: unknown[] = [];

  if (status && status !== 'all') {
    params.push(status);
    conditions.push(`status = $${params.length}`);
  }
  if (brand && brand !== 'all') {
    params.push(brand);
    conditions.push(`brand ILIKE $${params.length}`);
  }
  if (compressor_type && compressor_type !== 'all') {
    params.push(compressor_type);
    conditions.push(`compressor_type ILIKE $${params.length}`);
  }
  if (search) {
    params.push(`%${search}%`);
    const idx = params.length;
    conditions.push(`(company_name ILIKE $${idx} OR email ILIKE $${idx} OR phone ILIKE $${idx} OR duration ILIKE $${idx} OR hub ILIKE $${idx})`);
  }

  const where = conditions.length ? `WHERE ${conditions.join(' AND ')}` : '';

  const [countRes, dataRes] = await Promise.all([
    pool.query(`SELECT COUNT(*) FROM leasing_requests ${where}`, params),
    pool.query(`SELECT * FROM leasing_requests ${where} ORDER BY created_at DESC LIMIT ${l} OFFSET ${offset}`, params),
  ]);

  const total = Number(countRes.rows[0].count);
  res.json({
    data: dataRes.rows,
    pagination: { page: p, limit: l, total, totalPages: Math.ceil(total / l) },
  });
});

// ── Admin: GET /api/admin/leasing-requests/:id ──────────────────────────────
adminLeasingRequestsRouter.get('/:id', async (req: Request, res: Response) => {
  const result = await pool.query(`SELECT * FROM leasing_requests WHERE id = $1`, [req.params.id]);
  if (!result.rows[0]) { res.status(404).json({ error: 'Leasing request not found' }); return; }
  res.json({ data: result.rows[0] });
});

// ── Admin: PATCH /api/admin/leasing-requests/:id/status ────────────────────
adminLeasingRequestsRouter.patch('/:id/status', validate(updateStatusSchema), async (req: Request, res: Response) => {
  const { status, notes } = req.body as z.infer<typeof updateStatusSchema>;
  const result = await pool.query(
    `UPDATE leasing_requests SET status=$1, notes=COALESCE($2, notes), updated_at=NOW() WHERE id=$3 RETURNING *`,
    [status, notes ?? null, req.params.id]
  );
  if (!result.rows[0]) { res.status(404).json({ error: 'Leasing request not found' }); return; }
  res.json({ message: 'Status updated successfully', data: result.rows[0] });
});

// ── Admin: POST /api/admin/leasing-requests/:id/claim ────────────────────
adminLeasingRequestsRouter.post('/:id/claim', async (req: AuthRequest, res: Response) => {
  await handleClaimSourceRequest(req, res, 'leasing', String(req.params.id));
});

// ── Admin: POST /api/admin/leasing-requests/:id/release ──────────────────
adminLeasingRequestsRouter.post('/:id/release', async (req: AuthRequest, res: Response) => {
  await handleReleaseSourceClaim(req, res, 'leasing', String(req.params.id));
});

// ── Admin: DELETE /api/admin/leasing-requests/:id ──────────────────────────
adminLeasingRequestsRouter.delete('/:id', async (req: Request, res: Response) => {
  const result = await pool.query(`DELETE FROM leasing_requests WHERE id=$1 RETURNING id`, [req.params.id]);
  if (!result.rows[0]) { res.status(404).json({ error: 'Leasing request not found' }); return; }
  res.json({ message: 'Leasing request deleted', id: req.params.id });
});

