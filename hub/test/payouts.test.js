'use strict';

// Payouts and termination letters (owners and admins only): teammates' client assignments seeded from
// the employment agreements, the month's revenue (received, GST excluded) and payout, and the letter.

const os = require('os');
const path = require('path');
const fs = require('fs');
const crypto = require('crypto');
const test = require('node:test');
const assert = require('node:assert/strict');

const tmp = fs.mkdtempSync(path.join(os.tmpdir(), 'hub-payouts-'));
Object.assign(process.env, {
  SQLITE_FILE: path.join(tmp, 'test.sqlite'), GST_BACKUP_DIR: path.join(tmp, 'backups'), ADMIN_EMAIL: 'owner@test.local', ADMIN_PASSWORD: 'owner-password-1',
  LMS_API_URL: '', HOLIDAYS_ICS_URL: '', NODE_ENV: 'test', LMS_KEY_SHA256: crypto.createHash('sha256').update('k').digest('hex'),
});
delete process.env.ENABLE_ADMIN;

const { db, migrate } = require('../src/db');
const { ensureOwner } = require('../src/lib/bootstrap');
const { hashPassword } = require('../src/lib/auth');
const { monthView, fixedFor } = require('../src/lib/payouts');

let server;
let base;
const NOW = '2026-11-01 00:00:00';

class Browser {
  constructor() { this.cookies = {}; }
  header() { return Object.entries(this.cookies).map(([k, v]) => `${k}=${v}`).join('; '); }
  store(res) { for (const c of res.headers.getSetCookie()) { const [pair] = c.split(';'); const i = pair.indexOf('='); this.cookies[pair.slice(0, i)] = pair.slice(i + 1); } }
  async get(p) {
    const res = await fetch(base + p, { headers: { cookie: this.header() }, redirect: 'manual' });
    this.store(res);
    const buf = Buffer.from(await res.arrayBuffer());
    const text = buf.toString();
    const m = text.match(/name="csrf-token" content="([^"]+)"/);
    if (m) this.csrf = m[1];
    return { status: res.status, text, buf, type: res.headers.get('content-type'), location: res.headers.get('location') };
  }
  async post(p, data = {}) {
    const params = new URLSearchParams({ _csrf: this.csrf, ...data });
    const res = await fetch(base + p, { method: 'POST', headers: { cookie: this.header(), 'content-type': 'application/x-www-form-urlencoded' }, body: params.toString(), redirect: 'manual' });
    this.store(res);
    return { status: res.status, text: await res.text(), location: res.headers.get('location') };
  }
  async login(email, password) { await this.get('/login'); return this.post('/login', { email, password }); }
}

async function signIn(email, password) { const b = new Browser(); await b.login(email, password); await b.get('/'); return b; }

const world = {};

test.before(async () => {
  // As live: the two teammates and their clients exist before the payouts migration runs.
  await migrate();
  await ensureOwner();
  const hash = await hashPassword('staff-password-1');
  const mk = async (name, email) => (await db('users').insert({ name, email, role: 'staff', password_hash: hash, is_active: true, token_version: 1, created_at: '2026-11-10 09:00:00', updated_at: NOW }))[0];
  world.parda = await mk('S. Pardasai Narasimha', 'parda@test.local');
  world.sai = await mk('Sai Shyam', 'sai@test.local');
  const client = async (name) => (await db('clients').insert({ name, segment: 'business', status: 'active', state: 'Karnataka', country: 'India', created_at: NOW, updated_at: NOW }))[0];
  world.citadel = await client('Citadel Properties LLP');
  world.knbr = await client('KNBR Interiors');
  world.newco = await client('Newco Builders');
  await db('employee_assignments').del();
  await require('../src/migrations/036_employee_payouts').up(db);
  const app = require('../src/app');
  await new Promise((resolve) => { server = app.listen(0, resolve); });
  base = `http://127.0.0.1:${server.address().port}`;
});

test.after(async () => { server.closeAllConnections(); server.close(); await db.destroy(); fs.rmSync(tmp, { recursive: true, force: true }); });

test('the agreements are set up: each is on their client at ₹5,000 a month', async () => {
  const rows = await db('employee_assignments').orderBy('id');
  assert.deepEqual(rows.map((r) => [r.user_id, r.client_id, r.kind, Number(r.fixed_monthly), Number(r.share_pct), String(r.start_date).slice(0, 10)]), [
    [world.parda, world.citadel, 'assigned', 500000, 30, '2026-11-19'],
    [world.sai, world.knbr, 'assigned', 500000, 30, '2026-11-10'],
  ]);
  // Running it again adds nothing.
  await require('../src/migrations/036_employee_payouts').up(db);
  assert.equal(Number((await db('employee_assignments').count({ n: '*' }).first()).n), 2);
});

test('the fixed payout is pro rata for a part month', () => {
  assert.deepEqual(fixedFor({ fixed_monthly: 500000, start_date: '2026-11-19', end_date: null }, '2026-11'), { amount: 200000, days: 12, of: 30 });
  assert.deepEqual(fixedFor({ fixed_monthly: 500000, start_date: '2026-11-19', end_date: null }, '2026-12'), { amount: 500000, days: 31, of: 31 });
  assert.equal(fixedFor({ fixed_monthly: 500000, start_date: '2026-11-19', end_date: '2026-11-30' }, '2026-12').amount, 0);
});

test('revenue is what clients paid, GST taken out, and a brought-in client earns 30%', async () => {
  // Citadel paid ₹59,000 (₹50,000 + 18% GST) on the older Invoices screen in December.
  const [inv] = await db('invoices').insert({
    client_id: world.citadel, number: 'HT/26-27/9001', issue_date: '2026-12-01', due_date: '2026-12-08', status: 'paid', tax_mode: 'intra', gst_rate: 18,
    subtotal: 5000000, discount: 0, cgst: 450000, sgst: 450000, igst: 0, total: 5900000, amount_paid: 5900000, public_token: 'tok-citadel', created_at: NOW, updated_at: NOW,
  });
  await db('payments').insert({ invoice_id: inv, client_id: world.citadel, amount: 5900000, tds: 0, method: 'upi', status: 'confirmed', paid_on: '2026-12-05', created_at: NOW });
  // Parda brought in Newco, which paid ₹11,800 on a Billing receipt (₹10,000 + 18%).
  await db('employee_assignments').insert({ user_id: world.parda, client_id: world.newco, kind: 'brought', fixed_monthly: 0, share_pct: 30, start_date: '2026-12-01', created_at: NOW, updated_at: NOW });
  await db('billing_docs').insert({ client_id: world.newco, type: 'receipt', number: 'RC/26-27/9001', issue_date: '2026-12-10', bill_name: 'Newco Builders', items: '[]', gst_rate: 18, discount: 0, total: 1180000, status: 'paid', created_at: NOW });

  const { people, totals } = await monthView('2026-12');
  const parda = people.find((p) => p.id === world.parda);
  assert.deepEqual([parda.assignedRevenue, parda.broughtRevenue, parda.fixed, parda.share, parda.payout], [5000000, 1000000, 500000, 300000, 800000]);
  assert.equal(totals.payout, 800000 + 500000, 'Sai Shyam’s fixed ₹5,000 too');
  // November: Parda started on the 19th, so 12 of 30 days.
  assert.equal((await monthView('2026-11')).people.find((p) => p.id === world.parda).payout, 200000);
});

test('Payouts and Termination letters are for owners and admins only', async () => {
  const owner = await signIn('owner@test.local', 'owner-password-1');
  const home = (await owner.get('/team')).text;
  assert.match(home, /href="\/team\/payouts"/);
  assert.match(home, /href="\/team\/terminations"/);
  const page = (await owner.get('/team/payouts?month=2026-12')).text;
  assert.match(page, /S\. Pardasai Narasimha/);
  assert.match(page, /Citadel Properties LLP/);
  assert.match(page, /30% of net revenue/);
  assert.match(page, /8,000/);

  const staff = await signIn('sai@test.local', 'staff-password-1');
  assert.doesNotMatch((await staff.get('/team')).text, /team\/payouts|team\/terminations/);
  for (const p of ['/team/payouts', '/team/terminations', '/team/terminations/new']) assert.equal((await staff.get(p)).status, 403, p);
});

test('a termination letter is drafted, checked, issued with a number, and downloads as a PDF', async () => {
  const owner = await signIn('owner@test.local', 'owner-password-1');
  await owner.get('/team/terminations/new');
  // Misconduct needs the reason written in.
  let r = await owner.post('/team/terminations', { user_id: String(world.parda), employee_name: 'S. Pardasai Narasimha', reason: 'misconduct', letter_date: '2026-12-20', last_working_day: '2026-12-20' });
  assert.equal(r.status, 422);
  assert.match(r.text, /what the misconduct was/);
  r = await owner.post('/team/terminations', {
    user_id: String(world.parda), employee_name: 'S. Pardasai Narasimha', designation: 'Business Development Executive', joined_on: '2026-11-19', agreement_date: '2026-11-19',
    reason: 'probation', letter_date: '2026-12-20', last_working_day: '2026-12-27',
  });
  assert.equal(r.status, 302);
  const id = Number(r.location.split('/').pop());
  let l = await db('termination_letters').where({ id }).first();
  assert.deepEqual([l.status, l.number], ['draft', null]);
  const draftPdf = await owner.get(`/team/terminations/${id}/pdf`);
  assert.match(draftPdf.type, /pdf/);
  assert.equal(draftPdf.buf.subarray(0, 4).toString(), '%PDF');

  await owner.get(`/team/terminations/${id}`);
  await owner.post(`/team/terminations/${id}/issue`);
  l = await db('termination_letters').where({ id }).first();
  assert.deepEqual([l.status, l.number], ['issued', 'TL/26-27/0001']);
  assert.ok(l.signatory_name);
  // Issued letters can't be edited or deleted.
  assert.equal((await owner.get(`/team/terminations/${id}/edit`)).status, 404);
  await owner.post(`/team/terminations/${id}/delete`);
  assert.ok(await db('termination_letters').where({ id }).first());
  const list = (await owner.get('/team/terminations')).text;
  assert.match(list, /TL\/26-27\/0001/);
  assert.match(list, /during probation/);

  const content = await require('../src/lib/terminations').letterContent(l);
  assert.match(content.intro[0], /clause 6\.1 .*dated 19 Nov 2026.*27 Dec 2026/);
  assert.ok(content.terms.some((t) => /3 months after your last working day/.test(t.text)));
  assert.ok(content.terms.some((t) => /12 months/.test(t.text)));
});
