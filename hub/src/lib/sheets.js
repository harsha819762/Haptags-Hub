'use strict';

// A client's projects, deliverables and daily updates as CSV, for their Google Sheet to pull with
// =IMPORTDATA("https://hub.haptags.com/sheets/<token>/updates.csv"). Google refreshes these about
// once an hour. Only what the client may see goes out: internal updates never do.
//
// Projects marked "daily updates" get a reminder to owners and admins in the evening (India time)
// when nothing was posted for the client that day.

const crypto = require('crypto');
const { db } = require('../db');
const { getSettings, setSettings } = require('./settings');
const { utcToIst, todayIST, istToUtc, addDays } = require('./util');

const FEEDS = ['projects', 'deliverables', 'updates'];
const OPEN = ['planning', 'in_progress', 'review', 'on_hold'];
const STATUS = { planning: 'Not started', in_progress: 'In progress', review: 'In review', on_hold: 'On hold', completed: 'Completed', cancelled: 'Cancelled' };
const TASK = { todo: 'To do', doing: 'In progress', review: 'In review', done: 'Done' };
const REMIND_HOUR = 18; // 6 pm India time

const day = (v) => (v ? String(v).slice(0, 10) : '');
const cell = (v) => {
  const s = v === null || v === undefined ? '' : String(v);
  return /[",\r\n]/.test(s) ? `"${s.replace(/"/g, '""')}"` : s;
};
const csv = (rows) => `${rows.map((r) => r.map(cell).join(',')).join('\r\n')}\r\n`;
const ist = (utc) => { const t = utcToIst(utc); return `${t.date} ${t.time}`; };
const newToken = () => crypto.randomBytes(16).toString('hex');
const daysBetween = (from, to) => Math.round((Date.parse(`${to}T00:00:00Z`) - Date.parse(`${from}T00:00:00Z`)) / 86400000);

/** The client a feed link belongs to, or null. */
async function clientForToken(token) {
  if (!/^[a-f0-9]{32}$/.test(String(token || ''))) return null;
  return db('clients').where({ sheet_token: token }).first();
}

async function feed(client, name) {
  const today = todayIST();
  const projects = await db('projects').where({ client_id: client.id }).whereNot('status', 'cancelled').orderBy('id');
  const ids = projects.map((p) => p.id);
  const pname = Object.fromEntries(projects.map((p) => [p.id, p.name]));
  if (name === 'projects') {
    const last = ids.length ? await db('project_updates').whereIn('project_id', ids).where({ client_visible: true }).select('project_id').max({ at: 'created_at' }).groupBy('project_id') : [];
    const lastAt = Object.fromEntries(last.map((r) => [r.project_id, r.at]));
    const tasks = ids.length ? await db('project_tasks').whereIn('project_id', ids).select('project_id', 'status') : [];
    return csv([
      ['Project', 'Status', 'Progress %', 'Deliverables done', 'Start date', 'Target date', 'Days left', 'Daily updates', 'Last update (IST)', 'Updated today'],
      ...projects.map((p) => {
        const mine = tasks.filter((t) => t.project_id === p.id);
        const at = lastAt[p.id] ? ist(lastAt[p.id]) : '';
        return [
          p.name, STATUS[p.status] || p.status, p.progress, `${mine.filter((t) => t.status === 'done').length} of ${mine.length}`,
          day(p.start_date), day(p.due_date), p.due_date && p.status !== 'completed' ? daysBetween(today, day(p.due_date)) : '',
          p.daily_updates ? 'Yes' : 'No', at, at.slice(0, 10) === today ? 'Yes' : 'No',
        ];
      }),
    ]);
  }
  if (name === 'deliverables') {
    const tasks = ids.length ? await db('project_tasks').whereIn('project_id', ids).orderBy('project_id').orderByRaw('CASE WHEN due_date IS NULL THEN 1 ELSE 0 END').orderBy('due_date').orderBy('id') : [];
    return csv([
      ['Project', 'Deliverable', 'Target date', 'Status', 'Late'],
      ...tasks.map((t) => [pname[t.project_id], t.title, day(t.due_date), TASK[t.status] || t.status, t.status !== 'done' && t.due_date && day(t.due_date) < today ? 'Yes' : '']),
    ]);
  }
  const updates = ids.length ? await db('project_updates as u').leftJoin('users as us', 'us.id', 'u.user_id').whereIn('u.project_id', ids).where('u.client_visible', true)
    .orderBy('u.created_at', 'desc').orderBy('u.id', 'desc').select('u.*', 'us.name as user_name') : [];
  return csv([
    ['Date (IST)', 'Project', 'Update', 'Posted by'],
    ...updates.map((u) => [ist(u.created_at), pname[u.project_id], u.body, u.user_name || 'Haptags']),
  ]);
}

/** Daily-update projects with nothing posted for the client today (India time). */
async function missingToday() {
  const today = todayIST();
  const from = istToUtc(today, '00:00');
  const to = istToUtc(addDays(today, 1), '00:00');
  const projects = await db('projects as p').join('clients as c', 'c.id', 'p.client_id').where('p.daily_updates', true).whereIn('p.status', OPEN)
    .where((w) => w.whereNull('p.start_date').orWhere('p.start_date', '<=', today)).select('p.id', 'p.name', 'c.name as client_name');
  const done = new Set(projects.length ? await db('project_updates').whereIn('project_id', projects.map((p) => p.id)).where({ client_visible: true })
    .where('created_at', '>=', from).where('created_at', '<', to).pluck('project_id') : []);
  return projects.filter((p) => !done.has(p.id));
}

/** Once a day after 6 pm IST: tells owners and admins which daily updates are missing. */
async function remindMissing({ now = new Date() } = {}) {
  const today = todayIST();
  const hour = new Date(now.getTime() + 5.5 * 3600 * 1000).getUTCHours();
  if (hour < REMIND_HOUR) return 0;
  const s = await getSettings();
  if (s.daily_update_reminded === today) return 0;
  await setSettings({ daily_update_reminded: today });
  const missing = await missingToday();
  if (!missing.length) return 0;
  const { notifyLeaders } = require('./team-notify');
  const list = missing.map((p) => `${p.name} (${p.client_name})`).join('; ');
  await notifyLeaders({
    title: `Daily update missing for ${missing.length} project${missing.length === 1 ? '' : 's'}`,
    body: `No update was posted for the client today on: ${list}. Post one from the project page; it goes to the client’s Google Sheet within the hour.`,
    url: missing.length === 1 ? `/team/projects/${missing[0].id}` : '/team/projects', tag: `daily-update-${today}`,
  });
  return missing.length;
}

module.exports = { FEEDS, newToken, clientForToken, feed, csv, missingToday, remindMissing };
