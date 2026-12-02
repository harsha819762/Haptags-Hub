'use strict';

// Asked for on 2 Dec 2026: the HubSpot-style CRM for Shankom AI follows the team's own day-by-day
// plan (the CRM Google Sheet), not the five weekly deliverables seeded by 038. Each working day becomes
// a task titled "D1 · Scope & architecture", due on its date, with the work, the client checkpoint, the
// owner and any note in its description; 25 Dec is a buffer day and gets no task. Phase 1 now ends on
// 31 Dec 2026. Phase 2 (payments, sites and funnels, marketing, WhatsApp and more) stays in the sheet.
//
// Only replaces 038's five tasks while none of them has been touched (all still "to do" under their
// original titles). Safe to re-run: once "D1 · …" exists it does nothing.

const stamp = () => new Date().toISOString().slice(0, 19).replace('T', ' ');
const LOG = '[shankom-crm-plan]';
const OLD_TITLES = [
  'Requirements, data model and UI design', 'Contacts, companies and import', 'Deals pipeline, tasks and activity timeline',
  'Email logging, reports and dashboards', 'Testing, client review and launch',
];

// [day, date, module, work, client checkpoint, owner, note], from the plan sheet.
const PLAN = [
  ["D1","2026-12-02","Scope & architecture","Phase 1 scope freeze with client, Phase 2 list agreed in writing, agency → sub-account (location) model decided, module map, wireframe walkthrough","Signed-off Phase 1 scope + Phase 2 list","Lead",""],
  ["D2","2026-12-03","Database design","ERD for agency, locations, users, teams, roles, contacts, custom fields, tags, pipelines, opportunities, conversations, messages, calendars, appointments, workflows — every table keyed by location_id","ERD shared with client","Backend",""],
  ["D3","2026-12-04","AWS environment + app shell","Amazon RDS (MySQL), EC2 in VPC with security groups, Parameter Store, migrations v1, Git repo with CI deploy to staging on Route 53; PHP MVC skeleton and UI shell — sidebar, top bar, sub-account switcher","Staging URL live","Backend / Frontend",""],
  ["D4","2026-12-07","Auth & multi-tenancy","Register, login, logout, bcrypt hashing, sessions + CSRF, password reset, email verification; tenancy layer scoping every query by location so sub-account data can never cross over","","Backend",""],
  ["D5","2026-12-08","Users, teams & roles","Agency admin vs sub-account user, role matrix (Admin / User / Viewer), team assignment, user invites by email, sub-account switcher wired to live data","","Full stack",""],
  ["D6","2026-12-09","Contacts — core","Contact CRUD, list view with inline edit, owner assignment, duplicate check on email and phone, full contact record page with activity panel","","Full stack",""],
  ["D7","2026-12-10","Contacts — fields, tags & import","Custom field engine (text, number, dropdown, date, checkbox, currency), tags, bulk actions, CSV import with column mapping and validation","","Backend / Frontend",""],
  ["D8","2026-12-11","Smart lists & segmentation","Filter builder across standard and custom fields, saved and dynamic smart lists, sort, bulk tag / assign / export","Week 2 demo: sub-accounts, users & contacts","Full stack",""],
  ["D9","2026-12-14","Opportunities & pipelines","Pipeline and stage CRUD per sub-account, opportunity CRUD with value, status, source and contact link, won/lost handling","","Full stack",""],
  ["D10","2026-12-15","Opportunity board (kanban)","Drag opportunities between stages, per-stage totals and counts, filters by owner / date / source, stage-change history","","Frontend",""],
  ["D11","2026-12-16","Twilio & SMS channel","Number provisioning per sub-account, outbound and inbound SMS, webhooks, delivery status, opt-out handling, DLT sender-ID and template registration started","","Backend / Integrations","DLT approval can take 1–2 weeks — start it on D11"],
  ["D12","2026-12-17","Conversations inbox — part 1","Unified thread list, SMS threads per contact, read/unread state, assignment to a user, internal notes, quick replies","","Full stack",""],
  ["D13","2026-12-18","Conversations inbox — part 2","Email send and receive through Amazon SES with inbound parsing, templates with merge fields, attachments, everything logged to the contact timeline","Week 3 demo: pipeline + two-way SMS and email","Backend / Frontend",""],
  ["D14","2026-12-21","Calendars — part 1","Calendar CRUD, availability rules, buffers and slot duration, timezone handling, public booking page per calendar","","Full stack",""],
  ["D15","2026-12-22","Calendars — part 2","Appointment booking, confirmations and SMS/email reminders, reschedule and cancel links, Google Calendar two-way sync","","Backend / Integrations",""],
  ["D16","2026-12-23","Workflow builder — part 1","Visual canvas with drag-and-drop nodes; triggers — contact created, tag added, form submitted, stage changed, appointment booked, inbound message","","Full stack",""],
  ["D17","2026-12-24","Workflow builder — part 2","Actions — send SMS, send email, add/remove tag, assign owner, create task, move stage, wait/delay, if-else branch; enrolment history and run logs","Week 4 demo: calendars + automations","Backend / Frontend",""],
  ["D18","2026-12-28","Launchpad & dashboard","Setup-guide checklist with progress tracking per sub-account, dashboard tiles — pipeline value, new leads, open conversations, upcoming appointments","","Frontend",""],
  ["D19","2026-12-29","Reporting","Opportunity funnel by stage, revenue by owner and by month, appointment and message volume, lead source attribution; CSV and PDF export","","Full stack",""],
  ["D20","2026-12-30","Security, performance & QA","Tenant-isolation testing (no cross-sub-account leakage), IAM least-privilege, security groups, ACM/SSL, RDS backups, prepared statements, XSS & CSRF, rate limiting, indexes, CloudFront, cross-browser and mobile QA, bug fix sprint","","Backend / QA",""],
  ["D21","2026-12-31","Deploy, UAT & handover","Production AWS deploy (Route 53, ACM, EventBridge cron, CloudWatch logs & alarms), UAT with client, fix list cleared, user and admin documentation, Phase 2 roadmap walkthrough, sign-off","Final handover & sign-off","Lead",""],
];

exports.up = async function up(knex) {
  const client = await knex('clients').whereRaw('LOWER(name) LIKE ?', ['%shankom%']).orderBy('id').first();
  const project = client && await knex('projects').where({ client_id: client.id }).whereRaw('LOWER(name) LIKE ?', ['%hubspot%']).orderBy('id').first();
  if (!project) return;
  const tasks = await knex('project_tasks').where({ project_id: project.id });
  if (tasks.some((t) => t.title.startsWith('D1 · '))) return; // done already
  const untouched = tasks.length === OLD_TITLES.length && tasks.every((t) => t.status === 'todo' && OLD_TITLES.includes(t.title));
  if (!untouched) {
    console.warn(`${LOG} Left as it is: the project's tasks have been changed since they were set up.`);
    return;
  }
  const now = stamp();
  await knex.transaction(async (trx) => {
    await trx('project_tasks').where({ project_id: project.id }).del();
    for (const [day, date, module, work, checkpoint, owner, note] of PLAN) {
      const description = [work, checkpoint && `Client checkpoint: ${checkpoint}`, owner && `Owner: ${owner}`, note && `Note: ${note}`].filter(Boolean).join('\n\n');
      await trx('project_tasks').insert({
        project_id: project.id, title: `${day} · ${module}`, description, status: 'todo', priority: checkpoint ? 'high' : 'normal',
        due_date: date, created_at: now, updated_at: now,
      });
    }
    await trx('projects').where({ id: project.id }).update({
      due_date: '2026-12-31', progress: 0, updated_at: now,
      description: 'Phase 1 of a CRM like HubSpot for Shankom AI, built to the day-by-day plan in the CRM sheet: 21 working days from 2 Dec to 31 Dec 2026 (25 Dec kept as a buffer day). Agency → sub-account model with contacts, pipelines, SMS and email inbox, calendars, workflows and reporting. Phase 2 (payments, sites and funnels, marketing, WhatsApp, memberships, reputation, AI agents and more) is scoped separately in the sheet. Daily updates to the client.',
    });
  });
  console.log(`${LOG} ${project.name}: ${PLAN.length} day-by-day tasks from the plan sheet, ending 31 Dec 2026.`);
};

exports.down = async function down() {};
