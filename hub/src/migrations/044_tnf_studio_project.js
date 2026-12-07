'use strict';

// Asked for on 7 Dec 2026: Thirty Ninety Four Studios paid the 40% upfront under the signed scope of
// work, so their project goes on the Hub for the studio to follow in the client portal. The five
// approval-gated phases become dated tasks: 20 working days from kick-off on 7 Dec 2026 (weekends and
// 25 Dec skipped), go-live 4 Jan 2027, then 30 days of post-launch support. Each phase ends with a
// "Gate" task the studio approves. Tasks start with the owner (project lead) and can be reassigned on
// the board. Only runs while the studio has no project of this name, so it is safe to re-run.

const stamp = () => new Date().toISOString().slice(0, 19).replace('T', ' ');
const LOG = '[tnf-studio]';
const NAME = '3ØNF Studio — Website & Studio Workspace';

// [phase, title, due, description, priority]
const TASKS = [
  ['P1', 'Kick-off call with the Principal', '2026-12-07', 'Agree goals, the content checklist, approvers and the schedule.', 'high'],
  ['P1', 'Sitemap, page inventory and reference review', '2026-12-08', 'Sitemap and page list for the website (up to 6 pages) and the workspace; review of reference and competitor studio sites.', 'normal'],
  ['P1', 'Content checklist and folder structure', '2026-12-08', 'Studio to share: project photographs and drawings, practice statistics and credentials, service descriptions, team notes, domain and hosting access.', 'normal'],
  ['P1', 'Gate: sitemap and content checklist sign-off', '2026-12-09', 'Studio approves the sitemap and content checklist in writing. Releases Phase 02.', 'high'],
  ['P2', 'Wireframes — home and inner pages', '2026-12-11', 'Layout of every page, desktop and mobile.', 'normal'],
  ['P2', 'Visual design — desktop and mobile', '2026-12-14', 'Typography, colour and component system applied to every page.', 'normal'],
  ['P2', 'Design revisions (2 rounds per screen)', '2026-12-15', 'Studio sends one consolidated feedback list per round, plus the final selection of featured projects.', 'normal'],
  ['P2', 'Gate: written design sign-off', '2026-12-16', 'Studio approves every page design. Releases development and Milestone 2 (30%). Later changes to approved designs are change requests.', 'high'],
  ['P3', 'Responsive front-end build (up to 6 pages)', '2026-12-21', 'Home, studio, projects, services, process, contact; cross-browser and mobile checks.', 'normal'],
  ['P3', 'Project portfolio and gallery', '2026-12-22', 'Portfolio listing and project pages with galleries.', 'normal'],
  ['P3', 'Contact form with email delivery', '2026-12-22', 'Enquiries delivered to the studio’s chosen address.', 'normal'],
  ['P3', 'CMS / admin setup and content upload', '2026-12-23', 'Admin back end; text, images and portfolio uploaded from the studio’s final content.', 'normal'],
  ['P3', 'Studio workspace — access and roles', '2026-12-24', 'Invitation-only workspace: drawings, meeting notes, decisions, dated site photographs; studio users invited.', 'normal'],
  ['P3', 'Gate: staging build accepted for testing', '2026-12-28', 'Studio reviews the staging build and accepts it for testing.', 'high'],
  ['P4', 'On-page SEO and speed optimisation', '2026-12-29', 'Titles, meta descriptions, headings, image alt text, sitemap and robots; page speed.', 'normal'],
  ['P4', 'Google Analytics and Search Console', '2026-12-30', 'Set up and verified.', 'normal'],
  ['P4', 'Cross-browser and device QA, UAT fixes', '2026-12-30', 'Studio sends one consolidated defect list within 3 working days; fixes cleared.', 'normal'],
  ['P4', 'Gate: UAT sign-off', '2026-12-31', 'Studio signs off UAT. Releases Milestone 3 (20%).', 'high'],
  ['P5', 'Production deployment, domain and SSL', '2027-01-01', 'Live on the studio domain; five studio email accounts created.', 'normal'],
  ['P5', 'Post-launch checks and CMS walkthrough', '2027-01-04', 'Forms, links and analytics checked; handover session with the studio; admin credentials and handover note.', 'normal'],
  ['P5', 'Gate: go-live confirmed', '2027-01-04', 'Studio confirms go-live. Releases Milestone 4 (10%) and starts 30 days of post-launch support.', 'high'],
  ['Support', '30 days of post-launch support', '2027-02-03', 'Defect fixes at no charge until 3 Feb 2027. Content updates and new features are quoted separately.', 'normal'],
];
const PHASE = { P1: 'Phase 01 · Discovery', P2: 'Phase 02 · UI/UX design', P3: 'Phase 03 · Development & CMS', P4: 'Phase 04 · SEO, QA & UAT', P5: 'Phase 05 · Go-live & handover', Support: 'Support' };

exports.up = async function up(knex) {
  const client = await knex('clients').whereRaw('LOWER(name) LIKE ?', ['%thirty ninety four%']).orderBy('id').first();
  if (!client) {
    console.warn(`${LOG} No client named Thirty Ninety Four Studios, so nothing was set up.`);
    return;
  }
  if (await knex('projects').where({ client_id: client.id, name: NAME }).first()) return; // set up already
  const now = stamp();
  const owner = await knex('users').where({ role: 'owner', is_active: true }).orderBy('id').first();
  const hasDescription = await knex.schema.hasColumn('project_tasks', 'description');
  const hasPriority = await knex.schema.hasColumn('project_tasks', 'priority');
  await knex.transaction(async (trx) => {
    if (owner && !(await trx('client_contacts').where({ client_id: client.id, user_id: owner.id }).first())) {
      await trx('client_contacts').insert({ client_id: client.id, user_id: owner.id, created_at: now });
    }
    const [pid] = await trx('projects').insert({
      client_id: client.id, name: NAME, service: 'website-development', status: 'in_progress', progress: 0, start_date: '2026-12-07', due_date: '2027-01-04', budget: 0,
      description: 'Public studio website and the private, invitation-only 3ØNF Studio workspace, built in five approval-gated phases under the signed scope of work HTG/SOW/26-27/0004. 20 working days from kick-off on 7 Dec 2026; go-live 4 Jan 2027, then 30 days of post-launch support. Each phase ends with a Gate the studio approves here; the approval releases the next phase and its milestone payment.',
      created_at: now, updated_at: now,
    });
    const projectId = Array.isArray(pid) ? pid[0] : pid;
    for (const [phase, title, due, description, priority] of TASKS) {
      const row = { project_id: projectId, title: `${phase} · ${title}`, status: 'todo', assigned_to: owner ? owner.id : null, due_date: due, created_at: now, updated_at: now };
      if (hasDescription) row.description = `${PHASE[phase]}\n\n${description}`;
      if (hasPriority) row.priority = priority;
      await trx('project_tasks').insert(row);
    }
  });
  console.log(`${LOG} ${client.name}: ${NAME} with ${TASKS.length} tasks, 7 Dec 2026 to 4 Jan 2027.`);
};

exports.down = async function down() {};
