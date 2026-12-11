import { Router, Request, Response } from 'express';
import { pool } from '../db';
import { ensureTicketsSchema, SERVICE_STATUS_LABELS } from './tickets';
import { ensureInvoicesSchema } from './invoices';
import { ensureSourceClaimColumns } from '../services/quoteClaim';

export const trackRouter = Router();

const ORDER_STATUS_LABELS: Record<string, string> = {
  order_placed: 'Order Placed',
  confirmed: 'Yard Confirmed',
  processing: 'Staging & QC',
  in_transit: 'In Transit',
  delivered: 'Delivered',
  cancelled: 'Cancelled',
};

const REQUEST_STATUS_LABELS: Record<string, string> = {
  new: 'Request Received',
  in_review: 'Engineering Review',
  contacted: 'Quotation in Preparation',
  quoted: 'Official Quotation Issued',
  responded: 'Proposal Dispatched',
  closed: 'Completed / Closed',
};

async function fetchLinkedQuotation(sourceType: string, sourceId: string, quotedInvoiceNumber?: string | null) {
  await ensureInvoicesSchema();
  if (quotedInvoiceNumber) {
    const byNum = await pool.query(
      `SELECT invoice_number, status, doc_type, total, currency, created_at
       FROM invoices WHERE invoice_number = $1 AND status != 'cancelled' LIMIT 1`,
      [quotedInvoiceNumber]
    );
    if (byNum.rows[0]) return byNum.rows[0];
  }
  const bySource = await pool.query(
    `SELECT invoice_number, status, doc_type, total, currency, created_at
     FROM invoices
     WHERE status != 'cancelled'
       AND ((source_id = $1 AND (source_type = $2 OR source_type IS NULL)) OR notes ILIKE $3 OR notes ILIKE $4)
     ORDER BY updated_at DESC LIMIT 1`,
    [sourceId, sourceType, `%ID: ${sourceId}]%`, `%[ID: ${sourceId}]%`]
  );
  return bySource.rows[0] || null;
}

async function fetchLinkedTicket(sourceType: string, sourceId: string, explicitTicketId?: string | null) {
  await ensureTicketsSchema();
  let ticketRow: any = null;
  if (explicitTicketId) {
    const r = await pool.query('SELECT * FROM service_tickets WHERE UPPER(id) = UPPER($1) LIMIT 1', [explicitTicketId]);
    ticketRow = r.rows[0] || null;
  }
  if (!ticketRow) {
    const r = await pool.query(
      `SELECT * FROM service_tickets
       WHERE source_type = $1 AND UPPER(source_id) = UPPER($2) AND status != 'cancelled'
       ORDER BY created_at DESC LIMIT 1`,
      [sourceType, sourceId]
    );
    ticketRow = r.rows[0] || null;
  }
  if (!ticketRow) return null;

  const logsRes = await pool.query(
    'SELECT time_label AS time, log_text AS text, created_at FROM ticket_logs WHERE ticket_id = $1 ORDER BY created_at ASC',
    [ticketRow.id]
  );

  return {
    id: ticketRow.id,
    status: ticketRow.status,
    status_label: SERVICE_STATUS_LABELS[ticketRow.status] || ticketRow.status,
    service_type: ticketRow.service_type,
    asset_serial_id: ticketRow.asset_serial_id,
    description: ticketRow.description,
    urgency: ticketRow.urgency,
    assigned_engineer: ticketRow.assigned_engineer || null,
    eta: ticketRow.eta || null,
    site_address: ticketRow.site_address || null,
    quoted_invoice_number: ticketRow.quoted_invoice_number || null,
    logs: logsRes.rows,
    created_at: ticketRow.created_at,
    updated_at: ticketRow.updated_at,
  };
}

function orderHasServicing(order: any): boolean {
  const items = Array.isArray(order.items) ? order.items : [];
  return items.some((it: any) => {
    const txt = `${it.specSummary || ''} ${it.title || ''} ${it.name || ''}`.toLowerCase();
    return txt.includes('mandtech on-site servicing') || txt.includes('mandtech servicing');
  });
}

async function resolveUnifiedReference(rawRef: string): Promise<Record<string, any> | null> {
  const ref = rawRef.replace(/^#/, '').trim();
  const upper = ref.toUpperCase();

  await ensureTicketsSchema();

  // 1. Service Ticket: MT-xxxxxx
  if (upper.startsWith('MT-')) {
    const tRes = await pool.query('SELECT * FROM service_tickets WHERE UPPER(id) = $1 LIMIT 1', [upper]);
    const t = tRes.rows[0];
    if (!t) return null;
    const ticketData = await fetchLinkedTicket(t.source_type || 'direct', t.source_id || t.id, t.id);
    const quotation =
      t.source_type && t.source_id
        ? await fetchLinkedQuotation(t.source_type, t.source_id, t.quoted_invoice_number)
        : t.quoted_invoice_number
        ? await fetchLinkedQuotation('direct', t.id, t.quoted_invoice_number)
        : null;

    let linkedOrder: any = null;
    if (t.source_type === 'order' && t.source_id) {
      const oRes = await pool.query('SELECT * FROM orders WHERE UPPER(id) = UPPER($1) LIMIT 1', [t.source_id]);
      if (oRes.rows[0]) {
        const o = oRes.rows[0];
        linkedOrder = {
          id: o.id,
          status: o.status,
          fulfillment_hub: o.fulfillment_hub,
          delivery_address: o.delivery_address,
          items: Array.isArray(o.items) ? o.items : [],
          tracking_history: Array.isArray(o.tracking_history) ? o.tracking_history : [],
          created_at: o.created_at,
        };
      }
    }

    return {
      ref: t.id,
      kind: 'service_ticket',
      company: t.company_name || 'Mandtech Service Client',
      contact_name: t.contact_name || null,
      summary: `${t.service_type} — ${t.asset_serial_id}`,
      status: t.status,
      status_label: SERVICE_STATUS_LABELS[t.status] || t.status,
      requires_servicing: true,
      created_at: t.created_at,
      updated_at: t.updated_at,
      quotation,
      order: linkedOrder,
      service_ticket: ticketData,
    };
  }

  // 2. Yard Order: ORD-xxxxxx
  if (upper.startsWith('ORD-')) {
    await ensureSourceClaimColumns('order');
    const oRes = await pool.query('SELECT * FROM orders WHERE UPPER(id) = $1 LIMIT 1', [upper]);
    const o = oRes.rows[0];
    if (!o) return null;

    const [quotation, serviceTicket] = await Promise.all([
      fetchLinkedQuotation('order', o.id, o.quoted_invoice_number),
      fetchLinkedTicket('order', o.id, o.service_ticket_id),
    ]);

    const items = Array.isArray(o.items) ? o.items : [];
    const reqServicing = Boolean(serviceTicket) || orderHasServicing(o);

    return {
      ref: o.id,
      kind: 'order',
      company: o.company || o.customer_name,
      contact_name: o.customer_name || null,
      summary: `${items.length} Yard Requisition Item${items.length === 1 ? '' : 's'} • ${o.fulfillment_hub}`,
      status: o.status,
      status_label: ORDER_STATUS_LABELS[o.status] || o.status,
      requires_servicing: reqServicing,
      created_at: o.created_at,
      updated_at: o.updated_at,
      quotation,
      order: {
        id: o.id,
        status: o.status,
        fulfillment_hub: o.fulfillment_hub,
        delivery_address: o.delivery_address,
        items,
        tracking_history: Array.isArray(o.tracking_history) ? o.tracking_history : [],
        created_at: o.created_at,
      },
      service_ticket: serviceTicket,
      details: {
        hub: o.fulfillment_hub,
      },
    };
  }

  // 3. Spare Parts Request: SPR-xxxxxxxx (or UUID)
  if (upper.startsWith('SPR-')) {
    await ensureSourceClaimColumns('spare_parts');
    const token = ref.slice(4).trim();
    if (!token) return null;
    const spRes = await pool.query(
      `SELECT * FROM spare_parts_requests
       WHERE UPPER(id::text) = UPPER($1) OR UPPER(LEFT(id::text, 8)) = UPPER($1)
       ORDER BY created_at DESC LIMIT 1`,
      [token]
    );
    const sp = spRes.rows[0];
    if (!sp) return null;

    const [quotation, serviceTicket] = await Promise.all([
      fetchLinkedQuotation('spare_parts', sp.id, sp.quoted_invoice_number),
      fetchLinkedTicket('spare_parts', sp.id, sp.service_ticket_id),
    ]);

    return {
      ref: `SPR-${String(sp.id).slice(0, 8).toUpperCase()}`,
      kind: 'spare_parts_request',
      company: sp.company_name,
      contact_name: null,
      summary: `${sp.brand} — ${sp.part_name}`,
      status: sp.status,
      status_label: REQUEST_STATUS_LABELS[sp.status] || sp.status,
      requires_servicing: Boolean(sp.requires_servicing) || Boolean(serviceTicket),
      created_at: sp.created_at,
      updated_at: sp.updated_at,
      quotation,
      order: null,
      service_ticket: serviceTicket,
      details: {
        brand: sp.brand,
        part_name: sp.part_name,
      },
    };
  }

  // 4. Inquiry / Get Enquiry / Technical Support: RFQ-xxxxxxxx, TS-xxxxxxxx, ENQ-xxxxxxxx
  if (upper.startsWith('RFQ-') || upper.startsWith('TS-') || upper.startsWith('ENQ-')) {
    await ensureSourceClaimColumns('enquiry');
    const dashIdx = ref.indexOf('-');
    const token = dashIdx >= 0 ? ref.slice(dashIdx + 1).trim() : ref;
    if (!token) return null;

    const inqRes = await pool.query(
      `SELECT * FROM inquiries
       WHERE UPPER(id::text) = UPPER($1) OR UPPER(LEFT(id::text, 8)) = UPPER($1)
       ORDER BY created_at DESC LIMIT 1`,
      [token]
    );
    const inq = inqRes.rows[0];
    if (!inq) return null;

    const [quotation, serviceTicket] = await Promise.all([
      fetchLinkedQuotation('enquiry', inq.id, inq.quoted_invoice_number),
      fetchLinkedTicket('enquiry', inq.id, inq.service_ticket_id),
    ]);

    const interests: string[] = Array.isArray(inq.equipment_interests) ? inq.equipment_interests : [];
    const reqServicing =
      Boolean(inq.requires_servicing) ||
      Boolean(serviceTicket) ||
      interests.some((i) =>
        /servicing|maintenance|installation|troubleshooting|deputation|commissioning/i.test(i)
      );

    return {
      ref: `${upper.startsWith('TS-') ? 'TS' : 'RFQ'}-${String(inq.id).slice(0, 8).toUpperCase()}`,
      kind: 'inquiry',
      company: inq.company,
      contact_name: inq.name || null,
      summary: interests.length > 0 ? interests.slice(0, 3).join(', ') : 'Technical & Equipment Enquiry',
      status: inq.status,
      status_label: REQUEST_STATUS_LABELS[inq.status] || inq.status,
      requires_servicing: reqServicing,
      created_at: inq.created_at,
      updated_at: inq.updated_at,
      quotation,
      order: null,
      service_ticket: serviceTicket,
      details: {
        equipment_interests: interests,
      },
    };
  }

  // 5. Fallback: raw UUID across spare_parts_requests / inquiries
  if (/^[0-9a-f-]{8,}$/i.test(ref)) {
    await Promise.all([
      ensureSourceClaimColumns('spare_parts'),
      ensureSourceClaimColumns('enquiry'),
    ]);
    const spTry = await resolveUnifiedReference(`SPR-${ref}`);
    if (spTry) return spTry;
    const inqTry = await resolveUnifiedReference(`RFQ-${ref}`);
    if (inqTry) return inqTry;
  }

  return null;
}

trackRouter.get('/', async (req: Request, res: Response) => {
  const ref = String(req.query.ref || '').trim();
  if (!ref) {
    res.status(400).json({ error: 'Please enter a tracking reference (MT-..., ORD-..., RFQ-..., or SPR-...)' });
    return;
  }
  const result = await resolveUnifiedReference(ref);
  if (!result) {
    res.status(404).json({
      error: `Reference "${ref}" not found. Check your MT-..., ORD-..., RFQ-.../TS-..., or SPR-... code and try again.`,
    });
    return;
  }
  res.json({ data: result });
});

trackRouter.get('/:ref', async (req: Request, res: Response) => {
  const ref = String(req.params.ref || '').trim();
  if (!ref) {
    res.status(400).json({ error: 'Tracking reference is required' });
    return;
  }
  const result = await resolveUnifiedReference(ref);
  if (!result) {
    res.status(404).json({
      error: `Reference "${ref}" not found. Check your MT-..., ORD-..., RFQ-.../TS-..., or SPR-... code and try again.`,
    });
    return;
  }
  res.json({ data: result });
});

export default trackRouter;
