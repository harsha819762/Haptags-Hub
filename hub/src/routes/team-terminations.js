'use strict';

// Termination letters (owners and admins only): draft, check the PDF, issue (numbers it), download.
const express = require('express');
const { db } = require('../db');
const T = require('../lib/terminations');
const { renderOfferPdf } = require('../lib/offer-pdf');
const { nowSql, int, todayIST } = require('../lib/util');

const router = express.Router();

const staff = () => db('users').whereIn('role', ['owner', 'admin', 'staff']).orderBy('name').select('id', 'name', 'is_active', 'created_at');

async function formPage(res, values, errors, status = 200) {
  const people = await staff();
  // Start dates from Payouts, to fill in the date of joining.
  const starts = await db('employee_assignments').select('user_id').min({ start: 'start_date' }).groupBy('user_id');
  res.status(status).render('team/termination-form', {
    title: values.id ? 'Edit termination letter' : 'New termination letter', values, errors, REASONS: T.REASONS, people,
    joined: Object.fromEntries(starts.map((s) => [s.user_id, String(s.start).slice(0, 10)])),
  });
}

router.get('/', async (req, res) => {
  const letters = await db('termination_letters').orderBy('letter_date', 'desc').orderBy('id', 'desc');
  res.render('team/terminations', { title: 'Termination letters', letters, REASONS: T.REASONS });
});

router.get('/new', async (req, res) => {
  const user = await db('users').where({ id: int(req.query.user, 0) }).first();
  formPage(res, { letter_date: todayIST(), user_id: user ? user.id : '', employee_name: user ? user.name : '' }, {});
});

router.post('/', async (req, res) => {
  const { values, errors } = T.parseForm(req.body);
  if (Object.keys(errors).length) return formPage(res, values, errors, 422);
  const [id] = await db('termination_letters').insert({ ...values, status: 'draft', created_by: req.user.id, created_at: nowSql(), updated_at: nowSql() });
  req.flash('success', 'Draft saved. Check the PDF, then issue it.');
  res.redirect(`/team/terminations/${Array.isArray(id) ? id[0] : id}`);
});

async function load(req) {
  return db('termination_letters').where({ id: int(req.params.id, 0) }).first();
}

router.get('/:id', async (req, res, next) => {
  const l = await load(req);
  if (!l) return next();
  res.render('team/termination', { title: `Termination letter${l.number ? ` ${l.number}` : ''}`, l, REASONS: T.REASONS });
});

router.get('/:id/edit', async (req, res, next) => {
  const l = await load(req);
  if (!l || l.status !== 'draft') return next();
  const day = (v) => (v ? String(v).slice(0, 10) : '');
  formPage(res, { ...l, joined_on: day(l.joined_on), agreement_date: day(l.agreement_date), letter_date: day(l.letter_date), last_working_day: day(l.last_working_day), resignation_date: day(l.resignation_date) }, {});
});

router.post('/:id', async (req, res, next) => {
  const l = await load(req);
  if (!l || l.status !== 'draft') return next();
  const { values, errors } = T.parseForm(req.body);
  if (Object.keys(errors).length) return formPage(res, { ...values, id: l.id }, errors, 422);
  await db('termination_letters').where({ id: l.id }).update({ ...values, updated_at: nowSql() });
  req.flash('success', 'Draft updated.');
  res.redirect(`/team/terminations/${l.id}`);
});

router.post('/:id/issue', async (req, res, next) => {
  const l = await load(req);
  if (!l) return next();
  const number = await T.issue(l.id);
  req.flash('success', `Issued as ${number}. Download the PDF and send it to ${l.employee_name}.`);
  res.redirect(`/team/terminations/${l.id}`);
});

router.get('/:id/pdf', async (req, res, next) => {
  const l = await load(req);
  if (!l) return next();
  const pdf = await renderOfferPdf(await T.letterContent(l));
  const name = `Termination-Letter-${(l.number || 'draft').replace(/\//g, '-')}-${l.employee_name.replace(/[^A-Za-z0-9]+/g, '-')}.pdf`;
  res.set('Content-Type', 'application/pdf');
  res.set('Content-Disposition', `${req.query.download ? 'attachment' : 'inline'}; filename="${name}"`);
  res.send(pdf);
});

// Only drafts can be deleted; an issued letter is a record.
router.post('/:id/delete', async (req, res, next) => {
  const l = await load(req);
  if (!l || l.status !== 'draft') return next();
  await db('termination_letters').where({ id: l.id }).del();
  req.flash('success', 'Draft deleted.');
  res.redirect('/team/terminations');
});

module.exports = router;
