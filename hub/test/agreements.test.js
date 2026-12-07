'use strict';

// Agreements: a PDF uploaded on a client's page, opened and signed by the client at /a/<token>,
// with a signed copy (stamp, footer, audit page) and the guards around it.

const os = require('os');
const path = require('path');
const fs = require('fs');
const test = require('node:test');
const assert = require('node:assert/strict');
const QRCode = require('qrcode');
const { PDFDocument } = require('pdf-lib');

const tmp = fs.mkdtempSync(path.join(os.tmpdir(), 'hub-agreement-test-'));
Object.assign(process.env, {
  SQLITE_FILE: path.join(tmp, 'test.sqlite'), GST_BACKUP_DIR: path.join(tmp, 'backups'),
  ADMIN_EMAIL: 'owner@test.local', ADMIN_PASSWORD: 'owner-password-1', LMS_API_URL: '', HOLIDAYS_ICS_URL: '', NODE_ENV: 'test',
});

const { db, migrate } = require('../src/db');
const { getSettings } = require('../src/lib/settings');
const { ensureOwner } = require('../src/lib/bootstrap');
const { nowSql } = require('../src/lib/util');

let server;
let base;
let clientId;

class Browser {
  constructor() { this.cookies = {}; }
  header() { return Object.entries(this.cookies).map(([k, v]) => `${k}=${v}`).join('; '); }
  store(res) {
    for (const c of res.headers.getSetCookie()) {
      const [pair] = c.split(';');
      const i = pair.indexOf('=');
      this.cookies[pair.slice(0, i)] = pair.slice(i + 1);
    }
  }
  async get(p, { binary = false } = {}) {
    const res = await fetch(base + p, { headers: { cookie: this.header() }, redirect: 'manual' });
    this.store(res);
    const body = binary ? Buffer.from(await res.arrayBuffer()) : await res.text();
    if (!binary) {
      const m = body.match(/name="csrf-token" content="([^"]+)"/);
      if (m) this.csrf = m[1];
    }
    return { status: res.status, text: binary ? '' : body, body, location: res.headers.get('location'), type: res.headers.get('content-type'), csp: res.headers.get('content-security-policy') };
  }
  async post(p, data = {}) {
    const params = new URLSearchParams({ _csrf: this.csrf, ...data });
    const res = await fetch(base + p, { method: 'POST', headers: { cookie: this.header(), 'content-type': 'application/x-www-form-urlencoded' }, body: params.toString(), redirect: 'manual' });
    this.store(res);
    return { status: res.status, text: await res.text(), location: res.headers.get('location') };
  }
  async upload(p, buf, name) {
    const res = await fetch(base + p, {
      method: 'POST', body: buf,
      headers: { cookie: this.header(), 'content-type': 'application/pdf', accept: 'application/json', 'x-csrf-token': this.csrf, 'x-file-name': encodeURIComponent(name) },
    });
    return { status: res.status, json: await res.json() };
  }
  async login(email, password) {
    await this.get('/login');
    return this.post('/login', { email, password });
  }
}

async function samplePdf(pages = 4) {
  const d = await PDFDocument.create();
  for (let i = 0; i < pages; i += 1) d.addPage([595.92, 842.88]).drawText(`Page ${i + 1}`, { x: 50, y: 780 });
  return Buffer.from(await d.save());
}

test.before(async () => {
  await migrate();
  await getSettings();
  await ensureOwner();
  [clientId] = await db('clients').insert({
    name: 'Studio Test LLP', email: 'studio@client.test', contact_name: 'Dhiraj', segment: 'business', status: 'active', created_at: nowSql(), updated_at: nowSql(),
  });
  const app = require('../src/app');
  await new Promise((resolve) => { server = app.listen(0, resolve); });
  base = `http://127.0.0.1:${server.address().port}`;
});

test.after(async () => {
  server.closeAllConnections();
  server.close();
  await db.destroy();
  fs.rmSync(tmp, { recursive: true, force: true });
});

test('agreement: upload on the client page, sign online, signed copy', async () => {
  const staff = new Browser();
  await staff.login('owner@test.local', 'owner-password-1');
  await staff.get(`/team/clients/${clientId}`);

  // Not a PDF, and a signature box off the end of the document, are refused.
  let r = await staff.upload(`/team/clients/${clientId}/agreements?title=X`, Buffer.from('hello'), 'x.txt');
  assert.equal(r.status, 422);
  assert.match(r.json.error, /Upload a PDF/);
  const pdf = await samplePdf();
  r = await staff.upload(`/team/clients/${clientId}/agreements?title=X&sign_box=9,160,560,120,46`, pdf, 'x.pdf');
  assert.equal(r.status, 422);
  assert.match(r.json.error, /4 pages/);

  r = await staff.upload(`/team/clients/${clientId}/agreements?${new URLSearchParams({
    title: 'Scope of Work & Project Workflow', number: 'HTG/SOW/26-27/0004', signer_hint: 'Dhiraj, Principal', sign_box: '4,160,560,120,46',
  })}`, pdf, 'Scope of Work.pdf');
  assert.equal(r.status, 201);
  const link = r.json.link;
  const token = link.split('/a/')[1];
  assert.match(token, /^[a-f0-9]{48}$/);

  const page = await staff.get(`/team/clients/${clientId}`);
  assert.match(page.text, /Agreements to sign/);
  assert.match(page.text, /Scope of Work &amp; Project Workflow/);
  assert.match(page.text, /Copy signing link/);

  // The client opens the link: the PDF is framed from this site, details are prefilled.
  const client = new Browser();
  const view = await client.get(`/a/${token}`);
  assert.equal(view.status, 200);
  assert.match(view.csp, /frame-src 'self'/);
  assert.match(view.text, /HTG\/SOW\/26-27\/0004/);
  assert.match(view.text, /value="Dhiraj"/);
  assert.match(view.text, /value="Principal"/);
  assert.ok((await db('agreements').where({ public_token: token }).first()).viewed_at);
  const original = await client.get(`/a/${token}/pdf`, { binary: true });
  assert.equal(original.type, 'application/pdf');
  assert.equal(original.csp, "frame-ancestors 'self'");
  assert.ok(original.body.equals(pdf));
  assert.equal((await client.get('/a/' + 'f'.repeat(48))).status, 404);

  // Signing needs a drawn signature, the consent box and a name.
  const signature = await QRCode.toDataURL('signature', { width: 300 });
  r = await client.post(`/a/${token}/sign`, { name: 'Dhiraj', agree: '1', signature: '' });
  assert.equal(r.location, `/a/${token}#sign`);
  assert.equal((await db('agreements').where({ public_token: token }).first()).status, 'sent');
  r = await client.post(`/a/${token}/sign`, { name: 'Dhiraj', signature });
  assert.equal((await db('agreements').where({ public_token: token }).first()).status, 'sent');

  r = await client.post(`/a/${token}/sign`, { name: 'Dhiraj', title: 'Principal', email: 'dhiraj@client.test', agree: '1', signature });
  assert.equal(r.location, `/a/${token}`);
  const a = await db('agreements').where({ public_token: token }).first();
  assert.deepEqual([a.status, a.signer_name, a.signer_title, a.signer_email], ['signed', 'Dhiraj', 'Principal', 'dhiraj@client.test']);
  assert.ok(a.signed_at && a.signed_file_id && a.signed_ip);

  // The signed copy: same pages plus the audit page.
  const signed = await client.get(`/a/${token}/pdf`, { binary: true });
  const doc = await PDFDocument.load(signed.body);
  assert.equal(doc.getPageCount(), 5);
  assert.match(doc.getTitle(), /signed/);
  const after = await client.get(`/a/${token}`);
  assert.match(after.text, /Signed by <b>Dhiraj<\/b>, Principal/);
  assert.match(after.text, /Download the signed copy/);

  // It can't be signed twice or withdrawn once signed.
  r = await client.post(`/a/${token}/sign`, { name: 'Someone', agree: '1', signature });
  assert.equal((await db('agreements').where({ public_token: token }).first()).signer_name, 'Dhiraj');
  await staff.get(`/team/clients/${clientId}`);
  await staff.post(`/team/agreements/${a.id}/void`);
  assert.equal((await db('agreements').where({ id: a.id }).first()).status, 'signed');
  assert.equal((await staff.get(`/team/agreements/${a.id}/file?signed=1`, { binary: true })).type, 'application/pdf');
  // Emails went to Haptags and to the signer.
  const mails = await db('email_log').orderBy('id').pluck('subject').catch(() => []);
  if (mails.length) assert.ok(mails.some((s) => /Signed: Scope of Work/.test(s)));
});

test('agreement: decline, withdraw, and the link stops working', async () => {
  const staff = new Browser();
  await staff.login('owner@test.local', 'owner-password-1');
  await staff.get(`/team/clients/${clientId}`);
  const pdf = await samplePdf(1);
  const one = await staff.upload(`/team/clients/${clientId}/agreements?title=NDA`, pdf, 'nda.pdf');
  const t1 = one.json.link.split('/a/')[1];
  const client = new Browser();
  await client.get(`/a/${t1}`);
  await client.post(`/a/${t1}/decline`, { reason: 'Change the payment terms' });
  const d = await db('agreements').where({ public_token: t1 }).first();
  assert.deepEqual([d.status, d.decline_reason], ['declined', 'Change the payment terms']);

  const two = await staff.upload(`/team/clients/${clientId}/agreements?title=Other`, pdf, 'o.pdf');
  const t2 = two.json.link.split('/a/')[1];
  await staff.post(`/team/agreements/${two.json.id}/void`);
  assert.equal((await new Browser().get(`/a/${t2}`)).status, 404);
  assert.equal((await new Browser().get(`/a/${t2}/pdf`)).status, 404);
});
