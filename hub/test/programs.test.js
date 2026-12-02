'use strict';

// Programmes from lms.haptags.com: the 43 published courses are added by migration 013 with their
// Internship and Certificate plan fees, kept in step by "Sync from LMS", and picked when enrolling
// a student (the plan is named on the invoice) and when writing their offer letter.

const os = require('os');
const path = require('path');
const fs = require('fs');
const test = require('node:test');
const assert = require('node:assert/strict');

const tmp = fs.mkdtempSync(path.join(os.tmpdir(), 'hub-programs-test-'));
Object.assign(process.env, {
  SQLITE_FILE: path.join(tmp, 'test.sqlite'),
  GST_BACKUP_DIR: path.join(tmp, 'backups'),
  ADMIN_EMAIL: 'owner@test.local',
  ADMIN_PASSWORD: 'owner-password-1',
  LMS_API_URL: '', // tests never call the real LMS
  HOLIDAYS_ICS_URL: '',
  NODE_ENV: 'test',
  ENABLE_ADMIN: '1',
});

const { db, migrate } = require('../src/db');
const { getSettings } = require('../src/lib/settings');
const { ensureOwner } = require('../src/lib/bootstrap');
const { nowSql } = require('../src/lib/util');
const { fromLms, upsertPrograms } = require('../src/lib/lms-programs');
const offers = require('../src/lib/offers');

let server;
let base;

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
  async get(p) {
    const res = await fetch(base + p, { headers: { cookie: this.header() }, redirect: 'manual' });
    this.store(res);
    const text = await res.text();
    const m = text.match(/name="csrf-token" content="([^"]+)"/);
    if (m) this.csrf = m[1];
    return { status: res.status, text, location: res.headers.get('location') };
  }
  async post(p, data = {}) {
    const params = new URLSearchParams({ _csrf: this.csrf, ...data });
    const res = await fetch(base + p, { method: 'POST', headers: { cookie: this.header(), 'content-type': 'application/x-www-form-urlencoded' }, body: params.toString(), redirect: 'manual' });
    this.store(res);
    return { status: res.status, text: await res.text(), location: res.headers.get('location') };
  }
  async login(email, password) {
    await this.get('/login');
    return this.post('/login', { email, password });
  }
}

test.before(async () => {
  await migrate();
  await getSettings();
  await ensureOwner();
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

test('the 43 LMS courses are programmes with both plan fees', async () => {
  const rows = await db('programs').whereNotNull('lms_id');
  assert.equal(rows.length, 43);
  assert.ok(rows.every((p) => p.is_active && Number(p.fee) === 249900 && Number(p.certificate_fee) === 99900), '₹2,499 Internship and ₹999 Certificate plans');
  assert.equal(new Set(rows.map((p) => p.category)).size, 7);
  const java = rows.find((p) => p.lms_slug === 'java-internship-training');
  assert.equal(java.name, 'Java Internship Training');
  assert.equal(java.category, 'IT & Software');
  assert.equal(java.kind, 'internship');
  assert.ok(java.fee_includes_gst);
  assert.equal(offers.roleFor(java.name), 'Java Intern');
  assert.equal(offers.roleFor('Food Technology'), 'Food Technology Intern');
});

test('offer letters are signed by the CEO by default', async () => {
  assert.equal((await getSettings()).offer_signatory_name, 'Reddivari Harshavardhan Reddy');
  assert.equal((await getSettings()).offer_signatory_designation, 'Chief Executive Officer');
  // Migration 014 fills a blank name and leaves a typed one alone.
  const up = require('../src/migrations/014_offer_signatory').up;
  await db('settings').where({ key: 'offer_signatory_name' }).del();
  await db('settings').insert({ key: 'offer_signatory_name', value: '' });
  await up(db);
  assert.equal((await db('settings').where({ key: 'offer_signatory_name' }).first()).value, 'Reddivari Harshavardhan Reddy');
  await db('settings').where({ key: 'offer_signatory_name' }).update({ value: 'Someone Else' });
  await up(db);
  assert.equal((await db('settings').where({ key: 'offer_signatory_name' }).first()).value, 'Someone Else');
  await db('settings').where({ key: 'offer_signatory_name' }).del();
});

test('upsert: no duplicates, first match by name, archive what the LMS dropped', async () => {
  const trx = await db.transaction();
  try {
    const current = (await trx('programs').whereNotNull('lms_id')).map((p) => ({ ...p, description: null }));
    // Running the seed again only updates.
    let r = await upsertPrograms(trx, current);
    assert.deepEqual(r, { added: 0, updated: 43, archived: 0 });

    // A programme typed in by hand is linked to the LMS course of the same name, not duplicated.
    const [own] = await trx('programs').insert({ name: 'Drone Technology', kind: 'internship', fee: 500000, description: 'Our own words', is_active: true, created_at: nowSql(), updated_at: nowSql() });
    const drone = fromLms({
      id: 'dronecourse0001', slug: 'drone-technology-internship-training', title: 'drone technology', subtitle: 'UAV design', expand: { category: { name: 'Robotics' } },
      plan_internship_price: 2999, plan_certificate_price: 1199,
    });
    r = await upsertPrograms(trx, [...current, drone], { archiveMissing: true });
    assert.deepEqual(r, { added: 0, updated: 44, archived: 0 });
    const linked = await trx('programs').where({ id: own }).first();
    assert.equal(linked.lms_id, 'dronecourse0001');
    assert.equal(Number(linked.fee), 299900);
    assert.equal(Number(linked.certificate_fee), 119900);
    assert.equal(linked.description, 'Our own words', 'a description written in the Hub is kept');

    // A new LMS course is added; one no longer published is archived, not deleted.
    const quantum = fromLms({ id: 'quantum00000001', slug: 'quantum', title: 'Quantum Computing', price: 1999, expand: {} });
    r = await upsertPrograms(trx, [...current.slice(1), drone, quantum], { archiveMissing: true });
    assert.deepEqual(r, { added: 1, updated: 43, archived: 1 });
    assert.equal((await trx('programs').where({ lms_id: current[0].lms_id }).first()).is_active ? 1 : 0, 0);
    const q = await trx('programs').where({ lms_id: 'quantum00000001' }).first();
    assert.equal(Number(q.fee), 199900, 'a course with one price uses it for both plans');
    assert.equal(q.category, null);
  } finally {
    await trx.rollback();
  }
});

test('programs page, enrolment on the Certificate plan, and the offer letter', async () => {
  const b = new Browser();
  await b.login('owner@test.local', 'owner-password-1');

  let page = (await b.get('/team/education/programs')).text;
  assert.match(page, /43 active/);
  assert.match(page, /Biology &amp; Life Sciences/);
  assert.match(page, /Certificate ₹999/);
  assert.match(page, /title="Open on lms\.haptags\.com"/);
  assert.match(page, /lms\.haptags\.com\/course\/java-internship-training/);
  assert.doesNotMatch(page, /Sync from LMS/, 'no sync button without an LMS address');

  const java = await db('programs').where({ lms_slug: 'java-internship-training' }).first();
  page = (await b.get(`/team/education/students/new?program=${java.id}`)).text;
  assert.match(page, /<optgroup label="IT &amp; Software">/);
  assert.match(page, new RegExp(`value="${java.id}" data-fee="2499" data-cert-fee="999"`));
  assert.match(page, /name="plan"/);

  let res = await b.post('/team/education/students', {
    name: 'Meghana S', phone: '9876512345', email: 'meghana@college.test', program_id: String(java.id), plan: 'certificate', fee: '999', installments: '1', state: 'Karnataka',
  });
  assert.equal(res.status, 302);
  const studentId = Number(res.location.split('/').pop());
  const [inv] = await db('invoices').where({ client_id: studentId });
  assert.equal(Number(inv.total), 99900);
  // ₹999 with 18% GST included is ₹846.61 + ₹76.19 + ₹76.19 = ₹998.99, so a paisa is rounded off to total the fee.
  assert.deepEqual([inv.tax_mode, Number(inv.subtotal), Number(inv.cgst), Number(inv.sgst), Number(inv.round_off)], ['intra', 84661, 7619, 7619, 1]);
  assert.match((await b.get(`/i/${inv.public_token}`)).text, /Round off/);
  assert.match(inv.title, /^Java Internship Training \(Certificate plan\)/);

  // The offer letter takes the position from the programme and the fee they were billed.
  const student = await db('clients').where({ id: studentId }).first();
  const letter = await offers.defaultsFor(student);
  assert.equal(letter.role_title, 'Java Intern');
  assert.equal(letter.programme, 'Java Internship Training');
  assert.equal(letter.fee, 99900);

  // Programmes without a certificate fee keep a single fee and no plan in the title.
  await b.post('/team/education/programs', { name: 'Campus Ambassador', kind: 'internship', fee: '500', fee_includes_gst: '1' });
  const own = await db('programs').where({ name: 'Campus Ambassador' }).first();
  res = await b.post('/team/education/students', { name: 'Rahul P', phone: '9876598765', program_id: String(own.id), plan: 'certificate', fee: '500', state: 'Karnataka' });
  const [inv2] = await db('invoices').where({ client_id: Number(res.location.split('/').pop()) });
  assert.match(inv2.title, /^Campus Ambassador/);
  assert.doesNotMatch(inv2.title, /plan\)/);
});

// 23 Nov 2026: HTE/26-27/0005–0013 went out at ₹2,499 with no GST because the company GSTIN was blank.
test('one-off: student invoices sent without GST are re-split into fee + 18% GST, and new ones carry GST', async () => {
  const { setSettings } = require('../src/lib/settings');
  const migration = require('../src/migrations/030_edu_invoices_gst');
  const b = new Browser();
  await b.login('owner@test.local', 'owner-password-1');
  await b.get('/team/education/students/new');

  // As it was live: no company GSTIN, so the fee is invoiced with no tax.
  await setSettings({ gstin: '' });
  const ids = {};
  for (const [n, name, state, phone] of [['0005', 'Kokila V', 'Karnataka', '9000000005'], ['0006', 'Guna V', 'Andhra Pradesh', '9000000006'], ['0007', 'Udayeswar R', 'Karnataka', '9000000007']]) {
    const res = await b.post('/team/education/students', { name, phone, fee: '2499', installments: '1', state, program_name: 'Internship' });
    assert.equal(res.status, 302, name);
    const [inv] = await db('invoices').where({ client_id: Number(res.location.split('/').pop()) });
    assert.deepEqual([inv.tax_mode, Number(inv.total), Number(inv.cgst) + Number(inv.sgst) + Number(inv.igst)], ['none', 249900, 0]);
    await db('invoices').where({ id: inv.id }).update({ number: `HTE/26-27/${n}` });
    ids[n] = inv.id;
  }
  // 0007 has been paid in part, so it must not be touched.
  await db('invoices').where({ id: ids['0007'] }).update({ amount_paid: 100000, status: 'partially_paid' });

  await migration.up(db);
  const row = (n) => db('invoices').where({ id: ids[n] }).first();
  const figures = (i) => [i.tax_mode, Number(i.gst_rate), Number(i.subtotal), Number(i.cgst), Number(i.sgst), Number(i.igst), Number(i.total)];
  assert.deepEqual(figures(await row('0005')), ['intra', 18, 211780, 19060, 19060, 0, 249900]);
  assert.deepEqual(figures(await row('0006')), ['inter', 18, 211780, 0, 0, 38120, 249900]);
  // 031: student invoices are always CGST + SGST, so the IGST one is switched, same total.
  await require('../src/migrations/031_edu_invoices_cgst_sgst').up(db);
  assert.deepEqual(figures(await row('0006')), ['intra', 18, 211780, 19060, 19060, 0, 249900]);
  assert.deepEqual(figures(await row('0005')), ['intra', 18, 211780, 19060, 19060, 0, 249900]);
  assert.deepEqual(figures(await row('0007')), ['none', 18, 249900, 0, 0, 0, 249900]);
  const line = await db('line_items').where({ doc_type: 'invoice', doc_id: ids['0005'] }).first();
  assert.deepEqual([Number(line.rate), Number(line.amount)], [211780, 211780]);
  assert.equal((await row('0005')).status, 'sent');
  assert.equal((await db('settings').where({ key: 'gstin' }).first()).value, '29AASFH7857G1ZK');
  const page = (await b.get(`/i/${(await row('0005')).public_token}`)).text;
  assert.match(page, /2,117\.80/);
  assert.match(page, /2,499/);

  // Running it again changes nothing.
  const logged = Number((await db('activities').where('body', 'like', '%re-split%').count({ n: '*' }).first()).n);
  assert.equal(logged, 2);
  await migration.up(db);
  assert.equal(Number((await db('activities').where('body', 'like', '%re-split%').count({ n: '*' }).first()).n), 2);

  // From now on a ₹2,499 fee is invoiced as ₹2,117.80 + 18% GST.
  await setSettings({}); // reload what the migration saved
  const res = await b.post('/team/education/students', { name: 'New Student', phone: '9000000099', fee: '2499', installments: '1', state: 'Andhra Pradesh', program_name: 'Internship' });
  const [fresh] = await db('invoices').where({ client_id: Number(res.location.split('/').pop()) });
  assert.deepEqual(figures(fresh), ['intra', 18, 211780, 19060, 19060, 0, 249900]);
});

// 23 Nov 2026, later: student fee invoices are official GST tax invoices, so they move to GST Invoices
// under a Student invoices tab with a series of their own, and the nine HTE ones are reissued there.
test('one-off: HTE student invoices are reissued as HTS/26-27/0001… in GST Invoices, and new ones go there too', async () => {
  const migration = require('../src/migrations/032_student_gst_invoices');
  const { previewNumber } = require('../src/lib/gst/numbering');
  const b = new Browser();
  await b.login('owner@test.local', 'owner-password-1');
  const byNumber = (n) => db('invoices').where({ number: `HTE/26-27/${n}` }).first();
  const gstByNumber = (n) => db('gst_documents').where({ number: `HTS/26-27/${n}` }).first();
  // 0005 and 0006 are as sent after 030/031 (the earlier test left them so), 0007 is part-paid, and the
  // earlier test's New Student invoice took HTE/26-27/0008.
  assert.equal(await previewNumber('HTS', '2026-11-23'), 'HTS/26-27/0001');
  await migration.up(db);
  const first = await gstByNumber('0001');
  const second = await gstByNumber('0002');
  assert.ok(first && second, 'student invoices reissued in order');
  assert.deepEqual([first.bill_name, first.kind, first.status, first.supply_type, first.pos_code], ['Kokila V', 'invoice', 'unpaid', 'intra', '29']);
  assert.deepEqual([Number(first.taxable), Number(first.cgst), Number(first.sgst), Number(first.igst), Number(first.total)], [211780, 19060, 19060, 0, 249900]);
  assert.equal(second.bill_name, 'Guna V', 'an out-of-state student still gets CGST + SGST');
  assert.equal(second.supply_type, 'intra');
  assert.equal(day(first.issue_date), day((await byNumber('0005')).issue_date), 'same date as the old invoice');
  assert.equal((await byNumber('0005')).status, 'void');
  assert.match((await byNumber('0005')).notes, /Reissued as HTS\/26-27\/0001/);
  assert.equal((await byNumber('0007')).status, 'partially_paid', 'a part-paid invoice is left alone');
  assert.equal((await gstByNumber('0003')).bill_name, 'New Student');
  assert.equal(await gstByNumber('0004'), undefined);
  // Running it again changes nothing.
  await migration.up(db);
  assert.equal(Number((await db('gst_documents').where('number', 'like', 'HTS/%').count({ n: '*' }).first()).n), 3);

  // The Student invoices tab lists them; the Tax invoices tab doesn't.
  const list = (await b.get('/team/gst/docs?type=student')).text;
  assert.match(list, /HTS\/26-27\/0001/);
  assert.match(list, /New student invoice/);
  assert.doesNotMatch((await b.get('/team/gst/docs?type=invoice')).text, /HTS\/26-27\/0001/);
  const show = (await b.get(`/team/gst/docs/${first.id}`)).text;
  assert.match(show, /Student invoices/);
  assert.match(show, /Locked/);

  // A new student invoice from the tab: the picker offers students, and it takes the next HTS number.
  const form = (await b.get('/team/gst/docs/new?kind=invoice&type=student')).text;
  assert.match(form, /HTS\/26-27\/0004/);
  assert.match(form, /name="student" value="1"/);
  const student = await db('clients').where({ name: 'New Student' }).first();
  const r = await b.post('/team/gst/docs', {
    kind: 'invoice', student: '1', action: 'finalise', hub_client_id: String(student.id), issue_date: require('../src/lib/util').todayIST(), payment_terms: 'Net 7',
    line_item_id: '', line_description: 'Internship fee', line_sac: '999293', line_qty: '1', line_unit: 'Nos', line_rate: '2117.80', line_discount: '', line_gst_rate: '18',
  });
  assert.equal(r.status, 302, r.text.slice(0, 300));
  const fresh = await gstByNumber('0004');
  assert.ok(fresh, 'finalised in the student series');
  assert.deepEqual([fresh.bill_name, fresh.supply_type, Number(fresh.total)], ['New Student', 'intra', 249900]);
  // Business tax invoices keep the HTG series.
  assert.equal(await previewNumber('HTG', '2026-11-23'), 'HTG/26-27/0001');
  // The series shows on the Business profile, and HTE (the older screen's prefix) is refused for it.
  const profilePage = (await b.get('/team/gst/profile')).text;
  assert.match(profilePage, /Student invoice prefix/);
  assert.match(profilePage, /HTS\/26-27\/0005/);
});
const day = (v) => String(v || '').slice(0, 10);

// 24 Nov 2026: the student invoices should be ₹2,500 with GST included, corrected in place.
test('one-off: HTS student invoices at ₹2,499 are corrected to ₹2,500 with GST included', async () => {
  const migration = require('../src/migrations/034_student_invoices_2500');
  const docRow = (n) => db('gst_documents').where({ number: `HTS/26-27/${n}` }).first();
  // 0001–0003 are unpaid at ₹2,499 (from the earlier test); 0004 was finalised by hand at ₹2,499 too.
  // Give 0003 a payment so it must be left alone.
  const three = await docRow('0003');
  const { recordPayment } = require('../src/lib/gst/payments');
  const owner = await db('users').where({ role: 'owner' }).first();
  await recordPayment(three.id, { amount: '500', paid_on: require('../src/lib/util').todayIST(), mode: 'upi', reference: 'T1' }, { id: owner.id, name: 'Owner' });
  await migration.up(db);
  const one = await docRow('0001');
  assert.deepEqual([Number(one.taxable), Number(one.cgst), Number(one.sgst), Number(one.igst), Number(one.round_off), Number(one.total), Number(one.balance), one.status],
    [211864, 19068, 19068, 0, 0, 250000, 250000, 'unpaid']);
  const line = await db('gst_document_lines').where({ document_id: one.id }).first();
  assert.deepEqual([Number(line.rate), Number(line.taxable), Number(line.cgst), Number(line.total)], [211864, 211864, 19068, 250000]);
  assert.equal(one.number, 'HTS/26-27/0001', 'same number');
  assert.equal(Number((await docRow('0002')).total), 250000);
  assert.equal(Number((await docRow('0003')).total), 249900, 'a paid invoice is left alone');
  assert.match((await db('gst_audit').where({ entity_id: one.id, action: 'corrected' }).first()).summary, /₹2,499\.00 → ₹2,500\.00/);
  // Running it again changes nothing.
  await migration.up(db);
  assert.equal(Number((await db('gst_audit').where({ entity_id: one.id, action: 'corrected' }).count({ n: '*' }).first()).n), 1);
});

// 25 Nov 2026: HTS/26-27/0006 goes back to ₹2,499, what the student paid.
test('one-off: HTS/26-27/0006 is corrected back to ₹2,499, and a ₹2,499 payment then settles it', async () => {
  const migration = require('../src/migrations/035_hts_0006_2499');
  const { recordPayment } = require('../src/lib/gst/payments');
  // The test data has no 0006, so stand one in: 0002 at ₹2,500, renumbered for the test.
  const src = await db('gst_documents').where({ number: 'HTS/26-27/0002' }).first();
  assert.equal(Number(src.total), 250000);
  const triggers = require('../src/lib/gst/triggers');
  await triggers.dropTriggers(db);
  await db('gst_documents').where({ id: src.id }).update({ number: 'HTS/26-27/0006' });
  await triggers.createTriggers(db);
  const owner = await db('users').where({ role: 'owner' }).first();
  await recordPayment(src.id, { amount: '2499', paid_on: require('../src/lib/util').todayIST(), mode: 'upi', reference: 'T6' }, { id: owner.id, name: 'Owner' });
  assert.equal((await db('gst_documents').where({ id: src.id }).first()).status, 'partially_paid');
  await migration.up(db);
  const d = await db('gst_documents').where({ id: src.id }).first();
  assert.deepEqual([Number(d.taxable), Number(d.cgst), Number(d.sgst), Number(d.total), Number(d.balance), d.status], [211780, 19060, 19060, 249900, 0, 'paid']);
  // The other invoices keep ₹2,500, and running it again changes nothing.
  assert.equal(Number((await db('gst_documents').where({ number: 'HTS/26-27/0001' }).first()).total), 250000);
  await migration.up(db);
  assert.equal(Number((await db('gst_audit').where({ entity_id: src.id, action: 'corrected' }).count({ n: '*' }).first()).n), 2);
});

// 2 Dec 2026: HTS/26-27/0004 goes back to ₹2,499 too, what that student paid.
test('one-off: HTS/26-27/0004 is corrected back to ₹2,499', async () => {
  const doc = () => db('gst_documents').where({ number: 'HTS/26-27/0004' }).first();
  assert.equal(Number((await doc()).total), 250000, 'corrected to ₹2,500 by 034');
  await require('../src/migrations/041_hts_0004_2499').up(db);
  const d = await doc();
  assert.deepEqual([Number(d.taxable), Number(d.cgst), Number(d.sgst), Number(d.total), Number(d.balance), d.status], [211780, 19060, 19060, 249900, 249900, 'unpaid']);
  assert.equal(Number((await db('gst_documents').where({ number: 'HTS/26-27/0001' }).first()).total), 250000, 'the others keep ₹2,500');
  await require('../src/migrations/041_hts_0004_2499').up(db);
  assert.equal(Number((await db('gst_audit').where({ entity_id: d.id, action: 'corrected' }).count({ n: '*' }).first()).n), 2, 'running it again changes nothing');
});
