'use strict';

// Payouts (owners and admins only): which clients each teammate is assigned to or brought in, the
// revenue those clients paid, and what the teammate is owed for the month.
const express = require('express');
const { db } = require('../db');
const { toPaise } = require('../lib/money');
const { monthView } = require('../lib/payouts');
const { nowSql, str, int, isDate, todayIST } = require('../lib/util');

const router = express.Router();
const KINDS = { assigned: 'Assigned client (fixed payout)', brought: 'Brought in (revenue share)' };

const monthOf = (v) => (/^\d{4}-(0[1-9]|1[0-2])$/.test(v || '') ? v : null);
const monthLabel = (m) => new Date(`${m}-01T00:00:00Z`).toLocaleDateString('en-IN', { month: 'long', year: 'numeric', timeZone: 'UTC' });
const shiftMonth = (m, by) => { const [y, mo] = m.split('-').map(Number); const d = new Date(Date.UTC(y, mo - 1 + by, 1)); return `${d.getUTCFullYear()}-${String(d.getUTCMonth() + 1).padStart(2, '0')}`; };

router.get('/', async (req, res) => {
  const month = monthOf(req.query.month) || todayIST().slice(0, 7);
  const { people, totals } = await monthView(month);
  res.render('team/payouts', {
    title: 'Payouts', month, monthName: monthLabel(month), prev: shiftMonth(month, -1), next: shiftMonth(month, 1), people, totals, KINDS,
    staff: await db('users').whereIn('role', ['owner', 'admin', 'staff']).where({ is_active: true }).orderBy('name').select('id', 'name'),
    clients: await db('clients').where({ segment: 'business', status: 'active' }).orderBy('name').select('id', 'name'),
    today: todayIST(),
  });
});

router.post('/', async (req, res) => {
  const b = req.body;
  const user = await db('users').where({ id: int(b.user_id, 0) }).whereIn('role', ['owner', 'admin', 'staff']).first();
  const client = await db('clients').where({ id: int(b.client_id, 0), segment: 'business' }).first();
  const kind = KINDS[b.kind] ? b.kind : 'assigned';
  const share = Number(b.share_pct);
  const fixed = toPaise(b.fixed_monthly);
  const problem = !user ? 'Choose the teammate.'
    : !client ? 'Choose the client.'
      : kind === 'assigned' && !(fixed > 0) ? 'Enter the fixed monthly payout.'
        : kind === 'brought' && !(share > 0 && share <= 100) ? 'Enter the revenue share as a percentage, e.g. 30.'
          : null;
  if (problem) {
    req.flash('error', problem);
    return res.redirect('/team/payouts');
  }
  await db('employee_assignments').insert({
    user_id: user.id, client_id: client.id, kind, fixed_monthly: kind === 'assigned' ? fixed : 0, share_pct: kind === 'brought' ? share : 30,
    start_date: isDate(b.start_date) ? b.start_date : todayIST(), notes: str(b.notes, 500), created_by: req.user.id, created_at: nowSql(), updated_at: nowSql(),
  });
  req.flash('success', `${user.name} ${kind === 'assigned' ? 'is assigned to' : 'brought in'} ${client.name}.`);
  res.redirect('/team/payouts');
});

// Ends an assignment on a date (it stays in the history), or puts back one ended by mistake.
router.post('/:id/end', async (req, res, next) => {
  const a = await db('employee_assignments').where({ id: int(req.params.id, 0) }).first();
  if (!a) return next();
  const end = req.body.reopen ? null : isDate(req.body.end_date) ? req.body.end_date : todayIST();
  if (end && end < String(a.start_date).slice(0, 10)) {
    req.flash('error', 'It can’t end before it started.');
    return res.redirect('/team/payouts');
  }
  await db('employee_assignments').where({ id: a.id }).update({ end_date: end, updated_at: nowSql() });
  req.flash('success', end ? 'Assignment ended.' : 'Assignment reopened.');
  res.redirect('/team/payouts');
});

router.post('/:id/delete', async (req, res) => {
  await db('employee_assignments').where({ id: int(req.params.id, 0) }).del();
  req.flash('success', 'Assignment removed.');
  res.redirect('/team/payouts');
});

module.exports = router;
