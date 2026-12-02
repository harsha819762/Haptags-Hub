'use strict';

// Asked for on 2 Dec 2026: HTS/26-27/0004 (Shaik Abdul Kalam) goes back to ₹2,499, the amount
// the student paid: ₹2,117.80 + CGST 9% ₹190.60 + SGST 9% ₹190.60. Corrected in place (same number
// and date) like 034 and 035. Only acts while the invoice is still ₹2,500 with one line and no notes
// against it, so it is safe to re-run. A payment already recorded is kept, and the settlement is
// worked out again (₹2,499 paid then settles it). A kept backup comes first; the change is in the
// audit log.

const { keepBackup } = require('../lib/gst/backup');
const { computeDocument } = require('../lib/gst/tax');
const { refreshSettlement } = require('../lib/gst/documents');

exports.config = { transaction: false };

const LOG = '[hts-0004]';
const NUMBER = 'HTS/26-27/0004';
const OLD_TOTAL = 250000;
const NEW_TOTAL = 249900;
const RATE = 18;
const stamp = () => new Date().toISOString().slice(0, 19).replace('T', ' ');
const inr = (paise) => `₹${(Number(paise) / 100).toLocaleString('en-IN', { minimumFractionDigits: 2 })}`;

exports.up = async function up(knex) {
  if (!(await knex.schema.hasTable('gst_documents'))) return;
  const doc = await knex('gst_documents').where({ number: NUMBER }).first();
  if (!doc || Number(doc.total) === NEW_TOTAL) return;
  const lines = await knex('gst_document_lines').where({ document_id: doc.id });
  const blockers = [
    !(doc.kind === 'invoice' && ['unpaid', 'partially_paid', 'paid'].includes(doc.status)) && `status is ${doc.status}`,
    Number(doc.total) !== OLD_TOTAL && `total is ${inr(doc.total)}, not ${inr(OLD_TOTAL)}`,
    doc.supply_type !== 'intra' && 'it isn’t CGST + SGST',
    lines.length !== 1 && `it has ${lines.length} lines`,
    (await knex('gst_documents').where({ original_id: doc.id }).first()) && 'a note adjusts it',
    doc.irn && 'it has an e-invoice IRN',
  ].filter(Boolean);
  if (blockers.length) {
    console.warn(`${LOG} ${NUMBER} left as it is: ${blockers.join('; ')}.`);
    return;
  }

  let backup;
  try {
    backup = await keepBackup('hts-four');
  } catch (err) {
    console.error(`${LOG} Backup failed (${err.message}), so nothing was changed.`);
    return;
  }

  const rate = Math.round((NEW_TOTAL * 100) / (100 + RATE)); // ₹2,117.80
  const t = computeDocument([{ quantity: 1, rate, discount: 0, gst_rate: RATE }], { supplyType: 'intra', currency: 'INR', exchangeRate: 1 });
  if (t.total !== NEW_TOTAL) {
    console.warn(`${LOG} ${NUMBER} left as it is: it would total ${inr(t.total)}.`);
    return;
  }
  const l = t.lines[0];
  try {
    await knex.transaction(async (trx) => {
      const now = stamp();
      await trx('gst_document_lines').where({ id: lines[0].id }).update({
        quantity: 1, rate, gross: l.gross, discount: 0, taxable: l.taxable, gst_rate: RATE, cgst: l.cgst, sgst: l.sgst, igst: 0, total: l.total,
      });
      const patch = { updated_at: now };
      for (const k of ['gross', 'discount', 'taxable', 'cgst', 'sgst', 'igst', 'round_off', 'total', 'inr_taxable', 'inr_cgst', 'inr_sgst', 'inr_igst', 'inr_total']) patch[k] = t[k];
      await trx('gst_documents').where({ id: doc.id }).update(patch);
      await refreshSettlement(trx, doc.id);
      await trx('gst_audit').insert({
        entity_type: 'document', entity_id: doc.id, action: 'corrected', user_name: 'System', created_at: now,
        summary: `Price corrected at the owner’s request to what the student paid: ${inr(OLD_TOTAL)} → ${inr(NEW_TOTAL)} (taxable ${inr(t.taxable)}, CGST ${inr(t.cgst)} + SGST ${inr(t.sgst)}). Backup kept as ${backup}.`.slice(0, 500),
      });
    });
    const after = await knex('gst_documents').where({ id: doc.id }).first();
    console.log(`${LOG} ${NUMBER} (${doc.bill_name}) is now ${inr(t.taxable)} + CGST ${inr(t.cgst)} + SGST ${inr(t.sgst)} = ${inr(t.total)}; ${after.status}, balance ${inr(after.balance)}.`);
  } catch (err) {
    console.error(`${LOG} ${NUMBER} could not be corrected: ${err.message}`);
  }
};

exports.down = async function down() {};
