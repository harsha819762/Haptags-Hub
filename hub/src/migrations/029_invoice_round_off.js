'use strict';

// A fee quoted with GST included doesn't always split into whole paise (₹999 at 18% comes to
// ₹998.99 with CGST = SGST), so an invoice can carry a round-off of a paisa or two to total the fee.

exports.up = async function up(knex) {
  if (await knex.schema.hasColumn('invoices', 'round_off')) return; // safe to re-run after an interrupted start
  await knex.schema.alterTable('invoices', (t) => {
    t.bigInteger('round_off').notNullable().defaultTo(0);
  });
};

exports.down = async function down(knex) {
  if (await knex.schema.hasColumn('invoices', 'round_off')) await knex.schema.alterTable('invoices', (t) => t.dropColumn('round_off'));
};
