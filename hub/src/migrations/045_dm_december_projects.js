'use strict';

// Asked for on 7 Dec 2026: LVS Constructions and KNBR Interiors each get a December 2026 digital
// marketing project on the Hub (1 to 31 Dec), with week-by-week tasks the client can follow in the
// portal. "Gate" tasks are the client's approvals. Tasks start with the owner and can be reassigned on
// the board. Each project is only created while that client has no project of the same name.

const stamp = () => new Date().toISOString().slice(0, 19).replace('T', ' ');
const LOG = '[dm-december]';

const CLIENTS = [
  { like: '%lvs%', name: 'LVS — Digital Marketing, December 2026', work: 'ongoing and completed construction projects, site progress and handovers' },
  { like: '%knbr%', name: 'KNBR Interiors — Digital Marketing, December 2026', work: 'completed interiors, before-and-after transformations and design ideas' },
];

// [title, due, description, priority]
const tasks = (work) => [
  ['Kick-off and December goals', '2026-12-02', 'Agree goals for the month, platforms, posting rhythm, approvers and the monthly report format.', 'high'],
  ['Brand assets and account access', '2026-12-03', `Logo, brand colours, photos and videos of ${work}; admin access to Instagram, Facebook, Google Business Profile and ad accounts.`, 'normal'],
  ['Gate: December content calendar approved', '2026-12-04', 'Client approves the month’s calendar: post themes, reels, captions and dates.', 'high'],
  ['Week 1 posts and reels (1–6 Dec)', '2026-12-06', 'Design, schedule and publish the week’s posts and reels; reply to comments and messages.', 'normal'],
  ['Google Business Profile optimisation', '2026-12-09', 'Categories, services, photos, hours and description updated; review-request link shared with the client.', 'normal'],
  ['Lead campaign setup and tracking', '2026-12-10', 'Ad campaign set up with targeting, creatives and lead form or WhatsApp; conversions tracked. Ad spend is billed to the client’s ad account.', 'normal'],
  ['Week 2 posts and reels (7–13 Dec)', '2026-12-13', 'Design, schedule and publish the week’s posts and reels; reply to comments and messages.', 'normal'],
  ['Mid-month performance check', '2026-12-16', 'Reach, engagement and leads so far; adjust content and ads for the second half of the month.', 'normal'],
  ['Week 3 posts and reels (14–20 Dec)', '2026-12-20', 'Design, schedule and publish the week’s posts and reels; reply to comments and messages.', 'normal'],
  ['Gate: Christmas and New Year creatives approved', '2026-12-22', 'Client approves the festive greetings and the New Year offer creatives.', 'high'],
  ['Week 4 posts and reels (21–27 Dec)', '2026-12-27', 'Festive posts plus the week’s posts and reels; reply to comments and messages.', 'normal'],
  ['January 2027 content plan', '2026-12-30', 'Draft plan for January shared with the client for approval.', 'normal'],
  ['Week 5 posts and reels (28–31 Dec)', '2026-12-31', 'New Year posts plus the week’s posts and reels; reply to comments and messages.', 'normal'],
  ['December performance report', '2026-12-31', 'Followers, reach, engagement, leads and ad results for the month, with what to change in January.', 'high'],
];

exports.up = async function up(knex) {
  const owner = await knex('users').where({ role: 'owner', is_active: true }).orderBy('id').first();
  const hasDescription = await knex.schema.hasColumn('project_tasks', 'description');
  const hasPriority = await knex.schema.hasColumn('project_tasks', 'priority');
  for (const c of CLIENTS) {
    const client = await knex('clients').whereRaw('LOWER(name) LIKE ?', [c.like]).orderBy('id').first();
    if (!client) {
      console.warn(`${LOG} No client matching ${c.like}, so ${c.name} was not set up.`);
      continue;
    }
    if (await knex('projects').where({ client_id: client.id, name: c.name }).first()) continue; // set up already
    const now = stamp();
    const list = tasks(c.work);
    await knex.transaction(async (trx) => {
      if (owner && !(await trx('client_contacts').where({ client_id: client.id, user_id: owner.id }).first())) {
        await trx('client_contacts').insert({ client_id: client.id, user_id: owner.id, created_at: now });
      }
      const [pid] = await trx('projects').insert({
        client_id: client.id, name: c.name, service: 'digital-marketing', status: 'in_progress', progress: 0, start_date: '2026-12-01', due_date: '2026-12-31', budget: 0,
        description: `Digital marketing for December 2026 (1 to 31 Dec): monthly content calendar, weekly posts and reels, Google Business Profile, a lead campaign, a mid-month check and the month-end report. Gate tasks are your approvals here in the portal.`,
        created_at: now, updated_at: now,
      });
      const projectId = Array.isArray(pid) ? pid[0] : pid;
      for (const [title, due, description, priority] of list) {
        const row = { project_id: projectId, title, status: 'todo', assigned_to: owner ? owner.id : null, due_date: due, created_at: now, updated_at: now };
        if (hasDescription) row.description = description;
        if (hasPriority) row.priority = priority;
        await trx('project_tasks').insert(row);
      }
    });
    console.log(`${LOG} ${client.name}: ${c.name} with ${list.length} tasks.`);
  }
};

exports.down = async function down() {};
