'use strict';

// One-off, asked for on 1 Jan 2027: Shankom AI Technologies' HTG/26-27/0005 (₹26,550, 15 Dec 2026) is
// removed because the customer didn't go ahead, and Citadel Properties LLP's HTG/26-27/0006 becomes
// HTG/26-27/0005, so the series has no gap and the next invoice is 0006.
//
// It acts only on exactly that state: 0005 a Shankom invoice with no payments, notes or IRN, 0006 a live
// Citadel invoice with no IRN, and no number after 0006. Anything else is left alone and logged, so it is
// safe to re-run. A kept backup comes first; the safety triggers are lifted only for this and put
// straight back; the removal and renumbering are in the audit log. If anything fails it rolls back.

const { createTriggers, dropTriggers } = require('../lib/gst/triggers');
const { keepBackup } = require('../lib/gst/backup');

// DROP TRIGGER commits on MySQL, so this migration manages its own transaction.
exports.config = { transaction: false };

const HEAD = 'HTG/26-27/';
const OLD = `${HEAD}0005`;
const NEXT = `${HEAD}0006`;
const LOG = '[gst-shankom-removed]';
const stamp = () => new Date().toISOString().slice(0, 19).replace('T', ' ');
const inr = (paise) => `₹${(Number(paise) / 100).toLocaleString('en-IN', { minimumFractionDigits: 2 })}`;

/** Highest serial used in HTG/26-27 by either invoice screen. */
async function maxSerial(q) {
  const numbers = [
    ...(await q('invoices').where('number', 'like', `${HEAD}%`).pluck('number')),
    ...(await q('gst_documents').where('number', 'like', `${HEAD}%`).pluck('number')),
  ];
  return numbers.reduce((m, n) => (/^\d+$/.test(n.slice(HEAD.length)) ? Math.max(m, Number(n.slice(HEAD.length))) : m), 0);
}

exports.up = async function up(knex) {
  if (!(await knex.schema.hasTable('gst_documents'))) return;
  const old = await knex('gst_documents').where({ number: OLD }).first();
  const next = await knex('gst_documents').where({ number: NEXT }).first();
  if (!old || !next) {
    if (old && /citadel/i.test(old.bill_name || '')) return; // already done
    if (old || next) console.warn(`${LOG} Left as it is: ${!old ? `${OLD} not found` : `${NEXT} not found`}.`);
    return;
  }
  const blockers = [
    !(old.kind === 'invoice' && /shankom/i.test(old.bill_name || '')) && `${OLD} isn’t the Shankom invoice`,
    !(next.kind === 'invoice' && next.status !== 'cancelled' && /citadel/i.test(next.bill_name || '')) && `${NEXT} isn’t a live Citadel invoice`,
    old.irn && `${OLD} has an e-invoice IRN`,
    next.irn && `${NEXT} has an e-invoice IRN`,
    (await maxSerial(knex)) > 6 && `numbers after ${NEXT} are in use`,
    (await knex('gst_payments').where({ document_id: old.id }).first()) && `${OLD} has payments`,
    (await knex('gst_documents').where({ original_id: old.id }).first()) && `a note adjusts ${OLD}`,
  ].filter(Boolean);
  if (blockers.length) {
    console.warn(`${LOG} Left as it is: ${blockers.join('; ')}.`);
    return;
  }

  let backup;
  try {
    backup = await keepBackup('shankom-removed');
  } catch (err) {
    console.error(`${LOG} Backup failed (${err.message}), so nothing was changed.`);
    return;
  }

  try {
    await dropTriggers(knex);
    await knex.transaction(async (trx) => {
      await trx('gst_documents').where({ converted_id: old.id }).update({ converted_id: null });
      if (await trx.schema.hasTable('lms_invoices')) await trx('lms_invoices').where({ document_id: old.id }).update({ document_id: null });
      await trx('gst_document_lines').where({ document_id: old.id }).del();
      await trx('gst_audit').where({ entity_type: 'document', entity_id: old.id }).del();
      await trx('gst_documents').where({ id: old.id }).del();
      await trx('gst_documents').where({ id: next.id }).update({ number: OLD, seq: 5, updated_at: stamp() });
      await trx('gst_audit').insert({
        entity_type: 'document', entity_id: next.id, action: 'renumbered', user_name: 'System', created_at: stamp(),
        summary: `Renumbered from ${NEXT} to ${OLD}, after ${OLD} (${old.bill_name}) was removed at the owner’s request.`,
      });
      await trx('gst_audit').insert({
        entity_type: 'document', entity_id: null, action: 'removed', user_name: 'System', created_at: stamp(),
        summary: `Removed ${OLD} to ${old.bill_name} (${inr(old.total)}, dated ${String(old.issue_date).slice(0, 10)}) at the owner’s request: the customer didn’t go ahead. ${NEXT} (${next.bill_name}) renumbered to ${OLD}. Backup kept as ${backup}.`.slice(0, 500),
      });
      const max = await maxSerial(trx);
      const updated = await trx('sequences').where({ name: 'HTG:26-27' }).update({ value: max });
      if (!updated) await trx('sequences').insert({ name: 'HTG:26-27', value: max });
    });
    console.log(`${LOG} Removed ${OLD} (${old.bill_name}); ${NEXT} (${next.bill_name}) is now ${OLD}. Backup: ${backup}`);
  } catch (err) {
    console.error(`${LOG} Failed and was rolled back (${err.message}). Backup: ${backup}`);
  } finally {
    await createTriggers(knex);
  }
};

// The removed invoice is in the kept backup and the audit log; this isn't undone automatically.
exports.down = async function down() {};
