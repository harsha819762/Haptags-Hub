'use strict';

// Asked for on 7 Dec 2026: agreements (a scope of work, a contract) uploaded as a PDF on a client's
// page and signed online by the client through a private link. The original PDF is kept as
// uploaded; signing stores the signer's name, title, email, drawn signature, time, IP and browser,
// and produces a signed copy with the signature stamped on and an audit page added.

exports.up = async function up(knex) {
  if (await knex.schema.hasTable('agreements')) return;
  await knex.schema.createTable('agreements', (t) => {
    t.increments('id');
    t.integer('client_id').unsigned().notNullable().references('id').inTable('clients').onDelete('CASCADE');
    t.string('title', 190).notNullable();
    t.string('number', 60); // the document's own reference, e.g. HTG/SOW/26-27/0004
    t.integer('file_id').unsigned().notNullable().references('id').inTable('files').onDelete('RESTRICT');
    t.string('sha256', 64).notNullable(); // of the original PDF, printed on the audit page
    t.string('sign_box', 60); // "page,x,y,w,h" in points from the top-left; empty = audit page only
    t.string('signer_hint', 190); // who is expected to sign, e.g. "Dhiraj, Principal"
    t.string('public_token', 64).notNullable().unique();
    t.string('status', 12).notNullable().defaultTo('sent'); // sent | signed | declined | void
    t.string('signer_name', 190);
    t.string('signer_title', 120);
    t.string('signer_email', 190);
    t.text('signature'); // PNG data URI of the drawn signature
    t.datetime('signed_at');
    t.string('signed_ip', 64);
    t.string('signed_ua', 300);
    t.integer('signed_file_id').unsigned().references('id').inTable('files').onDelete('SET NULL');
    t.string('decline_reason', 1000);
    t.datetime('viewed_at');
    t.integer('created_by').unsigned().references('id').inTable('users').onDelete('SET NULL');
    t.datetime('created_at');
    t.datetime('updated_at');
    t.index(['client_id']);
  });
};

exports.down = async function down(knex) {
  await knex.schema.dropTableIfExists('agreements');
};
