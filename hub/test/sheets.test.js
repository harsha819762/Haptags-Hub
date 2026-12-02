'use strict';

// A client's Google Sheet pulls their projects, deliverables and daily updates from secret CSV links;
// Shankom AI is set up with both projects; a missing daily update is flagged in the evening.

const os = require('os');
const path = require('path');
const fs = require('fs');
const crypto = require('crypto');
const test = require('node:test');
const assert = require('node:assert/strict');

const tmp = fs.mkdtempSync(path.join(os.tmpdir(), 'hub-sheets-'));
Object.assign(process.env, {
  SQLITE_FILE: path.join(tmp, 'test.sqlite'), GST_BACKUP_DIR: path.join(tmp, 'backups'), ADMIN_EMAIL: 'owner@test.local', ADMIN_PASSWORD: 'owner-password-1',
  LMS_API_URL: '', HOLIDAYS_ICS_URL: '', NODE_ENV: 'test', LMS_KEY_SHA256: crypto.createHash('sha256').update('k').digest('hex'),
});
delete process.env.ENABLE_ADMIN;

const { db, migrate } = require('../src/db');
const { ensureOwner } = require('../src/lib/bootstrap');
const { getSettings } = require('../src/lib/settings');
const S = require('../src/lib/sheets');
const { nowSql, todayIST } = require('../src/lib/util');

let server;
let base;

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
    return { status: res.status, text, type: res.headers.get('content-type'), location: res.headers.get('location') };
  }
  async post(p, data = {}) {
    const params = new URLSearchParams();
    for (const [k, v] of Object.entries({ _csrf: this.csrf, ...data })) (Array.isArray(v) ? v : [v]).forEach((x) => params.append(k, x));
    const res = await fetch(base + p, { method: 'POST', headers: { cookie: this.header(), 'content-type': 'application/x-www-form-urlencoded' }, body: params.toString(), redirect: 'manual' });
    this.store(res);
    return { status: res.status, text: await res.text(), location: res.headers.get('location') };
  }
  async login(email, password) { await this.get('/login'); return this.post('/login', { email, password }); }
}

const world = {};

test.before(async () => {
  await migrate();
  await getSettings();
  await ensureOwner();
  const app = require('../src/app');
  await new Promise((resolve) => { server = app.listen(0, resolve); });
  base = `http://127.0.0.1:${server.address().port}`;
  world.client = await db('clients').whereRaw('LOWER(name) LIKE ?', ['%shankom%']).first();
});

test.after(async () => { server.closeAllConnections(); server.close(); await db.destroy(); fs.rmSync(tmp, { recursive: true, force: true }); });

test('Shankom AI is set up: two daily-update projects with their deliverables and the client’s sheet', async () => {
  const c = world.client;
  assert.equal(c.name, 'Shankom AI Technologies Private Limited');
  assert.equal(c.contact_name, 'Nikhil Kumar');
  assert.match(c.sheet_url, /1ize6jwhFGJUgurcPCY5rBHO95-gFKb9YaJNThn2N530/);
  assert.match(c.sheet_token, /^[a-f0-9]{32}$/);
  const projects = await db('projects').where({ client_id: c.id }).orderBy('id');
  assert.deepEqual(projects.map((p) => [String(p.start_date).slice(0, 10), String(p.due_date).slice(0, 10), Boolean(p.daily_updates)]), [
    ['2026-12-02', '2027-01-15', true], ['2026-12-02', '2026-12-31', true],
  ]);
  assert.match(projects[0].name, /monday\.com/);
  assert.match(projects[1].name, /HubSpot/);
  // 039: the monday.com project follows the team's day-by-day plan: 31 working days, D1 on 2 Dec to D31 on 15 Jan.
  const plan = await db('project_tasks').where({ project_id: projects[0].id }).orderBy('due_date');
  assert.equal(plan.length, 31);
  assert.deepEqual([plan[0].title, String(plan[0].due_date).slice(0, 10), plan[0].priority], ['D1 · Planning & scope', '2026-12-02', 'high']);
  assert.match(plan[0].description, /MVP feature freeze[\s\S]*Client checkpoint: Signed-off MVP scope sheet[\s\S]*Owner: Lead/);
  assert.deepEqual([plan[30].title, String(plan[30].due_date).slice(0, 10)], ['D31 · Fixes, docs & handover', '2027-01-15']);
  assert.ok(!plan.some((t) => /2026-12-25|2027-01-01/.test(String(t.due_date))), 'no tasks on the two buffer days');
  await require('../src/migrations/039_shankom_monday_plan').up(db);
  assert.equal(Number((await db('project_tasks').where({ project_id: projects[0].id }).count({ n: '*' }).first()).n), 31, 'running it again adds nothing');
  // 040: the CRM follows its own plan: 21 working days, D1 on 2 Dec to D21 on 31 Dec, with the notes kept.
  const crm = await db('project_tasks').where({ project_id: projects[1].id }).orderBy('due_date');
  assert.equal(crm.length, 21);
  assert.deepEqual([crm[0].title, String(crm[0].due_date).slice(0, 10)], ['D1 · Scope & architecture', '2026-12-02']);
  assert.deepEqual([crm[20].title, String(crm[20].due_date).slice(0, 10), crm[20].priority], ['D21 · Deploy, UAT & handover', '2026-12-31', 'high']);
  assert.match(crm.find((t) => t.title.startsWith('D11 ·')).description, /Note: DLT approval can take 1–2 weeks/);
  assert.ok(!crm.some((t) => /2026-12-25/.test(String(t.due_date))), 'no task on the buffer day');
  await require('../src/migrations/040_shankom_crm_plan').up(db);
  assert.equal(Number((await db('project_tasks').where({ project_id: projects[1].id }).count({ n: '*' }).first()).n), 21, 'running it again adds nothing');
  world.projects = projects;
  // Running it again adds nothing.
  await require('../src/migrations/038_client_sheets_shankom').up(db);
  assert.equal(Number((await db('projects').where({ client_id: c.id }).count({ n: '*' }).first()).n), 2);
});

test('the sheet links give projects, deliverables and client updates as CSV, never internal notes', async () => {
  const [monday] = world.projects;
  const owner = await db('users').where({ role: 'owner' }).first();
  await db('project_updates').insert([
    { project_id: monday.id, user_id: owner.id, body: 'Wireframes for boards, "items" and views shared, please review', client_visible: true, created_at: nowSql() },
    { project_id: monday.id, user_id: owner.id, body: 'INTERNAL: budget is tight', client_visible: false, created_at: nowSql() },
  ]);
  const t = world.client.sheet_token;
  const updates = await fetch(`${base}/sheets/${t}/updates.csv`);
  assert.equal(updates.status, 200);
  assert.match(updates.headers.get('content-type'), /text\/csv/);
  const body = await updates.text();
  assert.match(body, /^Date \(IST\),Project,Update,Posted by\r\n/);
  assert.match(body, /"Wireframes for boards, ""items"" and views shared, please review"/);
  assert.doesNotMatch(body, /INTERNAL/);
  const projects = await (await fetch(`${base}/sheets/${t}/projects.csv`)).text();
  assert.match(projects, /Work management platform \(like monday\.com\),Not started,0,0 of 31,2026-12-02,2027-01-15,/);
  assert.match(projects, /,Yes,\d{4}-\d{2}-\d{2} \d{2}:\d{2},Yes\r\n/, 'updated today');
  const deliverables = await (await fetch(`${base}/sheets/${t}/deliverables.csv`)).text();
  assert.match(deliverables, /D1 · Planning & scope,2026-12-02,To do/);
  assert.match(deliverables, /CRM tool \(like HubSpot\),D1 · Scope & architecture,2026-12-02,To do/, 'the CRM keeps its own deliverables');
  assert.equal(deliverables.trim().split('\r\n').length, 1 + 31 + 21);
  for (const p of [`/sheets/${'0'.repeat(32)}/updates.csv`, `/sheets/${t}/secrets.csv`, '/sheets/abc/updates.csv']) assert.equal((await fetch(base + p)).status, 404, p);
});

test('the client page shows the sheet formulas; new links cut off the old ones', async () => {
  const b = new Browser();
  await b.login('owner@test.local', 'owner-password-1');
  const page = (await b.get(`/team/clients/${world.client.id}`)).text;
  assert.match(page, /Google Sheet &amp; daily updates/);
  assert.match(page, new RegExp(`=IMPORTDATA\\(&#34;http://localhost:\\d+/sheets/${world.client.sheet_token}/updates\\.csv&#34;\\)|=IMPORTDATA\\(&quot;.*/sheets/${world.client.sheet_token}/updates\\.csv`));
  const old = world.client.sheet_token;
  await b.post(`/team/clients/${world.client.id}/sheet`, { sheet_url: world.client.sheet_url, daily: [String(world.projects[0].id)], new_links: '1' });
  const after = await db('clients').where({ id: world.client.id }).first();
  assert.notEqual(after.sheet_token, old);
  assert.equal((await fetch(`${base}/sheets/${old}/updates.csv`)).status, 404);
  assert.equal(Boolean((await db('projects').where({ id: world.projects[1].id }).first()).daily_updates), false, 'unticked');
  await b.post(`/team/clients/${world.client.id}/sheet`, { sheet_url: 'https://evil.example/x', daily: [String(world.projects[0].id), String(world.projects[1].id)] });
  assert.equal((await db('clients').where({ id: world.client.id }).first()).sheet_url, world.client.sheet_url, 'only Google Sheets links');
  await b.post(`/team/clients/${world.client.id}/sheet`, { sheet_url: world.client.sheet_url, daily: [String(world.projects[0].id), String(world.projects[1].id)] });
  assert.equal(Boolean((await db('projects').where({ id: world.projects[1].id }).first()).daily_updates), true);
});

test('after 6 pm IST, owners hear once a day which daily updates are missing', async () => {
  // The monday.com project has today's update; the CRM doesn't.
  const missing = await S.missingToday();
  assert.deepEqual(missing.map((p) => p.id), [world.projects[1].id]);
  const at = (hh) => new Date(Date.parse(`${todayIST()}T${hh}:00:00+05:30`));
  assert.equal(await S.remindMissing({ now: at('17') }), 0, 'not before 6 pm');
  assert.equal(await S.remindMissing({ now: at('19') }), 1);
  assert.equal(await S.remindMissing({ now: at('20') }), 0, 'once a day');
});

test('Nikhil opens a project from his dashboard and sees the plan week by week', async () => {
  const { inviteUser } = require('../src/lib/invites');
  const { hashPassword } = require('../src/lib/auth');
  const owner = await db('users').where({ role: 'owner' }).first();
  const r = await inviteUser({ name: 'Nikhil Kumar', email: 'nikhil@shankom.test', role: 'client', clientId: world.client.id, invitedBy: owner, send: false, allProjects: true });
  await db('users').where({ id: r.id }).update({ password_hash: await hashPassword('client-password-1'), invite_token_hash: null });
  const b = new Browser();
  await b.login('nikhil@shankom.test', 'client-password-1');
  const home = (await b.get('/portal')).text;
  assert.match(home, new RegExp(`href="/portal/projects/${world.projects[0].id}"`));
  assert.match(home, new RegExp(`<body data-rt="user" data-uid="${r.id}">`), 'live calls and messages reach the client portal');
  const team = new Browser();
  await team.login('owner@test.local', 'owner-password-1');
  assert.match((await team.get('/team')).text, /<body data-rt="user" data-uid="\d+">/, 'and the Team pages');
  const page = await b.get(`/portal/projects/${world.projects[0].id}`);
  assert.equal(page.status, 200);
  assert.match(page.text, /Week 1 · 2 Dec – 4 Dec/);
  assert.match(page.text, /D1 · Planning &amp; scope/);
  assert.match(page.text, /Client checkpoint: Signed-off MVP scope sheet/);
  assert.match(page.text, /Wireframes for boards/, 'the client update');
  assert.doesNotMatch(page.text, /INTERNAL/);
  assert.match(page.text, /Week 7 · 11 Jan – 15 Jan/);
});
