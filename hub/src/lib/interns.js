'use strict';

// Interns: staff accounts with a term, a weekly hours target and a mentor. They only see the projects they
// are given, say each week when they are free around school, and log the hours they work. The hourly
// automation switches an intern's account off after the term ends and sends the mentor a Monday summary.

const { db } = require('../db');
const rt = require('./realtime');
const { sendMail } = require('./mailer');
const config = require('../config');
const { nowSql, todayIST, addDays, parseDate } = require('./util');

const DAYS = [['mon', 'Mon'], ['tue', 'Tue'], ['wed', 'Wed'], ['thu', 'Thu'], ['fri', 'Fri'], ['sat', 'Sat'], ['sun', 'Sun']];
const MAX_MINUTES = 12 * 60;

const isIntern = (user) => Boolean(user && user.role === 'staff' && Number(user.is_intern) === 1);
const day = (v) => (v instanceof Date ? v.toISOString().slice(0, 10) : v ? String(v).slice(0, 10) : null);

/** The Monday of the week a date falls in. */
function weekStart(ymd = todayIST()) {
  const dow = (parseDate(ymd).getUTCDay() + 6) % 7;
  return addDays(ymd, -dow);
}

/** upcoming | active | ended, by the term dates (IST). */
function termState(user, today = todayIST()) {
  const start = day(user.intern_start);
  const end = day(user.intern_end);
  if (end && end < today) return 'ended';
  if (start && start > today) return 'upcoming';
  return 'active';
}

const projectIds = (userId) => db('intern_projects').where({ user_id: userId }).pluck('project_id');

async function setProjects(userId, ids) {
  const keep = [...new Set(ids.map(Number).filter(Boolean))];
  const valid = keep.length ? await db('projects').whereIn('id', keep).pluck('id') : [];
  await db.transaction(async (trx) => {
    await trx('intern_projects').where({ user_id: userId }).del();
    for (const pid of valid) await trx('intern_projects').insert({ user_id: userId, project_id: pid, created_at: nowSql() });
  });
  return valid;
}

function parseSlots(text) {
  try {
    const o = JSON.parse(text || '{}');
    return o && typeof o === 'object' ? o : {};
  } catch {
    return {};
  }
}

async function availability(userId, week) {
  const row = await db('intern_availability').where({ user_id: userId, week_start: week }).first();
  return row ? { ...row, slots: parseSlots(row.slots), planned_hours: Number(row.planned_hours), paused: Number(row.paused) === 1 } : null;
}

async function saveAvailability(userId, week, { slots, planned, paused, note }) {
  const clean = {};
  for (const [k] of DAYS) {
    const v = String((slots && slots[k]) || '').replace(/\s+/g, ' ').trim().slice(0, 40);
    if (v) clean[k] = v;
  }
  const hours = Math.max(0, Math.min(60, Math.round(Number(planned || 0) * 2) / 2)) || 0;
  const patch = { slots: JSON.stringify(clean), planned_hours: paused ? 0 : hours, paused: Boolean(paused), note: (note || '').slice(0, 500) || null, updated_at: nowSql() };
  const existing = await db('intern_availability').where({ user_id: userId, week_start: week }).first();
  if (existing) await db('intern_availability').where({ id: existing.id }).update(patch);
  else await db('intern_availability').insert({ user_id: userId, week_start: week, ...patch, created_at: nowSql() });
}

/** Minutes logged between two dates (inclusive). */
async function minutesBetween(userId, from, to) {
  const q = db('intern_hours').where({ user_id: userId });
  if (from) q.where('work_date', '>=', from);
  if (to) q.where('work_date', '<=', to);
  const r = await q.sum({ m: 'minutes' }).first();
  return Number((r && r.m) || 0);
}

/** "1 h 30 m" style. */
function hm(minutes) {
  const m = Math.round(Number(minutes) || 0);
  const h = Math.floor(m / 60);
  const r = m % 60;
  if (!h) return `${r} m`;
  return r ? `${h} h ${r} m` : `${h} h`;
}

/** Hours text like "1.5" or "1:30" → minutes, or null. */
function parseHours(v) {
  const s = String(v || '').trim();
  let m = null;
  const colon = s.match(/^(\d{1,2}):([0-5]\d)$/);
  if (colon) m = Number(colon[1]) * 60 + Number(colon[2]);
  else if (/^\d{1,2}(\.\d{1,2})?$/.test(s)) m = Math.round(Number(s) * 60);
  if (!m || m < 5 || m > MAX_MINUTES) return null;
  return m;
}

/** What managers see for one intern: this week, last week, the whole term. */
async function summary(user, today = todayIST()) {
  const wk = weekStart(today);
  const [thisWeek, lastWeek, term, avail, projects] = await Promise.all([
    minutesBetween(user.id, wk, addDays(wk, 6)),
    minutesBetween(user.id, addDays(wk, -7), addDays(wk, -1)),
    minutesBetween(user.id, day(user.intern_start), day(user.intern_end)),
    availability(user.id, wk),
    db('intern_projects as ip').join('projects as p', 'p.id', 'ip.project_id').join('clients as c', 'c.id', 'p.client_id')
      .where('ip.user_id', user.id).orderBy('p.name').select('p.id', 'p.name', 'p.status', 'c.name as client_name'),
  ]);
  return { thisWeek, lastWeek, term, avail, projects, state: termState(user, today), target: Number(user.intern_hours || 0) * 60 };
}

async function tell(userId, { title, body, url }) {
  const u = userId ? await db('users').where({ id: userId, is_active: true }).first() : null;
  if (!u) return false;
  rt.publish({ users: [u.id] }, 'team.notice', { title, body, url, tag: null });
  await sendMail({
    to: u.email, subject: title, heading: title,
    lines: [`Hi ${u.name.split(' ')[0]},`, ...String(body).split('\n')], button: url ? { label: 'Open in Haptags', url: `${config.baseUrl}${url}` } : undefined,
  }).catch(() => false);
  return true;
}

/** The mentor, or else the first active owner. */
async function mentorOf(intern) {
  if (intern.mentor_id) {
    const m = await db('users').where({ id: intern.mentor_id, is_active: true }).first();
    if (m) return m;
  }
  return db('users').where({ role: 'owner', is_active: true }).orderBy('id').first();
}

/** Switches off interns whose term has ended and tells their mentor. Returns how many. */
async function endExpired(today = todayIST()) {
  const due = await db('users').where({ role: 'staff', is_intern: true, is_active: true }).whereNotNull('intern_end').where('intern_end', '<', today);
  for (const u of due) {
    await db('users').where({ id: u.id }).update({ is_active: false, token_version: u.token_version + 1, updated_at: nowSql() });
    const mentor = await mentorOf(u);
    const total = await minutesBetween(u.id, day(u.intern_start), day(u.intern_end));
    if (mentor) {
      await tell(mentor.id, {
        title: `${u.name}’s internship has ended`,
        body: `${u.name}’s term ended on ${day(u.intern_end)}, so their Hub account was switched off. They logged ${hm(total)} in all.\nYou can restore access from the Team page if the internship is extended.`,
        url: `/team/interns/${u.id}`,
      });
    }
  }
  return due.length;
}

/**
 * Once a week (the first automation run on or after Monday 9 am IST): the mentor gets each intern's hours for
 * last week and their availability for this one, and an intern who hasn't said when they're free is reminded.
 */
async function weeklyDigest(now = new Date()) {
  const { getSettings, setSettings } = require('./settings');
  const ist = new Date(now.getTime() + 330 * 60000);
  const today = ist.toISOString().slice(0, 10);
  const wk = weekStart(today);
  if (today === wk && ist.getUTCHours() < 9) return 0;
  const s = await getSettings();
  if (s.intern_digest_week === wk) return 0;
  await setSettings({ intern_digest_week: wk });
  const interns = await db('users').where({ role: 'staff', is_intern: true, is_active: true });
  let sent = 0;
  for (const u of interns) {
    if (termState(u, today) !== 'active') continue;
    const last = await minutesBetween(u.id, addDays(wk, -7), addDays(wk, -1));
    const avail = await availability(u.id, wk);
    const mentor = await mentorOf(u);
    const free = !avail ? 'hasn’t shared availability for this week yet'
      : avail.paused ? `is taking this week off${avail.note ? ` (${avail.note})` : ''}`
        : `plans about ${avail.planned_hours} h this week${Object.keys(avail.slots).length ? `: ${DAYS.filter(([k]) => avail.slots[k]).map(([k, l]) => `${l} ${avail.slots[k]}`).join(', ')}` : ''}`;
    if (mentor) {
      await tell(mentor.id, {
        title: `Weekly check-in: ${u.name}`,
        body: `Last week ${u.name.split(' ')[0]} logged ${hm(last)} (target ${u.intern_hours} h).\nThis week they ${free}.\nA good time for a quick check-in.`,
        url: `/team/interns/${u.id}`,
      });
      sent += 1;
    }
    if (!avail) {
      await tell(u.id, { title: 'When are you free this week?', body: 'Please add your availability for this week, around your school timetable, so your mentor can plan with you.', url: '/team/interns' });
    }
  }
  return sent;
}

module.exports = {
  DAYS, isIntern, weekStart, termState, projectIds, setProjects, availability, saveAvailability, minutesBetween, hm, parseHours, summary, mentorOf,
  endExpired, weeklyDigest, day,
};
