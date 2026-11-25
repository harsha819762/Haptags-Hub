'use strict';

// What each teammate is owed in a month, and the revenue they are tied to.
//
// Net revenue is money actually received from a client, GST taken out (as the employment agreements
// define it): GST invoice payments, payments on the older Invoices screen, and Billing receipts.
// An "assigned" client pays its teammate a fixed amount a month, pro rata for a part month; a
// "brought" client earns them share_pct of the net revenue received from it that month.

const { db } = require('../db');
const { addDays, addMonths } = require('./util');

const day = (v) => String(v || '').slice(0, 10);
const monthEnd = (month) => addDays(addMonths(`${month}-01`, 1), -1);
const daysIn = (from, to) => Math.round((Date.parse(`${to}T00:00:00Z`) - Date.parse(`${from}T00:00:00Z`)) / 86400000) + 1;

/** Every receipt from these clients between two dates: [{ client_id, on, net }], net in paise. */
async function receipts(clientIds, from, to) {
  if (!clientIds.length) return [];
  const [gst, older, billing] = await Promise.all([
    db('gst_payments as p').join('gst_documents as d', 'd.id', 'p.document_id').join('gst_clients as gc', 'gc.id', 'd.client_id')
      .whereIn('gc.hub_client_id', clientIds).where('p.status', 'active').where('d.kind', 'invoice').whereBetween('p.paid_on', [from, to])
      .select('gc.hub_client_id as client_id', 'p.paid_on as on', 'p.inr_amount as amount', 'd.inr_taxable as taxable', 'd.inr_total as total'),
    db('payments as p').join('invoices as i', 'i.id', 'p.invoice_id').whereIn('p.client_id', clientIds).where('p.status', 'confirmed')
      .whereBetween('p.paid_on', [from, to])
      .select('p.client_id', 'p.paid_on as on', 'p.amount', db.raw('(i.subtotal - i.discount) as taxable'), 'i.total'),
    db('billing_docs').whereIn('client_id', clientIds).where({ type: 'receipt' }).whereBetween('issue_date', [from, to])
      .select('client_id', 'issue_date as on', 'total as amount', 'gst_rate'),
  ]);
  const share = (amount, taxable, total) => (Number(total) > 0 ? Math.round((Number(amount) * Number(taxable)) / Number(total)) : Number(amount));
  return [
    ...gst.map((r) => ({ client_id: r.client_id, on: day(r.on), net: share(r.amount, r.taxable, r.total) })),
    ...older.map((r) => ({ client_id: r.client_id, on: day(r.on), net: share(r.amount, r.taxable, r.total) })),
    ...billing.map((r) => ({ client_id: r.client_id, on: day(r.on), net: Math.round((Number(r.amount) * 100) / (100 + Number(r.gst_rate || 0))) })),
  ];
}

const sumFor = (rows, clientId, from, to) => rows.filter((r) => r.client_id === clientId && r.on >= from && r.on <= to).reduce((s, r) => s + r.net, 0);

/** The fixed payout for a month, pro rata when the assignment starts or ends inside it. */
function fixedFor(a, month) {
  const first = `${month}-01`;
  const last = monthEnd(month);
  const from = day(a.start_date) > first ? day(a.start_date) : first;
  const to = a.end_date && day(a.end_date) < last ? day(a.end_date) : last;
  if (from > to) return { amount: 0, days: 0, of: daysIn(first, last) };
  const days = daysIn(from, to);
  const of = daysIn(first, last);
  return { amount: days === of ? Number(a.fixed_monthly) : Math.round((Number(a.fixed_monthly) * days) / of), days, of };
}

/** Everyone with an assignment, for one month: their rows, revenue and payout. */
async function monthView(month) {
  const first = `${month}-01`;
  const last = monthEnd(month);
  const rows = await db('employee_assignments as a').join('users as u', 'u.id', 'a.user_id').join('clients as c', 'c.id', 'a.client_id')
    .orderBy('u.name').orderByRaw("CASE a.kind WHEN 'assigned' THEN 0 ELSE 1 END").orderBy('c.name')
    .select('a.*', 'u.name as user_name', 'u.is_active as user_active', 'c.name as client_name');
  const earliest = rows.reduce((m, a) => (day(a.start_date) < m ? day(a.start_date) : m), first);
  const money = await receipts([...new Set(rows.map((a) => a.client_id))], earliest, last);
  const people = new Map();
  for (const a of rows) {
    const p = people.get(a.user_id) || { id: a.user_id, name: a.user_name, active: Boolean(a.user_active), rows: [], fixed: 0, share: 0, assignedRevenue: 0, broughtRevenue: 0, assignedAll: 0, broughtAll: 0 };
    const since = day(a.start_date);
    const until = a.end_date ? day(a.end_date) : last;
    const monthFrom = since > first ? since : first;
    const monthTo = until < last ? until : last;
    const revenueMonth = monthFrom <= monthTo ? sumFor(money, a.client_id, monthFrom, monthTo) : 0;
    const revenueAll = sumFor(money, a.client_id, since, until);
    const row = { ...a, start_date: since, end_date: a.end_date ? day(a.end_date) : null, revenueMonth, revenueAll, ended: Boolean(a.end_date && day(a.end_date) < first) };
    if (a.kind === 'assigned') {
      row.fixed = fixedFor(a, month);
      p.fixed += row.fixed.amount;
      p.assignedRevenue += revenueMonth;
      p.assignedAll += revenueAll;
    } else {
      row.share = Math.round((revenueMonth * Number(a.share_pct)) / 100);
      p.share += row.share;
      p.broughtRevenue += revenueMonth;
      p.broughtAll += revenueAll;
    }
    p.rows.push(row);
    people.set(a.user_id, p);
  }
  const list = [...people.values()].map((p) => ({ ...p, payout: p.fixed + p.share }));
  const total = (k) => list.reduce((s, p) => s + p[k], 0);
  return { people: list, totals: { payout: total('payout'), fixed: total('fixed'), share: total('share'), assignedRevenue: total('assignedRevenue'), broughtRevenue: total('broughtRevenue') } };
}

module.exports = { receipts, fixedFor, monthView, monthEnd };
