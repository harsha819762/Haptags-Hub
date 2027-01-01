'use strict';

// Interns, mounted at /team/interns.
// An intern sees "My week": their term, when they're free this week and next (around school), and their hours log.
// Owners and admins see every intern: hours against the weekly target, availability, projects, and can change
// the term, mentor and which projects the intern sees.

const express = require('express');
const { db } = require('../db');
const I = require('../lib/interns');
const { nowSql, str, int, todayIST, addDays, isDate } = require('../lib/util');

const router = express.Router();
const isManager = (u) => ['owner', 'admin'].includes(u.role);
const day = I.day;

const notAllowed = (res) => res.status(403).render('public/message', {
  title: 'Not allowed', heading: 'Only owners and admins can manage interns', link: { href: '/team', label: 'Go to my dashboard' },
});

// ---- The intern's own page ----
async function myWeek(req, res) {
  const u = req.user;
  const today = todayIST();
  const wk = I.weekStart(today);
  const next = addDays(wk, 7);
  const [thisAvail, nextAvail, entries, sum, mentor] = await Promise.all([
    I.availability(u.id, wk), I.availability(u.id, next),
    db('intern_hours as h').leftJoin('projects as p', 'p.id', 'h.project_id').where('h.user_id', u.id).orderBy('h.work_date', 'desc').orderBy('h.id', 'desc').limit(60)
      .select('h.*', 'p.name as project_name'),
    I.summary(u, today), I.mentorOf(u),
  ]);
  res.render('team/intern-week', {
    title: 'My week', intern: u, today, wk, next, thisAvail, nextAvail, entries, sum, mentor, DAYS: I.DAYS, hm: I.hm,
    projects: sum.projects, minDate: addDays(today, -30), day,
  });
}

router.get('/', async (req, res) => {
  if (I.isIntern(req.user)) return myWeek(req, res);
  if (!isManager(req.user)) return notAllowed(res);
  const interns = await db('users').where({ role: 'staff', is_intern: true }).orderByRaw('CASE WHEN is_active THEN 0 ELSE 1 END').orderBy('name');
  const rows = [];
  for (const u of interns) rows.push({ u, s: await I.summary(u), mentor: await I.mentorOf(u) });
  res.render('team/interns', { title: 'Interns', rows, hm: I.hm, day, today: todayIST() });
});

router.post('/availability', async (req, res) => {
  if (!I.isIntern(req.user)) return notAllowed(res);
  const wk = I.weekStart(todayIST());
  const week = req.body.week === 'next' ? addDays(wk, 7) : wk;
  const slots = {};
  for (const [k] of I.DAYS) slots[k] = str(req.body[`slot_${k}`], 40);
  const paused = Boolean(req.body.paused);
  await I.saveAvailability(req.user.id, week, { slots, planned: req.body.planned_hours, paused, note: str(req.body.note, 500) });
  if (paused) {
    const mentor = await I.mentorOf(req.user);
    if (mentor) {
      require('../lib/realtime').publish({ users: [mentor.id] }, 'team.notice', {
        title: `${req.user.name} is taking the week of ${week} off`, body: str(req.body.note, 200) || 'School comes first.', url: `/team/interns/${req.user.id}`, tag: null,
      });
    }
  }
  req.flash('success', paused ? 'Got it: you’re off that week. Your mentor has been told.' : `Availability saved for the week of ${week}.`);
  res.redirect('/team/interns#availability');
});

router.post('/hours', async (req, res) => {
  if (!I.isIntern(req.user)) return notAllowed(res);
  const today = todayIST();
  const date = isDate(req.body.work_date) ? req.body.work_date : today;
  const minutes = I.parseHours(req.body.hours);
  const summary = str(req.body.summary, 1000);
  const projectId = int(req.body.project_id, 0) || null;
  const mine = await I.projectIds(req.user.id);
  const start = day(req.user.intern_start);
  const problem = !minutes ? 'Enter the time as hours, like 1.5 or 1:30 (up to 12 hours).'
    : !summary ? 'Write a line about what you worked on.'
      : date > today ? 'You can’t log hours for a future day.'
        : date < addDays(today, -30) ? 'Hours can be logged for the last 30 days only. Ask your mentor to add older ones.'
          : start && date < start ? `Your internship starts on ${start}.`
            : projectId && !mine.includes(projectId) ? 'Pick one of your projects.' : null;
  if (problem) {
    req.flash('error', problem);
    return res.redirect('/team/interns#hours');
  }
  await db('intern_hours').insert({ user_id: req.user.id, work_date: date, minutes, project_id: projectId, summary, created_at: nowSql() });
  req.flash('success', `Logged ${I.hm(minutes)} on ${date}.`);
  res.redirect('/team/interns#hours');
});

// An intern can remove their own entry for a week; after that, their mentor can.
router.post('/hours/:hid/delete', async (req, res) => {
  const row = await db('intern_hours').where({ id: int(req.params.hid, 0) }).first();
  const own = row && row.user_id === req.user.id && I.isIntern(req.user) && String(row.created_at || '').slice(0, 10) >= addDays(todayIST(), -7);
  if (row && (own || isManager(req.user))) {
    await db('intern_hours').where({ id: row.id }).del();
    req.flash('success', 'Entry removed.');
  } else req.flash('error', 'That entry can’t be removed. Ask your mentor.');
  res.redirect(isManager(req.user) && row ? `/team/interns/${row.user_id}#hours` : '/team/interns#hours');
});

// ---- Managers ----
router.use('/:id', (req, res, next) => (isManager(req.user) ? next() : notAllowed(res)));

const loadIntern = (id) => db('users').where({ id: int(id, 0), role: 'staff', is_intern: true }).first();

router.get('/:id', async (req, res, next) => {
  const u = await loadIntern(req.params.id);
  if (!u) return next();
  const today = todayIST();
  const wk = I.weekStart(today);
  const [s, mentor, entries, weeks, thisAvail, nextAvail, allProjects, managers] = await Promise.all([
    I.summary(u, today), I.mentorOf(u),
    db('intern_hours as h').leftJoin('projects as p', 'p.id', 'h.project_id').where('h.user_id', u.id).orderBy('h.work_date', 'desc').orderBy('h.id', 'desc').limit(200).select('h.*', 'p.name as project_name'),
    db('intern_hours').where({ user_id: u.id }).select('work_date', 'minutes'),
    I.availability(u.id, wk), I.availability(u.id, addDays(wk, 7)),
    db('projects as p').join('clients as c', 'c.id', 'p.client_id').whereNotIn('p.status', ['cancelled']).orderBy('c.name').orderBy('p.name').select('p.id', 'p.name', 'p.status', 'c.name as client_name'),
    db('users').whereIn('role', ['owner', 'admin']).where({ is_active: true }).orderBy('name').select('id', 'name'),
  ]);
  // Hours per week, newest first, for the whole term.
  const byWeek = {};
  for (const e of weeks) { const k = I.weekStart(day(e.work_date)); byWeek[k] = (byWeek[k] || 0) + Number(e.minutes); }
  const weekly = Object.entries(byWeek).sort((a, b) => b[0].localeCompare(a[0]));
  res.render('team/intern', {
    title: u.name, intern: u, s, mentor, entries, weekly, thisAvail, nextAvail, allProjects, managers, wk, today,
    given: new Set(s.projects.map((p) => p.id)), DAYS: I.DAYS, hm: I.hm, day,
  });
});

router.post('/:id', async (req, res, next) => {
  const u = await loadIntern(req.params.id);
  if (!u) return next();
  if (req.body.action === 'term') {
    const start = isDate(req.body.intern_start) ? req.body.intern_start : null;
    const end = isDate(req.body.intern_end) ? req.body.intern_end : null;
    const hours = Math.max(1, Math.min(40, int(req.body.intern_hours, 6)));
    const mentor = await db('users').where({ id: int(req.body.mentor_id, 0), is_active: true }).whereIn('role', ['owner', 'admin']).first();
    if (!start || !end || end < start) {
      req.flash('error', 'Enter a start date and an end date after it.');
      return res.redirect(`/team/interns/${u.id}#term`);
    }
    const patch = { intern_start: start, intern_end: end, intern_hours: hours, mentor_id: mentor ? mentor.id : u.mentor_id, updated_at: nowSql() };
    // Extending an ended internship brings the account back.
    if (!u.is_active && end >= todayIST()) Object.assign(patch, { is_active: true, token_version: u.token_version + 1 });
    await db('users').where({ id: u.id }).update(patch);
    req.flash('success', `Term saved: ${start} to ${end}, ${hours} h a week${patch.is_active ? '. Their access is back on' : ''}.`);
  } else if (req.body.action === 'projects') {
    const ids = [].concat(req.body.project_ids || []).map((x) => int(x, 0));
    const set = await I.setProjects(u.id, ids);
    req.flash('success', set.length ? `${u.name.split(' ')[0]} now sees ${set.length} project${set.length === 1 ? '' : 's'}.` : `${u.name.split(' ')[0]} sees no projects now.`);
  } else if (req.body.action === 'end') {
    await db('users').where({ id: u.id }).update({ intern_end: addDays(todayIST(), -1), is_active: false, token_version: u.token_version + 1, updated_at: nowSql() });
    req.flash('success', `${u.name}’s internship was ended and their access switched off.`);
  }
  res.redirect(`/team/interns/${u.id}`);
});

module.exports = router;
