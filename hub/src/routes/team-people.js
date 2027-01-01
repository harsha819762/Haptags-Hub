'use strict';

// Everyone in the Haptags organisation, with their role. Owners and admins can invite people and change roles.
const express = require('express');
const { db } = require('../db');
const rt = require('../lib/realtime');
const { createPasswordLink, INVITE_DAYS, hashPassword, passwordProblem } = require('../lib/auth');
const { sendMail } = require('../lib/mailer');
const { nowSql, str, int, isEmail, todayIST } = require('../lib/util');
const P = require('../lib/permissions');
const { addMonths } = require('../lib/util');

/** Intern fields for a new or converted intern: the term (3 months from today unless given), 6 h a week, mentor = who set it. */
function internFields(body, by, existing = {}) {
  const today = todayIST();
  const start = /^\d{4}-\d{2}-\d{2}$/.test(body.intern_start || '') ? body.intern_start : (existing.intern_start || today);
  let end = /^\d{4}-\d{2}-\d{2}$/.test(body.intern_end || '') ? body.intern_end : (existing.intern_end || addMonths(String(start).slice(0, 10), 3));
  if (String(end).slice(0, 10) < String(start).slice(0, 10)) end = addMonths(String(start).slice(0, 10), 3);
  const hours = Math.max(1, Math.min(40, int(body.intern_hours, existing.intern_hours || 6)));
  return { is_intern: true, intern_start: start, intern_end: end, intern_hours: hours, mentor_id: existing.mentor_id || by.id, permissions: null };
}

const router = express.Router();
const ORG_ROLES = ['owner', 'admin', 'staff'];
const canManage = (user) => ['owner', 'admin'].includes(user.role);

router.get('/', async (req, res) => {
  const people = await db('users').whereIn('role', ORG_ROLES).orderByRaw("CASE role WHEN 'owner' THEN 0 WHEN 'admin' THEN 1 ELSE 2 END").orderBy('name');
  const online = new Set(rt.onlineUsers());
  const inviteLink = req.session.inviteLink || null;
  req.session.inviteLink = null;
  const count = (role) => people.filter((p) => p.role === role && p.is_active).length;
  const month = todayIST().slice(0, 7);
  const sales = {};
  if (canManage(req.user)) {
    const rows = await db('sales').where({ status: 'won' }).whereRaw('substr(sale_date, 1, 7) = ?', [month]).select('user_id').sum({ total: 'amount' }).count({ n: '*' }).groupBy('user_id');
    rows.forEach((r) => { sales[r.user_id] = { total: Number(r.total), n: Number(r.n) }; });
  }
  res.render('team/people', {
    title: 'Team', people, online, inviteLink, manage: canManage(req.user), sales, isOwner: req.user.role === 'owner', PERMISSIONS: P.PERMISSIONS, grantsOf: P.grantsOf,
    counts: { total: people.filter((p) => p.is_active).length, owner: count('owner'), admin: count('admin'), staff: people.filter((p) => p.role === 'staff' && p.is_active && Number(p.is_intern) !== 1).length, interns: people.filter((p) => p.is_active && Number(p.is_intern) === 1).length, online: people.filter((p) => online.has(p.id)).length },
  });
});

router.post('/', async (req, res) => {
  if (!canManage(req.user)) return res.status(403).render('public/message', { title: 'Not allowed', heading: 'Only owners and admins can add people', link: { href: '/team/people', label: 'Back to team' } });
  const name = str(req.body.name, 190);
  const email = (str(req.body.email, 190) || '').toLowerCase();
  const asIntern = req.body.role === 'intern';
  const role = ['admin', 'staff'].includes(req.body.role) || (req.body.role === 'owner' && req.user.role === 'owner') ? req.body.role : 'staff';
  const permissions = role === 'staff' && !asIntern ? P.serialise(req.body.perms) : null;
  const intern = asIntern ? internFields(req.body, req.user) : {};
  if (!name || !isEmail(email)) {
    req.flash('error', 'Enter a name and a valid email.');
    return res.redirect('/team/people');
  }
  if (await db('users').where({ email }).first()) {
    req.flash('error', 'That email already has an account.');
    return res.redirect('/team/people');
  }
  const password = typeof req.body.password === 'string' ? req.body.password : '';
  if (password) {
    const problem = passwordProblem(password);
    if (problem) {
      req.flash('error', problem);
      return res.redirect('/team/people');
    }
    await db('users').insert({ name, email, role, permissions, job_title: str(req.body.job_title, 120) || null, password_hash: await hashPassword(password), is_active: true, token_version: 1, created_at: nowSql(), updated_at: nowSql(), ...intern });
    req.flash('success', `${name} can sign in now with ${email} and the password you set. Ask them to change it from My account.`);
    return res.redirect('/team/people');
  }
  const [uid] = await db('users').insert({ name, email, role, permissions, job_title: str(req.body.job_title, 120) || null, is_active: true, token_version: 1, created_at: nowSql(), updated_at: nowSql(), ...intern });
  const link = await createPasswordLink(Array.isArray(uid) ? uid[0] : uid);
  const sent = await sendMail({
    to: email, subject: 'You’ve been added to Haptags', heading: 'Welcome to Haptags',
    lines: [`Hi ${name},`, `${req.user.name} added you to the Haptags portal as ${asIntern ? 'an intern' : role}. Set your password to get started (the link works for ${INVITE_DAYS} days).`],
    button: { label: 'Set my password', url: link },
  }).catch(() => false);
  req.session.inviteLink = { name, link, sent };
  res.redirect('/team/people');
});

router.post('/:id', async (req, res, next) => {
  if (!canManage(req.user)) return res.redirect('/team/people');
  const user = await db('users').where({ id: int(req.params.id, 0) }).whereIn('role', ORG_ROLES).first();
  if (!user) return next();
  // Owners are protected: nobody, not even another owner, can remove, demote or change an owner here.
  // Nobody changes their own access either. Owners can still make someone else an owner.
  if (user.id === req.user.id || user.role === 'owner') {
    req.flash('error', user.id === req.user.id ? 'You can’t change your own access here.' : `${user.name} is an owner. Owners can’t be removed or changed, even by another owner.`);
    return res.redirect('/team/people');
  }
  if (req.body.action === 'toggle') {
    await db('users').where({ id: user.id }).update({ is_active: !user.is_active, token_version: user.token_version + 1, updated_at: nowSql() });
  } else if (req.body.action === 'role' && req.body.role === 'intern') {
    if (!(user.role === 'staff' && Number(user.is_intern) === 1)) {
      await db('users').where({ id: user.id }).update({ role: 'staff', ...internFields({}, req.user, user), updated_at: nowSql() });
      req.flash('success', `${user.name} is now an intern. Set their term and projects on the Interns page.`);
    }
  } else if (req.body.action === 'role' && (['admin', 'staff'].includes(req.body.role) || (req.body.role === 'owner' && req.user.role === 'owner'))) {
    const wasIntern = Number(user.is_intern) === 1;
    if (req.body.role !== user.role || wasIntern) {
      await db('users').where({ id: user.id }).update({ role: req.body.role, is_intern: false, updated_at: nowSql() });
      const label = { owner: 'an owner, with full access', admin: 'an admin, with full access', staff: 'staff' }[req.body.role];
      req.flash('success', `${user.name} is now ${label}.`);
    }
  } else if (req.body.action === 'access') {
    if (Number(user.is_intern) === 1) req.flash('error', `${user.name} is an intern. Interns only see the projects you give them on the Interns page.`);
    else if (user.role !== 'staff') req.flash('error', `${user.name} is ${user.role === 'owner' ? 'an owner' : 'an admin'}, so they already have access to everything.`);
    else {
      const permissions = P.serialise(req.body.perms);
      await db('users').where({ id: user.id }).update({ permissions, updated_at: nowSql() });
      const names = P.grantsOf({ permissions }).map((k) => P.PERMISSIONS.find((x) => x[0] === k)[1]);
      req.flash('success', names.length ? `${user.name} can now use ${names.join(', ')}.` : `${user.name} now has the standard staff access.`);
    }
  } else if (req.body.action === 'details') {
    const name = str(req.body.name, 190);
    if (!name) req.flash('error', 'A name is required.');
    else {
      await db('users').where({ id: user.id }).update({ name, job_title: str(req.body.job_title, 120) || null, updated_at: nowSql() });
      req.flash('success', 'Saved.');
    }
  } else if (req.body.action === 'password') {
    const password = typeof req.body.password === 'string' ? req.body.password : '';
    const problem = passwordProblem(password);
    if (problem) req.flash('error', problem);
    else {
      await db('users').where({ id: user.id }).update({ password_hash: await hashPassword(password), invite_token_hash: null, token_version: user.token_version + 1, updated_at: nowSql() });
      req.flash('success', `New password set for ${user.name}. They were signed out everywhere.`);
    }
  } else if (req.body.action === 'resend') {
    const link = await createPasswordLink(user.id);
    const sent = await sendMail({
      to: user.email, subject: 'Set your Haptags password', heading: 'Set your password',
      lines: [`Hi ${user.name},`, `Use this link to set your password (works for ${INVITE_DAYS} days).`], button: { label: 'Set my password', url: link },
    }).catch(() => false);
    req.session.inviteLink = { name: user.name, link, sent };
  }
  res.redirect('/team/people');
});

module.exports = router;
