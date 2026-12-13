import { Router, Request, Response } from 'express';
import { pool } from '../db';
import { ensureInvoicesSchema } from './invoices';
import { ensureTicketsSchema } from './tickets';
import { ensureSourceClaimColumns } from '../services/quoteClaim';

export const receivablesRouter = Router();

export type DebtCategory = 'unpaid_invoice' | 'quote_only' | 'unbilled' | 'settled';

export interface ReceivableItem {
  row_key: string;
  job_kind: 'service_ticket' | 'yard_order' | 'final_invoice';
  job_ref: string;
  job_title: string;
  job_status: string;
  completed_at: string;
  company: string;
  contact_name: string;
  email: string;
  phone: string;
  source_type: string | null;
  source_id: string | null;
  service_ticket_id: string | null;
  // Financial / Invoice fields
  debt_category: DebtCategory;
  invoice_id: string | null;
  invoice_number: string | null;
  doc_type: 'invoice' | 'quotation' | null;
  invoice_status: string | null;
  currency: string;
  total: number;
  amount_paid: number;
  balance_due: number;
  estimated_value: number;
  due_date: string | null;
  payment_terms: string | null;
  last_payment_at: string | null;
  last_reminder_at: string | null;
  days_since_completed: number;
  days_overdue: number;
  is_overdue: boolean;
}

function classifyAging(dueDate: string | null, completedAt: string | null): {
  daysSinceCompleted: number;
  daysOverdue: number;
  isOverdue: boolean;
} {
  const now = new Date();
  const todayUtc = Date.UTC(now.getUTCFullYear(), now.getUTCMonth(), now.getUTCDate());

  let daysSinceCompleted = 0;
  if (completedAt) {
    const c = new Date(completedAt);
    if (!isNaN(c.getTime())) {
      const cUtc = Date.UTC(c.getUTCFullYear(), c.getUTCMonth(), c.getUTCDate());
      daysSinceCompleted = Math.max(0, Math.floor((todayUtc - cUtc) / 86400000));
    }
  }

  let daysOverdue = 0;
  let isOverdue = false;
  if (dueDate) {
    const d = new Date(dueDate);
    if (!isNaN(d.getTime())) {
      const dUtc = Date.UTC(d.getUTCFullYear(), d.getUTCMonth(), d.getUTCDate());
      const diff = Math.floor((todayUtc - dUtc) / 86400000);
      if (diff > 0) {
        daysOverdue = diff;
        isOverdue = true;
      }
    }
  }

  return { daysSinceCompleted, daysOverdue, isOverdue };
}

function pickBestDoc(docs: any[]): any | null {
  if (!docs.length) return null;
  const active = docs.filter((d) => d.status !== 'cancelled');
  if (!active.length) return null;
  // Prefer final invoices over quotations, then most recently updated
  const sorted = [...active].sort((a, b) => {
    const aIsInv = a.doc_type === 'invoice' ? 0 : 1;
    const bIsInv = b.doc_type === 'invoice' ? 0 : 1;
    if (aIsInv !== bIsInv) return aIsInv - bIsInv;
    return new Date(b.updated_at || b.created_at).getTime() - new Date(a.updated_at || a.created_at).getTime();
  });
  return sorted[0];
}

async function buildReceivablesDataset(): Promise<ReceivableItem[]> {
  await Promise.all([ensureInvoicesSchema(), ensureTicketsSchema(), ensureSourceClaimColumns('order')]);

  const [ticketsRes, ordersRes, invoicesRes] = await Promise.all([
    pool.query(
      `SELECT * FROM service_tickets
       WHERE status = 'completed'
       ORDER BY COALESCE(completed_at, updated_at, created_at) DESC`
    ),
    pool.query(
      `SELECT * FROM orders
       WHERE status = 'delivered'
       ORDER BY COALESCE(updated_at, created_at) DESC`
    ),
    pool.query(
      `SELECT * FROM invoices
       WHERE status != 'cancelled'
       ORDER BY updated_at DESC, created_at DESC`
    ),
  ]);

  const invoices = invoicesRes.rows;
  const usedInvoiceIds = new Set<string>();
  const completedOrderIds = new Set<string>();
  const items: ReceivableItem[] = [];

  // 1. Completed Service Tickets
  for (const t of ticketsRes.rows) {
    if (t.source_type === 'order' && t.source_id) {
      completedOrderIds.add(String(t.source_id).toUpperCase());
    }

    const matchingDocs = invoices.filter((inv) => {
      if (t.quoted_invoice_number && inv.invoice_number === t.quoted_invoice_number) return true;
      if (t.source_type && t.source_id && inv.source_type === t.source_type && String(inv.source_id).toUpperCase() === String(t.source_id).toUpperCase()) return true;
      if (inv.source_type === 'ticket' && String(inv.source_id).toUpperCase() === String(t.id).toUpperCase()) return true;
      if (inv.client_ref && String(inv.client_ref).toUpperCase().includes(String(t.id).toUpperCase())) return true;
      return false;
    });

    const doc = pickBestDoc(matchingDocs);
    if (doc) usedInvoiceIds.add(doc.id);

    const completedAt = t.completed_at || t.updated_at || t.created_at;
    const total = doc ? Number(doc.total || 0) : 0;
    const amountPaid = doc ? Number(doc.amount_paid || 0) : 0;
    const balanceDue = doc
      ? (doc.status === 'paid' ? 0 : Math.max(+(total - amountPaid).toFixed(2), 0))
      : 0;

    let debtCategory: DebtCategory = 'unbilled';
    if (doc) {
      if (doc.status === 'paid' || balanceDue <= 0.01) {
        debtCategory = 'settled';
      } else if (doc.doc_type === 'invoice') {
        debtCategory = 'unpaid_invoice';
      } else {
        debtCategory = 'quote_only';
      }
    }

    const aging = classifyAging(doc?.due_date || null, completedAt);

    items.push({
      row_key: `ticket:${t.id}`,
      job_kind: 'service_ticket',
      job_ref: t.id,
      job_title: `${t.service_type || 'Field Service'} — ${t.asset_serial_id || 'Asset'}`,
      job_status: 'completed',
      completed_at: completedAt,
      company: doc?.company || t.company_name || 'Client on Site',
      contact_name: doc?.contact_name || t.contact_name || '',
      email: doc?.email || t.email || '',
      phone: doc?.contact_phone || t.phone || '',
      source_type: t.source_type || (doc?.source_type ?? null),
      source_id: t.source_id || (doc?.source_id ?? null),
      service_ticket_id: t.id,
      debt_category: debtCategory,
      invoice_id: doc?.id || null,
      invoice_number: doc?.invoice_number || t.quoted_invoice_number || null,
      doc_type: doc?.doc_type || null,
      invoice_status: doc?.status || null,
      currency: doc?.currency || 'NGN',
      total,
      amount_paid: amountPaid,
      balance_due: balanceDue,
      estimated_value: total,
      due_date: doc?.due_date || null,
      payment_terms: doc?.payment_terms || null,
      last_payment_at: doc?.last_payment_at || null,
      last_reminder_at: doc?.last_reminder_at || null,
      days_since_completed: aging.daysSinceCompleted,
      days_overdue: balanceDue > 0 ? aging.daysOverdue : 0,
      is_overdue: balanceDue > 0 && aging.isOverdue,
    });
  }

  // 2. Delivered Yard Orders (not already covered by a completed service ticket)
  for (const o of ordersRes.rows) {
    if (completedOrderIds.has(String(o.id).toUpperCase())) continue;

    const matchingDocs = invoices.filter((inv) => {
      if (o.quoted_invoice_id && inv.id === o.quoted_invoice_id) return true;
      if (o.quoted_invoice_number && inv.invoice_number === o.quoted_invoice_number) return true;
      if (inv.source_type === 'order' && String(inv.source_id).toUpperCase() === String(o.id).toUpperCase()) return true;
      return false;
    });

    const doc = pickBestDoc(matchingDocs);
    if (doc) usedInvoiceIds.add(doc.id);

    const completedAt = o.updated_at || o.created_at;
    const total = doc ? Number(doc.total || 0) : 0;
    const amountPaid = doc ? Number(doc.amount_paid || 0) : 0;
    const balanceDue = doc
      ? (doc.status === 'paid' ? 0 : Math.max(+(total - amountPaid).toFixed(2), 0))
      : 0;

    let debtCategory: DebtCategory = 'unbilled';
    if (doc) {
      if (doc.status === 'paid' || balanceDue <= 0.01) {
        debtCategory = 'settled';
      } else if (doc.doc_type === 'invoice') {
        debtCategory = 'unpaid_invoice';
      } else {
        debtCategory = 'quote_only';
      }
    }

    const aging = classifyAging(doc?.due_date || null, completedAt);

    items.push({
      row_key: `order:${o.id}`,
      job_kind: 'yard_order',
      job_ref: o.id,
      job_title: `Yard Order Delivered (${Array.isArray(o.items) ? o.items.length : 0} item(s))`,
      job_status: 'delivered',
      completed_at: completedAt,
      company: doc?.company || o.company || o.customer_name || 'Yard Customer',
      contact_name: doc?.contact_name || o.customer_name || '',
      email: doc?.email || o.email || '',
      phone: doc?.contact_phone || o.phone || '',
      source_type: 'order',
      source_id: o.id,
      service_ticket_id: o.service_ticket_id || null,
      debt_category: debtCategory,
      invoice_id: doc?.id || null,
      invoice_number: doc?.invoice_number || o.quoted_invoice_number || null,
      doc_type: doc?.doc_type || null,
      invoice_status: doc?.status || null,
      currency: doc?.currency || 'NGN',
      total,
      amount_paid: amountPaid,
      balance_due: balanceDue,
      estimated_value: doc ? total : Number(o.subtotal || 0),
      due_date: doc?.due_date || null,
      payment_terms: doc?.payment_terms || null,
      last_payment_at: doc?.last_payment_at || null,
      last_reminder_at: doc?.last_reminder_at || null,
      days_since_completed: aging.daysSinceCompleted,
      days_overdue: balanceDue > 0 ? aging.daysOverdue : 0,
      is_overdue: balanceDue > 0 && aging.isOverdue,
    });
  }

  // 3. Final Commercial Invoices (MI-...) not tied to an uncompleted ticket/order (direct or request-based)
  // Exclude ones tied to active (non-completed) tickets so work-in-progress isn't mixed with completed debt unless already issued as a final invoice without a pending ticket.
  const activeTicketsRes = await pool.query(
    `SELECT id, source_type, source_id, quoted_invoice_number FROM service_tickets WHERE status NOT IN ('completed', 'cancelled')`
  );
  const activeTicketDocs = new Set<string>();
  for (const at of activeTicketsRes.rows) {
    if (at.quoted_invoice_number) activeTicketDocs.add(at.quoted_invoice_number);
  }

  for (const inv of invoices) {
    if (usedInvoiceIds.has(inv.id)) continue;
    if (inv.doc_type !== 'invoice') continue;
    if (activeTicketDocs.has(inv.invoice_number)) continue;

    const total = Number(inv.total || 0);
    const amountPaid = Number(inv.amount_paid || 0);
    const balanceDue = inv.status === 'paid' ? 0 : Math.max(+(total - amountPaid).toFixed(2), 0);
    const debtCategory: DebtCategory =
      inv.status === 'paid' || balanceDue <= 0.01 ? 'settled' : 'unpaid_invoice';

    const refDate = inv.created_at || inv.updated_at;
    const aging = classifyAging(inv.due_date || null, refDate);

    items.push({
      row_key: `invoice:${inv.id}`,
      job_kind: 'final_invoice',
      job_ref: inv.invoice_number,
      job_title: inv.client_ref ? `Final Invoice (${inv.client_ref})` : `Commercial Invoice ${inv.invoice_number}`,
      job_status: 'invoiced',
      completed_at: refDate,
      company: inv.company || '',
      contact_name: inv.contact_name || '',
      email: inv.email || '',
      phone: inv.contact_phone || '',
      source_type: inv.source_type || null,
      source_id: inv.source_id || null,
      service_ticket_id: null,
      debt_category: debtCategory,
      invoice_id: inv.id,
      invoice_number: inv.invoice_number,
      doc_type: 'invoice',
      invoice_status: inv.status,
      currency: inv.currency || 'NGN',
      total,
      amount_paid: amountPaid,
      balance_due: balanceDue,
      estimated_value: total,
      due_date: inv.due_date || null,
      payment_terms: inv.payment_terms || null,
      last_payment_at: inv.last_payment_at || null,
      last_reminder_at: inv.last_reminder_at || null,
      days_since_completed: aging.daysSinceCompleted,
      days_overdue: balanceDue > 0 ? aging.daysOverdue : 0,
      is_overdue: balanceDue > 0 && aging.isOverdue,
    });
  }

  return items;
}

export async function getCompletedDebtSummary() {
  const allItems = await buildReceivablesDataset();
  const debtItems = allItems.filter((i) => i.debt_category !== 'settled');
  const totalDebtNgn = +debtItems
    .filter((i) => i.debt_category === 'unpaid_invoice' || i.debt_category === 'quote_only')
    .reduce((sum, i) => sum + i.balance_due, 0)
    .toFixed(2);
  const unpaidInvoicesCount = debtItems.filter((i) => i.debt_category === 'unpaid_invoice').length;
  const quoteOnlyCount = debtItems.filter((i) => i.debt_category === 'quote_only').length;
  const partialCount = debtItems.filter((i) => i.amount_paid > 0 && i.balance_due > 0).length;
  const overdueItems = debtItems.filter((i) => i.is_overdue);
  const overdueTotal = +overdueItems.reduce((sum, i) => sum + i.balance_due, 0).toFixed(2);
  const unbilledCount = debtItems.filter((i) => i.debt_category === 'unbilled').length;
  const unbilledEstimatedValue = +debtItems
    .filter((i) => i.debt_category === 'unbilled')
    .reduce((sum, i) => sum + i.estimated_value, 0)
    .toFixed(2);

  const aging = {
    current_0_30: 0,
    days_31_60: 0,
    days_60_plus: 0,
  };
  for (const item of debtItems) {
    if (item.balance_due <= 0) continue;
    const ageBasis = item.due_date ? item.days_overdue : item.days_since_completed;
    if (ageBasis > 60) aging.days_60_plus += item.balance_due;
    else if (ageBasis > 30) aging.days_31_60 += item.balance_due;
    else aging.current_0_30 += item.balance_due;
  }

  return {
    allItems,
    debtItems,
    overdueItems,
    summary: {
      total_debt: totalDebtNgn,
      overdue_total: overdueTotal,
      overdue_count: overdueItems.length,
      unpaid_invoices_count: unpaidInvoicesCount,
      quote_only_count: quoteOnlyCount,
      partial_count: partialCount,
      unbilled_count: unbilledCount,
      unbilled_estimated_value: unbilledEstimatedValue,
      total_open_debt_jobs: debtItems.length,
      settled_count: allItems.filter((i) => i.debt_category === 'settled').length,
      aging: {
        current_0_30: +aging.current_0_30.toFixed(2),
        days_31_60: +aging.days_31_60.toFixed(2),
        days_60_plus: +aging.days_60_plus.toFixed(2),
      },
    },
  };
}

// ── Admin: GET /api/admin/receivables ─────────────────────
receivablesRouter.get('/', async (req: Request, res: Response) => {
  const filter = String(req.query.filter || 'all_debt').toLowerCase();
  const search = String(req.query.search || '').trim().toLowerCase();

  const { allItems, debtItems, overdueItems, summary } = await getCompletedDebtSummary();

  let filtered = allItems;
  if (filter === 'all_debt') {
    filtered = debtItems;
  } else if (filter === 'unpaid_invoice') {
    filtered = debtItems.filter((i) => i.debt_category === 'unpaid_invoice');
  } else if (filter === 'quote_only') {
    filtered = debtItems.filter((i) => i.debt_category === 'quote_only');
  } else if (filter === 'partial') {
    filtered = debtItems.filter((i) => i.amount_paid > 0 && i.balance_due > 0);
  } else if (filter === 'overdue') {
    filtered = overdueItems;
  } else if (filter === 'unbilled') {
    filtered = debtItems.filter((i) => i.debt_category === 'unbilled');
  } else if (filter === 'settled') {
    filtered = allItems.filter((i) => i.debt_category === 'settled');
  }

  if (search) {
    filtered = filtered.filter((i) =>
      i.job_ref.toLowerCase().includes(search) ||
      i.company.toLowerCase().includes(search) ||
      i.contact_name.toLowerCase().includes(search) ||
      i.email.toLowerCase().includes(search) ||
      (i.invoice_number || '').toLowerCase().includes(search) ||
      i.job_title.toLowerCase().includes(search)
    );
  }

  // Sort: highest balance_due / overdue first, then most recently completed
  filtered.sort((a, b) => {
    if (a.is_overdue !== b.is_overdue) return a.is_overdue ? -1 : 1;
    if (b.balance_due !== a.balance_due) return b.balance_due - a.balance_due;
    return new Date(b.completed_at).getTime() - new Date(a.completed_at).getTime();
  });

  res.json({
    summary,
    data: filtered,
  });
});

export default receivablesRouter;
