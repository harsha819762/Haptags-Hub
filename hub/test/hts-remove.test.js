'use strict';

// Migration 042: removes the unpaid HTS/26-27/0007–0009 and renumbers B Shashank's 0010 to 0007.

const os = require('os');
const path = require('path');
const fs = require('fs');
const test = require('node:test');
const assert = require('node:assert/strict');

const tmp = fs.mkdtempSync(path.join(os.tmpdir(), 'hub-hts-test-'));
Object.assign(process.env, {
  SQLITE_FILE: path.join(tmp, 'test.sqlite'), GST_BACKUP_DIR: path.join(tmp, 'backups'),
  ADMIN_EMAIL: 'owner@test.local', ADMIN_PASSWORD: 'owner-password-1', LMS_API_URL: '', HOLIDAYS_ICS_URL: '', NODE_ENV: 'test',
});

const { db, migrate } = require('../src/db');
const { previewNumber } = require('../src/lib/gst/numbering');
const migration = require('../src/migrations/042_hts_remove_0007_0009');

test('042 removes HTS 0007–0009 and makes 0010 the new 0007', async () => {
  await migrate();
  const [clientId] = await db('gst_clients').insert({ name: 'Student', client_type: 'b2c', state_code: '29', created_at: '2026-11-01 00:00:00' }).returning('id').then((r) => r.map((x) => x.id ?? x));
  const add = async (n, name, status, total) => {
    const [id] = await db('gst_documents').insert({
      kind: 'invoice', number: `HTS/26-27/${n}`, series: 'HTS', seq: Number(n), fy: '26-27', status, client_id: clientId, client_type: 'b2c', bill_name: name,
      issue_date: '2026-11-22', pos_code: '29', pos_name: 'Karnataka', supply_type: 'intra', total, balance: status === 'paid' ? 0 : total,
    }).returning('id').then((r) => r.map((x) => x.id ?? x));
    await db('gst_document_lines').insert({ document_id: id, description: 'Course', quantity: 1, rate: total, total });
    return id;
  };
  await add('0006', 'Someone Else', 'paid', 249900);
  const a = await add('0007', 'Palakonda Ajay', 'unpaid', 250000);
  await add('0008', 'Dasari Bharath Kumar', 'overdue', 250000).catch(async () => add('0008', 'Dasari Bharath Kumar', 'unpaid', 250000));
  await add('0009', 'Kalingir subhash', 'unpaid', 250000);
  const s = await add('0010', 'B Shashank', 'paid', 99900);
  await db('invoices').insert({ number: 'HTE/26-27/0011', status: 'void', notes: 'Reissued as HTS/26-27/0007 under GST Invoices → Student invoices.' }).catch(() => {});
  await db('sequences').insert({ name: 'HTS:26-27', value: 10 }).catch(() => db('sequences').where({ name: 'HTS:26-27' }).update({ value: 10 }));

  await migration.up(db);

  const nums = await db('gst_documents').where('number', 'like', 'HTS/%').orderBy('number').pluck('number');
  assert.deepEqual(nums, ['HTS/26-27/0006', 'HTS/26-27/0007']);
  const kept = await db('gst_documents').where({ id: s }).first();
  assert.deepEqual([kept.number, kept.seq, kept.bill_name], ['HTS/26-27/0007', 7, 'B Shashank']);
  assert.equal(await db('gst_document_lines').where({ document_id: a }).first(), undefined);
  assert.equal(await previewNumber('HTS', '2026-12-07'), 'HTS/26-27/0008');
  assert.match((await db('gst_audit').where({ action: 'removed' }).first()).summary, /Palakonda Ajay.*Dasari.*Kalingir/);
  assert.equal((await db.raw("select name from sqlite_master where type = 'trigger' and name like 'gst_%'")).length, 4);
  // Running it again changes nothing.
  await migration.up(db);
  assert.equal((await db('gst_documents').where({ id: s }).first()).number, 'HTS/26-27/0007');
  await db.destroy();
});
