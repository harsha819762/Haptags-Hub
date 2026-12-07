'use strict';

// Migration 045: December digital marketing projects for LVS and KNBR.

const os = require('os');
const path = require('path');
const fs = require('fs');
const test = require('node:test');
const assert = require('node:assert/strict');

const tmp = fs.mkdtempSync(path.join(os.tmpdir(), 'hub-dm-test-'));
Object.assign(process.env, {
  SQLITE_FILE: path.join(tmp, 'test.sqlite'), GST_BACKUP_DIR: path.join(tmp, 'backups'),
  ADMIN_EMAIL: 'owner@test.local', ADMIN_PASSWORD: 'owner-password-1', LMS_API_URL: '', HOLIDAYS_ICS_URL: '', NODE_ENV: 'test',
});

const { db, migrate } = require('../src/db');
const { ensureOwner } = require('../src/lib/bootstrap');
const { nowSql } = require('../src/lib/util');
const migration = require('../src/migrations/045_dm_december_projects');

test('045 sets up both December projects once', async () => {
  await migrate();
  await ensureOwner();
  const add = async (name) => (await db('clients').insert({ name, segment: 'business', status: 'active', created_at: nowSql(), updated_at: nowSql() }))[0];
  const lvs = await add('LVS BUILDERS LLP');
  await migration.up(db); // KNBR missing: only LVS is set up
  const knbr = await add('KNBR Interiors');
  await migration.up(db);
  await migration.up(db);
  for (const cid of [lvs, knbr]) {
    const projects = await db('projects').where({ client_id: cid });
    assert.equal(projects.length, 1);
    assert.deepEqual([projects[0].status, projects[0].start_date, projects[0].due_date, projects[0].service].map(String), ['in_progress', '2026-12-01', '2026-12-31', 'digital-marketing']);
    const tasks = await db('project_tasks').where({ project_id: projects[0].id });
    assert.equal(tasks.length, 14);
    assert.equal(tasks.filter((t) => /^Gate:/.test(t.title)).length, 2);
    assert.ok(tasks.every((t) => t.due_date >= '2026-12-01' && t.due_date <= '2026-12-31'));
  }
  await db.destroy();
});
