'use strict';

// Migration 044: the 3ØNF Studio project with its phase-by-phase tasks for Thirty Ninety Four Studios.

const os = require('os');
const path = require('path');
const fs = require('fs');
const test = require('node:test');
const assert = require('node:assert/strict');

const tmp = fs.mkdtempSync(path.join(os.tmpdir(), 'hub-tnf-test-'));
Object.assign(process.env, {
  SQLITE_FILE: path.join(tmp, 'test.sqlite'), GST_BACKUP_DIR: path.join(tmp, 'backups'),
  ADMIN_EMAIL: 'owner@test.local', ADMIN_PASSWORD: 'owner-password-1', LMS_API_URL: '', HOLIDAYS_ICS_URL: '', NODE_ENV: 'test',
});

const { db, migrate } = require('../src/db');
const { ensureOwner } = require('../src/lib/bootstrap');
const { nowSql } = require('../src/lib/util');
const migration = require('../src/migrations/044_tnf_studio_project');

test('044 sets up the studio project once', async () => {
  await migrate();
  await ensureOwner();
  await migration.up(db); // no client yet: nothing happens
  assert.equal(await db('projects').where('name', 'like', '3ØNF%').first(), undefined);
  const [cid] = await db('clients').insert({ name: 'Thirty Ninety Four Studios', segment: 'business', status: 'active', created_at: nowSql(), updated_at: nowSql() });
  await migration.up(db);
  await migration.up(db);
  const projects = await db('projects').where({ client_id: cid });
  assert.equal(projects.length, 1);
  assert.deepEqual([projects[0].status, projects[0].due_date, projects[0].service].map(String), ['in_progress', '2027-01-04', 'website-development']);
  const tasks = await db('project_tasks').where({ project_id: projects[0].id }).orderBy('due_date');
  assert.equal(tasks.length, 22);
  assert.equal(tasks.filter((t) => / · Gate:/.test(t.title)).length, 5);
  const owner = await db('users').where({ role: 'owner' }).first();
  assert.ok(tasks.every((t) => t.assigned_to === owner.id && t.status === 'todo'));
  assert.equal(tasks[0].title, 'P1 · Kick-off call with the Principal');
  await db.destroy();
});
