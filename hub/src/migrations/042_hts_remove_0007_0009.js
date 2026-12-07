'use strict';

// One-off, asked for on 7 Dec 2026: the three unpaid student invoices HTS/26-27/0007 (Palakonda
// Ajay), 0008 (Dasari Bharath Kumar) and 0009 (Kalingir subhash), each ₹2,500 dated 22 Nov 2026,
// are removed, and B Shashank's HTS/26-27/0010 (₹999, paid, from an LMS order on 5 Dec) becomes
// HTS/26-27/0007, so the series has no gap and the next student invoice is 0008. The owner
// confirmed November's GSTR-1 was not yet filed.
//
// It acts only on exactly that state: 0007–0009 unpaid invoices to those students with no active
// payment, note or IRN; 0010 B Shashank's invoice with no IRN; and no HTS number after 0010.
// Anything else is left alone and logged. A kept backup comes first; the safety triggers are
// lifted only for this and put straight back; each change is in the audit log. The old HTE
// invoices these three were reissued from keep a note that the reissue was removed.

const { createTriggers, dropTriggers } = require('../lib/gst/triggers');
const { keepBackup } = require('../lib/gst/backup');

// DROP TRIGGER commits on MySQL, so this migration manages its own transaction.
exports.config = { transaction: false };

const HEAD = 'HTS/26-27/';
const REMOVE = [
  { number: `${HEAD}0007`, name: /palakonda/i },
  { number: `${HEAD}0008`, name: /dasari/i },
  { number: `${HEAD}0009`, name: /kalingir/i },
];
const KEEP = { number: `${HEAD}0010`, name: /shashank/i };
const TARGET = `${HEAD}0007`;
const LOG = '[hts-remove-0007-0009]';
const stamp = () => new Date().toISOString().slice(0, 19).replace('T', ' ');
const inr = (paise) => `₹${(Number(paise) / 100).toLocaleString('en-IN', { minimumFractionDigits: 2 })}`;

/** Highest serial used in HTS/26-27. */
async function maxSerial(q) {
  const numbers = [
    ...(await q('invoices').where('number', 'like', `${HEAD}%`).pluck('number')),
    ...(await q('gst_documents').where('number', 'like', `${HEAD}%`).pluck('number')),
  ];
  return numbers.reduce((m, n) => (/^\d+$/.test(n.slice(HEAD.length)) ? Math.max(m, Number(n.slice(HEAD.length))) : m), 0);
}

exports.up = async function up(knex) {
  if (!(await knex.schema.hasTable('gst_documents'))) return;
  const keep = await knex('gst_documents').where({ number: KEEP.number }).first();
  if (!keep) return; // already done, or never applied here
  const olds = [];
  const blockers = [];
  for (const r of REMOVE) {
    const d = await knex('gst_documents').where({ number: r.number }).first();
    if (!d) { blockers.push(`${r.number} is missing`); continue; }
    if (!(d.kind === 'invoice' && r.name.test(d.bill_name || ''))) blockers.push(`${r.number} isn’t the expected student’s invoice`);
    if (['paid', 'partially_paid'].includes(d.status)) blockers.push(`${r.number} is ${d.status}`);
    if (d.irn) blockers.push(`${r.number} has an e-invoice IRN`);
    if (await knex('gst_payments').where({ document_id: d.id, status: 'active' }).first()) blockers.push(`${r.number} has a payment`);
    if (await knex('gst_documents').where({ original_id: d.id }).first()) blockers.push(`a note adjusts ${r.number}`);
    olds.push(d);
  }
  if (!(keep.kind === 'invoice' && KEEP.name.test(keep.bill_name || ''))) blockers.push(`${KEEP.number} isn’t B Shashank’s invoice`);
  if (keep.irn) blockers.push(`${KEEP.number} has an e-invoice IRN`);
  if ((await maxSerial(knex)) > 10) blockers.push(`numbers after ${KEEP.number} are in use`);
  if (blockers.length) {
    console.warn(`${LOG} Left as it is: ${blockers.join('; ')}.`);
    return;
  }

  let backup;
  try {
    backup = await keepBackup('hts-remove');
  } catch (err) {
    console.error(`${LOG} Backup failed (${err.message}), so nothing was changed.`);
    return;
  }

  const ids = olds.map((d) => d.id);
  try {
    await dropTriggers(knex);
    await knex.transaction(async (trx) => {
      const now = stamp();
      await trx('gst_documents').whereIn('converted_id', ids).update({ converted_id: null });
      await trx('gst_payments').whereIn('document_id', ids).del(); // only reversed ones can be left
      await trx('gst_document_lines').whereIn('document_id', ids).del();
      await trx('gst_audit').where({ entity_type: 'document' }).whereIn('entity_id', ids).del();
      if (await trx.schema.hasTable('lms_invoices')) await trx('lms_invoices').whereIn('document_id', ids).del();
      await trx('gst_documents').whereIn('id', ids).del();

      // The voided HTE invoices these were reissued from point at the removed numbers.
      for (const d of olds) {
        const hte = await trx('invoices').where('notes', 'like', `%Reissued as ${d.number} %`);
        for (const inv of hte) {
          await trx('invoices').where({ id: inv.id }).update({
            notes: `${inv.notes}\n${d.number} was removed on 7 Dec 2026 at the owner’s request.`, updated_at: now,
          });
        }
      }

      await trx('gst_documents').where({ id: keep.id }).update({ number: TARGET, seq: 7, updated_at: now });
      await trx('gst_audit').insert({
        entity_type: 'document', entity_id: keep.id, action: 'renumbered', user_name: 'System', created_at: now,
        summary: `Renumbered from ${KEEP.number} to ${TARGET} at the owner’s request, after the unpaid ${HEAD}0007–0009 were removed.`,
      });
      await trx('gst_audit').insert({
        entity_type: 'document', entity_id: null, action: 'removed', user_name: 'System', created_at: now,
        summary: `Removed at the owner’s request (November GSTR-1 not yet filed): ${olds.map((d) => `${d.number} ${d.bill_name} ${inr(d.total)}`).join('; ')}. ${KEEP.number} (${keep.bill_name}) is now ${TARGET}. Backup kept as ${backup}.`.slice(0, 500),
      });
      const max = await maxSerial(trx);
      const updated = await trx('sequences').where({ name: 'HTS:26-27' }).update({ value: max });
      if (!updated) await trx('sequences').insert({ name: 'HTS:26-27', value: max });
    });
    console.log(`${LOG} Removed ${olds.map((d) => `${d.number} (${d.bill_name})`).join(', ')}; ${KEEP.number} (${keep.bill_name}) is now ${TARGET}. Backup: ${backup}`);
  } catch (err) {
    console.error(`${LOG} Failed and was rolled back (${err.message}). Backup: ${backup}`);
  } finally {
    await createTriggers(knex);
  }
};

// The removed invoices are in the kept backup and the audit log; this isn't undone automatically.
exports.down = async function down() {};
