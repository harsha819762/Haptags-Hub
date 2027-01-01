'use strict';

// Interns: added from the Team page, see only the projects they are given, log hours and weekly availability,
// and lose access when the term ends. The mentor gets a weekly check-in.

const os = require('os');
const path = require('path');
const fs = require('fs');
const crypto = require('crypto');
const test = require('node:test');
const assert = require('node:assert/strict');

const tmp = fs.mkdtempSync(path.join(os.tmpdir(), 'hub-interns-'));
Object.assign(process.env, {
  SQLITE_FILE: path.join(tmp, 'test.sqlite'), GST_BACKUP_DIR: path.join(tmp, 'backups'), ADMIN_EMAIL: 'owner@test.local', ADMIN_PASSWORD: 'owner-password-1',
  LMS_API_URL: '', HOLIDAYS_ICS_URL: '', NODE_ENV: 'test', LMS_KEY_SHA256: crypto.createHash('sha256').update('k').digest('hex'),
});
delete process.env.ENABLE_ADMIN;

const { db, migrate } = require('../src/db');
const { ensureOwner } = require('../src/lib/bootstrap');
const { hashPassword } = require('../src/lib/auth');
const { todayIST, addDays } = require('../src/lib/util');
const I = require('../src/lib/interns');

let server;
let base;
const NOW = '2026-12-31 09:00:00';

class Browser {
  constructor() { this.cookies = {}; }
  header() { return Object.entries(this.cookies).map(([k, v]) => `${k}=${v}`).join('; '); }
  store(res) { for (const c of res.headers.getSetCookie()) { const [pair] = c.split(';'); const i = pair.indexOf('='); this.cookies[pair.slice(0, i)] = pair.slice(i + 1); } }
  async get(p) {
    const res = await fetch(base + p, { headers: { cookie: this.header() }, redirect: 'manual' });
    this.store(res);
    const text = await res.text();
    const m = text.match(/name="csrf-token" content="([^"]+)"/);
    if (m) this.csrf = m[1];
    return { status: res.status, text, location: res.headers.get('location') };
  }
  async post(p, data = {}) {
    const params = new URLSearchParams({ _csrf: this.csrf });
    for (const [k, v] of Object.entries(data)) [].concat(v).forEach((x) => params.append(k, x));
    const res = await fetch(base + p, { method: 'POST', headers: { cookie: this.header(), 'content-type': 'application/x-www-form-urlencoded' }, body: params.toString(), redirect: 'manual' });
    this.store(res);
    return { status: res.status, text: await res.text(), location: res.headers.get('location') };
  }
  async login(email, password) { await this.get('/login'); return this.post('/login', { email, password }); }
}

async function signIn(email, password) { const b = new Browser(); await b.login(email, password); await b.get('/team'); return b; }
const flashOf = async (b, url) => (await b.get(url)).text;

const world = {};

test.before(async () => {
  await migrate();
  await ensureOwner();
  world.owner = await db('users').where({ email: 'owner@test.local' }).first();
  const client = async (name) => (await db('clients').insert({ name, segment: 'business', status: 'active', state: 'Karnataka', country: 'India', created_at: NOW, updated_at: NOW }))[0];
  world.acme = await client('Acme Studio');
  world.secret = await client('Secret Corp');
  const project = async (cid, name) => (await db('projects').insert({ client_id: cid, name, status: 'in_progress', progress: 0, budget: 0, created_at: NOW, updated_at: NOW }))[0];
  world.pGiven = await project(world.acme, 'Acme marketing');
  world.pHidden = await project(world.secret, 'Secret launch');
  world.tGiven = (await db('project_tasks').insert({ project_id: world.pGiven, title: 'Draft outreach emails', status: 'todo', priority: 'normal', due_date: todayIST(), created_at: NOW, updated_at: NOW }))[0];
  world.tHidden = (await db('project_tasks').insert({ project_id: world.pHidden, title: 'Launch the secret thing', status: 'todo', priority: 'normal', due_date: todayIST(), created_at: NOW, updated_at: NOW }))[0];
  await db('users').insert({ name: 'Sam Staff', email: 'sam@test.local', role: 'staff', password_hash: await hashPassword('staff-password-1'), is_active: true, token_version: 1, created_at: NOW, updated_at: NOW });
  const app = require('../src/app');
  await new Promise((resolve) => { server = app.listen(0, resolve); });
  base = `http://127.0.0.1:${server.address().port}`;
});

test.after(async () => { server.closeAllConnections(); server.close(); await db.destroy(); fs.rmSync(tmp, { recursive: true, force: true }); });

test('the owner adds an intern from the Team page: 3-month term, 6 h a week, the owner as mentor', async () => {
  const owner = await signIn('owner@test.local', 'owner-password-1');
  const r = await owner.post('/team/people', { name: 'Abhiram Mallela', email: 'abhiram@test.local', password: 'intern-password-1', role: 'intern', job_title: 'Business Operations Intern', intern_start: todayIST(), intern_end: addDays(todayIST(), 90), intern_hours: '6' });
  assert.equal(r.status, 302);
  const u = await db('users').where({ email: 'abhiram@test.local' }).first();
  assert.equal(u.role, 'staff');
  assert.equal(Number(u.is_intern), 1);
  assert.equal(u.intern_hours, 6);
  assert.equal(u.mentor_id, world.owner.id);
  assert.equal(u.permissions, null);
  world.intern = u;
  const people = await owner.get('/team/people');
  assert.match(people.text, /Hours, availability &amp; projects/);
  // Give one project.
  await owner.post(`/team/interns/${u.id}`, { action: 'projects', project_ids: [String(world.pGiven)] });
  assert.deepEqual(await I.projectIds(u.id), [world.pGiven]);
  const page = await owner.get(`/team/interns/${u.id}`);
  assert.equal(page.status, 200);
  assert.match(page.text, /Projects they can see/);
  const list = await owner.get('/team/interns');
  assert.match(list.text, /Abhiram Mallela/);
});

test('an intern only sees their own projects, never clients, billing, sales or leave', async () => {
  const b = await signIn('abhiram@test.local', 'intern-password-1');
  const home = await b.get('/team');
  assert.equal(home.status, 302);
  assert.equal(home.location, '/team/interns');
  const week = await b.get('/team/interns');
  assert.equal(week.status, 200);
  assert.match(week.text, /When I’m free/);
  assert.doesNotMatch(week.text, /href="\/team\/clients"/);

  const projects = await b.get('/team/projects');
  assert.match(projects.text, /Acme marketing/);
  assert.doesNotMatch(projects.text, /Secret launch/);
  assert.doesNotMatch((await b.get('/team/projects?view=board')).text, /Secret launch/);
  assert.equal((await b.get(`/team/projects/${world.pGiven}`)).status, 200);
  assert.equal((await b.get(`/team/projects/${world.pHidden}`)).status, 404);
  assert.equal((await b.get(`/team/tasks/${world.tGiven}`)).status, 200);
  assert.equal((await b.get(`/team/tasks/${world.tHidden}`)).status, 404);
  assert.equal((await b.post(`/team/tasks/${world.tHidden}/status`, { status: 'done' })).status, 404);

  for (const p of ['/team/clients', `/team/clients/${world.acme}`, '/team/billing', '/team/gst', '/team/finance', '/team/sales', '/team/leave', '/team/support', '/team/payouts']) {
    assert.equal((await b.get(p)).status, 403, p);
  }
  assert.equal((await b.post(`/team/projects/${world.pGiven}/status`, { status: 'completed' })).status, 403);
  assert.equal((await b.post(`/team/interns/${world.intern.id}`, { action: 'projects', project_ids: [String(world.pHidden)] })).status, 403);

  // The calendar shows their project's task, not the hidden one.
  const cal = await b.get('/team/calendar');
  assert.equal(cal.status, 200);
  assert.match(cal.text, /Draft outreach emails/);
  assert.doesNotMatch(cal.text, /Launch the secret thing/);

  // Their project notes stay internal.
  await b.post(`/team/projects/${world.pGiven}/updates`, { body: 'Researched 10 leads in California' });
  const upd = await db('project_updates').where({ project_id: world.pGiven }).orderBy('id', 'desc').first();
  assert.equal(Boolean(Number(upd.client_visible)), false);
  // They can still move their own task.
  await b.post(`/team/tasks/${world.tGiven}/status`, { status: 'doing' });
  assert.equal((await db('project_tasks').where({ id: world.tGiven }).first()).status, 'doing');
});

test('an intern shares availability and logs hours; mistakes are caught', async () => {
  const b = await signIn('abhiram@test.local', 'intern-password-1');
  await b.get('/team/interns');
  await b.post('/team/interns/availability', { week: 'this', slot_mon: '4–6 pm', slot_wed: '5–7 pm', planned_hours: '5', note: 'Debate on Friday' });
  const a = await I.availability(world.intern.id, I.weekStart());
  assert.equal(a.slots.mon, '4–6 pm');
  assert.equal(a.planned_hours, 5);
  assert.equal(a.paused, false);
  await b.post('/team/interns/availability', { week: 'next', paused: '1', note: 'Exams' });
  const n = await I.availability(world.intern.id, addDays(I.weekStart(), 7));
  assert.equal(n.paused, true);
  assert.equal(n.planned_hours, 0);

  await b.post('/team/interns/hours', { work_date: todayIST(), hours: '1:30', project_id: String(world.pGiven), summary: 'Drafted outreach emails' });
  await b.post('/team/interns/hours', { work_date: todayIST(), hours: '2', summary: 'CRM training' });
  assert.equal(await I.minutesBetween(world.intern.id, todayIST(), todayIST()), 210);
  for (const bad of [
    { work_date: addDays(todayIST(), 1), hours: '1', summary: 'future' },
    { work_date: todayIST(), hours: '13', summary: 'too long' },
    { work_date: todayIST(), hours: 'abc', summary: 'nonsense' },
    { work_date: todayIST(), hours: '1', summary: '' },
    { work_date: todayIST(), hours: '1', summary: 'not my project', project_id: String(world.pHidden) },
    { work_date: addDays(todayIST(), -40), hours: '1', summary: 'too old' },
  ]) await b.post('/team/interns/hours', bad);
  assert.equal(Number((await db('intern_hours').where({ user_id: world.intern.id }).count({ n: '*' }).first()).n), 2);
  const page = await flashOf(b, '/team/interns');
  assert.match(page, /3 h 30 m/);
  // They can remove their own entry.
  const row = await db('intern_hours').where({ user_id: world.intern.id }).orderBy('id', 'desc').first();
  await b.post(`/team/interns/hours/${row.id}/delete`);
  assert.equal(await I.minutesBetween(world.intern.id, todayIST(), todayIST()), 90);
});

test('other staff cannot see or manage interns, and interns get no extra access', async () => {
  const sam = await signIn('sam@test.local', 'staff-password-1');
  assert.equal((await sam.get('/team/interns')).status, 403);
  assert.equal((await sam.get(`/team/interns/${world.intern.id}`)).status, 403);
  const owner = await signIn('owner@test.local', 'owner-password-1');
  await owner.post(`/team/people/${world.intern.id}`, { action: 'access', perms: 'billing' });
  assert.equal((await db('users').where({ id: world.intern.id }).first()).permissions, null);
  assert.equal(require('../src/lib/permissions').can({ ...world.intern, permissions: '["billing"]' }, 'billing'), false);
});

test('the mentor gets one weekly check-in on Monday morning', async () => {
  await db('settings').where({ key: 'intern_digest_week' }).del();
  await require('../src/lib/settings').setSettings({ intern_digest_week: '' });
  // Monday 4 Jan 2027, 8 am IST: too early. 10 am IST: sends once.
  await db('users').where({ id: world.intern.id }).update({ intern_start: '2026-12-01', intern_end: '2027-03-31' });
  assert.equal(await I.weeklyDigest(new Date('2027-01-04T02:30:00Z')), 0);
  assert.equal(await I.weeklyDigest(new Date('2027-01-04T04:30:00Z')), 1);
  assert.equal(await I.weeklyDigest(new Date('2027-01-04T05:30:00Z')), 0);
});

test('the account switches off when the term ends, and extending it brings it back', async () => {
  const b = await signIn('abhiram@test.local', 'intern-password-1');
  assert.equal((await b.get('/team/interns')).status, 200);
  await db('users').where({ id: world.intern.id }).update({ intern_end: addDays(todayIST(), -1) });
  // Signed out at once, even before the hourly automation runs.
  assert.equal((await b.get('/team/interns')).status, 302);
  assert.equal(await I.endExpired(), 1);
  const u = await db('users').where({ id: world.intern.id }).first();
  assert.equal(Boolean(Number(u.is_active)), false);
  const owner = await signIn('owner@test.local', 'owner-password-1');
  await owner.post(`/team/interns/${u.id}`, { action: 'term', intern_start: '2026-12-01', intern_end: addDays(todayIST(), 30), intern_hours: '6', mentor_id: String(world.owner.id) });
  assert.equal(Boolean(Number((await db('users').where({ id: u.id }).first()).is_active)), true);
  const again = await signIn('abhiram@test.local', 'intern-password-1');
  assert.equal((await again.get('/team/interns')).status, 200);
});

test('making an intern an admin clears the intern limits', async () => {
  const owner = await signIn('owner@test.local', 'owner-password-1');
  await owner.post(`/team/people/${world.intern.id}`, { action: 'role', role: 'staff' });
  assert.equal(Number((await db('users').where({ id: world.intern.id }).first()).is_intern), 0);
  await owner.post(`/team/people/${world.intern.id}`, { action: 'role', role: 'intern' });
  assert.equal(Number((await db('users').where({ id: world.intern.id }).first()).is_intern), 1);
});
