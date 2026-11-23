'use strict';

// Asked for on 23 Nov 2026: the "Reissued from HTE/…" note that 032 printed on HTS/26-27/0001–0009
// isn't wanted on the invoices. The audit log already records where each one came from. Numbers
// and amounts are untouched; safe to re-run.

const stamp = () => new Date().toISOString().slice(0, 19).replace('T', ' ');

exports.up = async function up(knex) {
  if (!(await knex.schema.hasTable('gst_documents'))) return;
  const docs = await knex('gst_documents').where('number', 'like', 'HTS/%').where('notes', 'like', 'Reissued from HTE/%');
  for (const d of docs) {
    await knex('gst_documents').where({ id: d.id }).update({ notes: null, updated_at: stamp() });
    await knex('gst_audit').insert({
      entity_type: 'document', entity_id: d.id, action: 'edited', user_name: 'System', created_at: stamp(),
      summary: 'Removed the "Reissued from" note at the owner’s request.',
    });
  }
  if (docs.length) console.log(`[student-gst-notes] Note removed from ${docs.length} student invoice${docs.length === 1 ? '' : 's'}.`);
};

exports.down = async function down() {};
