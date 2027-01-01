'use strict';

// Interns (added 31 Dec 2026 for Abhiram Mallela, a student intern from 5 Jan 2027).
//
// An intern is a staff account with is_intern set, a term (start and end date), a weekly hours target and a
// mentor. Interns only see the projects they are given (intern_projects), never billing or other clients'
// data, and their account switches off by itself after the end date. Each week they say when they are free
// (intern_availability) and log the hours they worked (intern_hours). Safe to re-run.

exports.up = async function up(knex) {
  const cols = [
    ['is_intern', (t) => t.boolean('is_intern').notNullable().defaultTo(false)],
    ['intern_start', (t) => t.date('intern_start')],
    ['intern_end', (t) => t.date('intern_end')],
    ['intern_hours', (t) => t.integer('intern_hours').notNullable().defaultTo(6)],
    ['mentor_id', (t) => t.integer('mentor_id').unsigned()],
  ];
  for (const [name, add] of cols) {
    if (!(await knex.schema.hasColumn('users', name))) await knex.schema.alterTable('users', add);
  }
  if (!(await knex.schema.hasTable('intern_projects'))) {
    await knex.schema.createTable('intern_projects', (t) => {
      t.increments('id');
      t.integer('user_id').unsigned().notNullable();
      t.integer('project_id').unsigned().notNullable();
      t.datetime('created_at');
      t.unique(['user_id', 'project_id']);
    });
  }
  if (!(await knex.schema.hasTable('intern_availability'))) {
    await knex.schema.createTable('intern_availability', (t) => {
      t.increments('id');
      t.integer('user_id').unsigned().notNullable();
      t.date('week_start').notNullable(); // the Monday
      t.text('slots'); // JSON: { mon: '4–6 pm', ... } in the intern's own words
      t.decimal('planned_hours', 5, 1).notNullable().defaultTo(0);
      t.boolean('paused').notNullable().defaultTo(false); // exams, holidays: not working this week
      t.string('note', 500);
      t.datetime('created_at');
      t.datetime('updated_at');
      t.unique(['user_id', 'week_start']);
    });
  }
  if (!(await knex.schema.hasTable('intern_hours'))) {
    await knex.schema.createTable('intern_hours', (t) => {
      t.increments('id');
      t.integer('user_id').unsigned().notNullable();
      t.date('work_date').notNullable();
      t.integer('minutes').notNullable();
      t.integer('project_id').unsigned();
      t.string('summary', 1000).notNullable();
      t.datetime('created_at');
      t.index(['user_id', 'work_date']);
    });
  }
};

exports.down = async function down() {};
