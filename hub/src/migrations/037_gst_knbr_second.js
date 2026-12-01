'use strict';

// One-off, asked for on 1 Dec 2026: the cancelled HTG/26-27/0002 (CMR CONSTRUTIONS, ₹590) is removed,
// and KNBR Interiors' HTG/26-27/0003 becomes HTG/26-27/0002, so the series runs 0001, 0002 with no
// gap and the next invoice is 0003.
//
// It acts only on exactly that state: 0002 a cancelled CMR invoice with no payments or notes against
// it, 0003 a live KNBR invoice with no IRN, and no number after 0003. Anything else is left alone and
// logged, so it is safe to re-run. A kept backup comes first; the safety triggers are lifted only for
// this and put straight back; each change is in the audit log. If anything fails it rolls back.

const { createTriggers, dropTriggers } = require('../lib/gst/triggers');
const { keepBackup } = require('../lib/gst/backup');

// DROP TRIGGER commits on MySQL, so this migration manages its own transaction.
exports.config = { transaction: false };

const HEAD = 'HTG/26-27/';
const OLD = `${HEAD}0002`;
const KNBR = `${HEAD}0003`;
const LOG = '[gst-knbr-second]';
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
  const knbr = await knex('gst_documents').where({ number: KNBR }).first();
  if (!old || !knbr) {
    if (old && /\bKNBR\b/i.test(old.bill_name || '')) return; // already done
    if (old || knbr) console.warn(`${LOG} Left as it is: ${!old ? `${OLD} not found` : `${KNBR} not found`}.`);
    return;
  }
  const blockers = [
    !(old.kind === 'invoice' && old.status === 'cancelled' && /\bCMR\b/i.test(old.bill_name)) && `${OLD} isn’t the cancelled CMR invoice`,
    !(knbr.kind === 'invoice' && knbr.status !== 'cancelled' && /\bKNBR\b/i.test(knbr.bill_name)) && `${KNBR} isn’t a live KNBR invoice`,
    knbr.irn && `${KNBR} has an e-invoice IRN`,
    (await maxSerial(knex)) > 3 && `numbers after ${KNBR} are in use`,
    (await knex('gst_payments').where({ document_id: old.id }).first()) && `${OLD} has payments`,
    (await knex('gst_documents').where({ original_id: old.id }).first()) && `a note adjusts ${OLD}`,
  ].filter(Boolean);
  if (blockers.length) {
    console.warn(`${LOG} Left as it is: ${blockers.join('; ')}.`);
    return;
  }

  let backup;
  try {
    backup = await keepBackup('knbr-second');
  } catch (err) {
    console.error(`${LOG} Backup failed (${err.message}), so nothing was changed.`);
    return;
  }

  try {
    await dropTriggers(knex);
    await knex.transaction(async (trx) => {
      await trx('gst_documents').where({ converted_id: old.id }).update({ converted_id: null });
      await trx('gst_document_lines').where({ document_id: old.id }).del();
      await trx('gst_audit').where({ entity_type: 'document', entity_id: old.id }).del();
      await trx('gst_documents').where({ id: old.id }).del();
      await trx('gst_documents').where({ id: knbr.id }).update({ number: OLD, seq: 2, updated_at: stamp() });
      await trx('gst_audit').insert({
        entity_type: 'document', entity_id: knbr.id, action: 'renumbered', user_name: 'System', created_at: stamp(),
        summary: `Renumbered from ${KNBR} to ${OLD}, after the cancelled ${OLD} (${old.bill_name}) was removed at the owner’s request.`,
      });
      await trx('gst_audit').insert({
        entity_type: 'document', entity_id: null, action: 'removed', user_name: 'System', created_at: stamp(),
        summary: `Removed the cancelled ${OLD} to ${old.bill_name} (${inr(old.total)}, dated ${String(old.issue_date).slice(0, 10)}) at the owner’s request, and renumbered ${KNBR} (${knbr.bill_name}) to ${OLD}. Backup kept as ${backup}.`.slice(0, 500),
      });
      const max = await maxSerial(trx);
      const updated = await trx('sequences').where({ name: 'HTG:26-27' }).update({ value: max });
      if (!updated) await trx('sequences').insert({ name: 'HTG:26-27', value: max });
    });
    console.log(`${LOG} Removed the cancelled ${OLD} (${old.bill_name}); ${KNBR} (${knbr.bill_name}) is now ${OLD}. Backup: ${backup}`);
  } catch (err) {
    console.error(`${LOG} Failed and was rolled back (${err.message}). Backup: ${backup}`);
  } finally {
    await createTriggers(knex);
  }
};

// The removed invoice is in the kept backup and the audit log; this isn't undone automatically.
exports.down = async function down() {};
