'use strict';

// Daily updates for a client, mirrored to their Google Sheet.
//
// clients.sheet_url is the client's Google Sheet; clients.sheet_token makes the secret CSV links
// (/sheets/<token>/projects.csv and so on) that the sheet pulls with IMPORTDATA. projects.daily_updates
// marks a project whose client gets an update every working day; the Hub reminds owners and admins
// in the evening when one is missing.
//
// Seeded on 2 Dec 2026: Shankom AI Technologies Private Limited (Nikhil Kumar) with two projects from
// 2 Dec 2026: a work-management platform like monday.com (7 weeks) and a CRM like HubSpot (1 month),
// each with its week-by-week deliverables. Skipped if the client already has projects, so it is safe
// to re-run.

const crypto = require('crypto');

const stamp = () => new Date().toISOString().slice(0, 19).replace('T', ' ');
const LOG = '[shankom]';
const SHEET = 'https://docs.google.com/spreadsheets/d/1ize6jwhFGJUgurcPCY5rBHO95-gFKb9YaJNThn2N530/edit';
const START = '2026-12-02';

const PROJECTS = [
  {
    name: 'Work management platform (like monday.com)',
    description: 'A work-management platform like monday.com for Shankom AI: workspaces, boards, items, views, automations and dashboards. Timeline 6–7 weeks from 2 Dec 2026. Daily updates to the client.',
    due: '2027-01-20',
    tasks: [
      ['Requirements, user flows and UI design', '2026-12-09'],
      ['Sign-in, workspaces, teams and roles', '2026-12-16'],
      ['Boards, groups and items with custom columns', '2026-12-23'],
      ['Table, Kanban, calendar and timeline views', '2026-12-30'],
      ['Automations, notifications and comments', '2027-01-06'],
      ['Dashboards, file uploads and integrations', '2027-01-13'],
      ['Testing, client review and launch', '2027-01-20'],
    ],
  },
  {
    name: 'CRM tool (like HubSpot)',
    description: 'A CRM like HubSpot for Shankom AI: contacts, companies, deals pipeline, activities, email logging and reports. Timeline 1 month from 2 Dec 2026. Daily updates to the client.',
    due: '2027-01-01',
    tasks: [
      ['Requirements, data model and UI design', '2026-12-08'],
      ['Contacts, companies and import', '2026-12-15'],
      ['Deals pipeline, tasks and activity timeline', '2026-12-22'],
      ['Email logging, reports and dashboards', '2026-12-29'],
      ['Testing, client review and launch', '2027-01-01'],
    ],
  },
];

exports.up = async function up(knex) {
  if (!(await knex.schema.hasColumn('clients', 'sheet_url'))) await knex.schema.alterTable('clients', (t) => { t.string('sheet_url', 500); });
  if (!(await knex.schema.hasColumn('clients', 'sheet_token'))) await knex.schema.alterTable('clients', (t) => { t.string('sheet_token', 40); });
  if (!(await knex.schema.hasColumn('projects', 'daily_updates'))) await knex.schema.alterTable('projects', (t) => { t.boolean('daily_updates').notNullable().defaultTo(false); });

  const now = stamp();
  let client = await knex('clients').where({ segment: 'business' }).whereRaw('LOWER(name) LIKE ?', ['%shankom%']).orderBy('id').first();
  if (client && (await knex('projects').where({ client_id: client.id }).first())) return; // set up already
  if (!client) {
    const [id] = await knex('clients').insert({
      name: 'Shankom AI Technologies Private Limited', contact_name: 'Nikhil Kumar', segment: 'business', status: 'active', country: 'India',
      notes: 'Two projects from 2 Dec 2026: a monday.com-style platform (6–7 weeks) and a HubSpot-style CRM (1 month). Wants daily updates.',
      created_at: now, updated_at: now,
    });
    client = await knex('clients').where({ id: Array.isArray(id) ? id[0] : id }).first();
  }
  await knex('clients').where({ id: client.id }).update({
    sheet_url: client.sheet_url || SHEET, sheet_token: client.sheet_token || crypto.randomBytes(16).toString('hex'), updated_at: now,
  });
  const owner = await knex('users').where({ role: 'owner', is_active: true }).orderBy('id').first();
  if (owner && !(await knex('client_contacts').where({ client_id: client.id, user_id: owner.id }).first())) {
    await knex('client_contacts').insert({ client_id: client.id, user_id: owner.id, created_at: now });
  }
  for (const p of PROJECTS) {
    const [pid] = await knex('projects').insert({
      client_id: client.id, name: p.name, description: p.description, status: 'planning', progress: 0, start_date: START, due_date: p.due,
      budget: 0, daily_updates: true, created_at: now, updated_at: now,
    });
    const projectId = Array.isArray(pid) ? pid[0] : pid;
    for (const [title, due] of p.tasks) {
      await knex('project_tasks').insert({ project_id: projectId, title, status: 'todo', priority: 'normal', due_date: due, created_at: now, updated_at: now });
    }
    console.log(`${LOG} ${p.name}: ${p.tasks.length} deliverables, ${START} to ${p.due}.`);
  }
  console.log(`${LOG} ${client.name} set up with daily updates; its sheet links are on the client page.`);
};

exports.down = async function down() {};
