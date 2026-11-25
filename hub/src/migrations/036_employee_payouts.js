'use strict';

// Employees' client assignments and payouts, and termination letters (owners and admins only).
//
// An assignment ties a teammate to a client: "assigned" carries a fixed monthly payout funded by that
// client's fees; "brought" is a client the teammate brought in, which earns them a share of the net
// revenue received from it. Seeded on 25 Nov 2026 from the employment agreements: S. Pardasai
// Narasimha on Citadel Properties LLP, and Sai Shyam on KNBR Interiors, each ₹5,000 a month plus 30%
// of the revenue they bring in. The seed links people and clients by name and skips anything it
// can't find, so it is safe to re-run.

const stamp = () => new Date().toISOString().slice(0, 19).replace('T', ' ');
const LOG = '[payouts]';

const SEED = [
  { person: ['%pardasai%', '%parda%'], client: ['%citadel%'], start: '2026-11-19', note: 'Employment Agreement dated 19 Nov 2026: ₹5,000/month from the Citadel Properties LLP fees, plus 30% of net revenue from clients he brings in.' },
  { person: ['%sai shyam%', '%saishyam%', '%sai syam%'], client: ['%knbr%'], start: null, note: 'Same terms as the Citadel agreement: ₹5,000/month from the KNBR Interiors fees, plus 30% of net revenue from clients he brings in.' },
];

async function findOne(knex, table, patterns, extra) {
  for (const p of patterns) {
    const rows = await knex(table).modify(extra).whereRaw('LOWER(name) LIKE ?', [p]).orderBy('id').limit(2);
    if (rows.length === 1) return rows[0];
    if (rows.length > 1) return { ambiguous: rows.map((r) => r.name) };
  }
  return null;
}

exports.up = async function up(knex) {
  if (!(await knex.schema.hasTable('employee_assignments'))) {
    await knex.schema.createTable('employee_assignments', (t) => {
      t.increments('id');
      t.integer('user_id').unsigned().notNullable();
      t.integer('client_id').unsigned().notNullable();
      t.string('kind', 10).notNullable().defaultTo('assigned'); // assigned | brought
      t.bigInteger('fixed_monthly').notNullable().defaultTo(0); // paise a month, for "assigned"
      t.decimal('share_pct', 5, 2).notNullable().defaultTo(30); // % of net revenue, for "brought"
      t.date('start_date').notNullable();
      t.date('end_date');
      t.string('notes', 500);
      t.integer('created_by').unsigned();
      t.datetime('created_at');
      t.datetime('updated_at');
      t.index(['user_id']);
      t.index(['client_id']);
    });
  }
  if (!(await knex.schema.hasTable('termination_letters'))) {
    await knex.schema.createTable('termination_letters', (t) => {
      t.increments('id');
      t.string('number', 30).unique(); // given when issued
      t.integer('user_id').unsigned();
      t.string('employee_name', 190).notNullable();
      t.string('designation', 190);
      t.string('employee_address', 500);
      t.date('joined_on');
      t.date('agreement_date');
      t.date('letter_date').notNullable();
      t.date('last_working_day').notNullable();
      t.string('reason', 20).notNullable(); // probation | notice | misconduct | resignation | mutual
      t.date('resignation_date');
      t.text('details');
      t.string('status', 10).notNullable().defaultTo('draft'); // draft | issued
      t.string('signatory_name', 190);
      t.string('signatory_designation', 190);
      t.datetime('issued_at');
      t.integer('created_by').unsigned();
      t.datetime('created_at');
      t.datetime('updated_at');
      t.index(['user_id']);
    });
  }

  if (await knex('employee_assignments').first()) return; // seeded already, or set up by hand
  const owner = await knex('users').where({ role: 'owner', is_active: true }).orderBy('id').first();
  for (const s of SEED) {
    const person = await findOne(knex, 'users', s.person, (q) => q.whereIn('role', ['owner', 'admin', 'staff']));
    const client = await findOne(knex, 'clients', s.client, (q) => q.where({ segment: 'business' }));
    const missing = [
      !person && `no teammate matching ${s.person[0]}`,
      person && person.ambiguous && `several teammates match: ${person.ambiguous.join(', ')}`,
      !client && `no client matching ${s.client[0]}`,
      client && client.ambiguous && `several clients match: ${client.ambiguous.join(', ')}`,
    ].filter(Boolean);
    if (missing.length) {
      console.warn(`${LOG} Not set up: ${missing.join('; ')}. Add it on Team → Payouts.`);
      continue;
    }
    const start = s.start || String(person.created_at || stamp()).slice(0, 10);
    await knex('employee_assignments').insert({
      user_id: person.id, client_id: client.id, kind: 'assigned', fixed_monthly: 500000, share_pct: 30, start_date: start,
      notes: s.note, created_by: owner ? owner.id : null, created_at: stamp(), updated_at: stamp(),
    });
    console.log(`${LOG} ${person.name} assigned to ${client.name} from ${start}: ₹5,000/month + 30% of revenue brought in.`);
  }
};

exports.down = async function down(knex) {
  await knex.schema.dropTableIfExists('termination_letters');
  await knex.schema.dropTableIfExists('employee_assignments');
};
