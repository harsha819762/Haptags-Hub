'use strict';

// Asked for on 2 Dec 2026: the monday.com-style platform for Shankom AI follows the team's own
// day-by-day plan (the "Work Management MVP" Google Sheet), not the seven weekly deliverables seeded
// by 038. Each working day becomes a task titled "D1 · Planning & scope", due on its date, with the
// work, the client checkpoint and the owner in its description; the two holidays (25 Dec, 1 Jan) are
// buffer days and get no task. The project now ends on 15 Jan 2027.
//
// Only replaces 038's seven tasks while none of them has been touched (all still "to do" under
// their original titles). Safe to re-run: once "D1 · …" exists it does nothing.

const stamp = () => new Date().toISOString().slice(0, 19).replace('T', ' ');
const LOG = '[shankom-plan]';
const OLD_TITLES = [
  'Requirements, user flows and UI design', 'Sign-in, workspaces, teams and roles', 'Boards, groups and items with custom columns',
  'Table, Kanban, calendar and timeline views', 'Automations, notifications and comments', 'Dashboards, file uploads and integrations',
  'Testing, client review and launch',
];

// [day, date, module, work, client checkpoint, owner], from the plan sheet.
const PLAN = [
  ["D1","2026-12-02","Planning & scope","MVP feature freeze with client, user stories, wireframe walkthrough, repo + internal task tracker setup","Signed-off MVP scope sheet","Lead"],
  ["D2","2026-12-03","Database design","ERD and schema for users, workspaces, boards, groups, items, subitems, columns, column_values, updates, files, notifications","ERD shared with client","Backend"],
  ["D3","2026-12-04","AWS environment setup","PHP MVC skeleton, Amazon RDS (MySQL) instance, EC2 app server inside VPC with security groups, .env / Parameter Store config, migration scripts v1, Git repo + staging subdomain on Route 53","Staging URL live","Backend"],
  ["D4","2026-12-07","Authentication (backend)","Register, login, logout, bcrypt password hashing, session + CSRF handling, forgot/reset password, email verification","","Backend"],
  ["D5","2026-12-08","Authentication (UI) & roles","Signup / login / reset screens, workspace invite by email, role model — Owner, Admin, Member, Viewer","","Full stack"],
  ["D6","2026-12-09","Workspaces & teams","Workspace CRUD, team creation, member add/remove, workspace switcher, permission checks on every route","","Full stack"],
  ["D7","2026-12-10","Boards","Board create / rename / duplicate / archive / delete, board templates, favourites, sidebar board list","","Full stack"],
  ["D8","2026-12-11","Groups (sections)","Group create, rename, colour, collapse & expand, drag-to-reorder, per-group item count","Week 2 demo: login, invites, boards & groups","Frontend"],
  ["D9","2026-12-14","Items (tasks)","Inline item create, rename, duplicate, move between groups and boards, soft delete with trash & restore","","Full stack"],
  ["D10","2026-12-15","Subitems & item panel","Subitem CRUD with roll-up to parent, item detail side panel shell with Updates / Files / Activity tabs","","Full stack"],
  ["D11","2026-12-16","Column engine","Dynamic column architecture — column registry + column_values store; add, hide, reorder, resize and delete columns","","Backend"],
  ["D12","2026-12-17","Status & Dropdown columns","Status column with editable label sets and colours, Dropdown (multi-select) column, inline cell editing","","Full stack"],
  ["D13","2026-12-18","People, Date & Timeline columns","Assignee column with avatars, Date column with picker, Timeline (date range) column with duration display","Week 3 demo: items, subitems & live columns","Full stack"],
  ["D14","2026-12-21","Remaining column types & files","Numbers, Text, Long text, Priority, Checkbox, Rating, Link, Email, Phone columns, plus Files column backed by S3 with presigned upload URLs, type & size validation, preview and download","","Full stack"],
  ["D15","2026-12-22","Main table view","Sticky headers, row selection, bulk actions, column summary row (sum / average / count), keyboard navigation","","Frontend"],
  ["D16","2026-12-23","Kanban view","Board view grouped by status, drag items between columns, card layout showing key fields","","Frontend"],
  ["D17","2026-12-24","Calendar & Timeline views","Calendar view driven by date column, Timeline / Gantt view with drag to shift dates, today marker","Week 4 demo: four board views","Frontend"],
  ["D18","2026-12-28","Search, filter & saved views","Global search, per-board filter, sort and group-by, saved views per user","","Full stack"],
  ["D19","2026-12-29","Updates & collaboration","Item updates feed with comments, @mentions, rich text, inline file attach, reactions, full activity log","","Full stack"],
  ["D20","2026-12-30","Notifications","In-app notification centre with read/unread state, email notifications and daily digest through Amazon SES","","Backend"],
  ["D21","2026-12-31","Automation engine & centre UI","Recipe builder v1 (status change / date arrives / item created → notify, assign, set date, move group, create item), automation centre UI, run history, end-to-end recipe testing","Week 5 demo: collaboration + automations","Backend"],
  ["D22","2027-01-04","Dashboards & reporting","Dashboard widgets — item count, charts, progress, workload, deadlines; CSV and PDF export of board data","","Full stack"],
  ["D23","2027-01-05","Marketing site + 3D hero","Marketing site structure, 3D hero scene with Three.js models, scroll-based animation, responsive layout","","Frontend"],
  ["D24","2027-01-06","Marketing pages","Features, Solutions, Pricing, Templates and Integrations pages with 3D models and the new brand palette","","Frontend / Design"],
  ["D25","2027-01-07","Lead capture & onboarding","FAQ, testimonials, contact and request-demo forms saving to DB with email alert; signup onboarding wizard with sample board seeding","","Full stack"],
  ["D26","2027-01-08","SEO & performance","Meta and OG tags, schema markup, sitemap, robots.txt, image compression, Lighthouse pass, Analytics & Search Console","Week 6 demo: marketing site + dashboards","Frontend"],
  ["D27","2027-01-11","Security hardening","Prepared statements, server-side validation, XSS and CSRF protection, rate limiting, password policy, optional 2FA, IAM least-privilege roles, tightened security groups, ACM/SSL, private S3 buckets, RDS automated backups & snapshots","","Backend"],
  ["D28","2027-01-12","Performance tuning","RDS index and query optimisation, object caching (ElastiCache), pagination and lazy loading, asset minification, CloudFront CDN in front of static files and S3 assets","","Backend"],
  ["D29","2027-01-13","QA & bug fixing","Cross-browser and mobile responsive testing, role & permission test matrix, bug fix sprint, demo data and test accounts","","QA"],
  ["D30","2027-01-14","Production deploy & UAT","Deploy to the production AWS environment — Route 53 DNS, ACM certificate, EventBridge / cron jobs, CloudWatch logs & alarms, uptime monitoring; live UAT session with client","UAT on the live URL","Lead / Backend"],
  ["D31","2027-01-15","Fixes, docs & handover","UAT fix list cleared, user guide and admin documentation, walkthrough recording, handover and sign-off","Final handover & sign-off","Lead"],
];

exports.up = async function up(knex) {
  const client = await knex('clients').whereRaw('LOWER(name) LIKE ?', ['%shankom%']).orderBy('id').first();
  const project = client && await knex('projects').where({ client_id: client.id }).whereRaw('LOWER(name) LIKE ?', ['%monday%']).orderBy('id').first();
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
    for (const [day, date, module, work, checkpoint, owner] of PLAN) {
      const description = [work, checkpoint && `Client checkpoint: ${checkpoint}`, owner && `Owner: ${owner}`].filter(Boolean).join('\n\n');
      await trx('project_tasks').insert({
        project_id: project.id, title: `${day} · ${module}`, description, status: 'todo', priority: checkpoint ? 'high' : 'normal',
        due_date: date, created_at: now, updated_at: now,
      });
    }
    await trx('projects').where({ id: project.id }).update({
      due_date: '2027-01-15', progress: 0, updated_at: now,
      description: 'A work-management platform like monday.com for Shankom AI, built to the day-by-day plan in the "Work Management MVP" sheet: 31 working days from 2 Dec 2026 to 15 Jan 2027 (25 Dec and 1 Jan kept as buffer days). Daily updates to the client.',
    });
  });
  console.log(`${LOG} ${project.name}: ${PLAN.length} day-by-day tasks from the plan sheet, ending 15 Jan 2027.`);
};

exports.down = async function down() {};
