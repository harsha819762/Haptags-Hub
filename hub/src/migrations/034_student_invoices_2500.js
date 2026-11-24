'use strict';

// Asked for on 24 Nov 2026: HTS/26-27/0001 to 0009 should be ₹2,500 with GST included, not ₹2,499.
// Each is corrected in place (same number and date): ₹2,118.64 + CGST 9% ₹190.68 + SGST 9% ₹190.68
// = ₹2,500.00. They are a day old, unpaid and not yet in a filed GSTR-1, so the owner chose a
// correction over debit notes. Only an invoice still exactly as issued (unpaid, ₹2,499, one line,
// no notes against it) is changed; anything else is left alone and logged, so it is safe to re-run.
// A kept backup comes first and each change is in the audit log.

const { keepBackup } = require('../lib/gst/backup');
const { computeDocument } = require('../lib/gst/tax');
const { refreshSettlement } = require('../lib/gst/documents');

exports.config = { transaction: false };

const LOG = '[student-2500]';
const NUMBERS = Array.from({ length: 9 }, (_, i) => `HTS/26-27/${String(i + 1).padStart(4, '0')}`);
const OLD_TOTAL = 249900;
const NEW_TOTAL = 250000;
const RATE = 18;
const stamp = () => new Date().toISOString().slice(0, 19).replace('T', ' ');
const inr = (paise) => `₹${(Number(paise) / 100).toLocaleString('en-IN', { minimumFractionDigits: 2 })}`;

exports.up = async function up(knex) {
  if (!(await knex.schema.hasTable('gst_documents'))) return;
  const todo = [];
  for (const number of NUMBERS) {
    const doc = await knex('gst_documents').where({ number }).first();
    if (!doc || Number(doc.total) === NEW_TOTAL) continue;
    const lines = await knex('gst_document_lines').where({ document_id: doc.id });
    const blockers = [
      !(doc.kind === 'invoice' && doc.status === 'unpaid') && `status is ${doc.status}`,
      Number(doc.total) !== OLD_TOTAL && `total is ${inr(doc.total)}, not ${inr(OLD_TOTAL)}`,
      doc.supply_type !== 'intra' && 'it isn’t CGST + SGST',
      lines.length !== 1 && `it has ${lines.length} lines`,
      (await knex('gst_payments').where({ document_id: doc.id }).first()) && 'it has payments',
      (await knex('gst_documents').where({ original_id: doc.id }).first()) && 'a note adjusts it',
      doc.irn && 'it has an e-invoice IRN',
    ].filter(Boolean);
    if (blockers.length) console.warn(`${LOG} ${number} left as it is: ${blockers.join('; ')}.`);
    else todo.push({ doc, line: lines[0] });
  }
  if (!todo.length) return;

  let backup;
  try {
    backup = await keepBackup('student-price');
  } catch (err) {
    console.error(`${LOG} Backup failed (${err.message}), so nothing was changed.`);
    return;
  }

  for (const { doc, line } of todo) {
    const rate = Math.round((NEW_TOTAL * 100) / (100 + RATE)); // ₹2,118.64
    const t = computeDocument([{ quantity: 1, rate, discount: 0, gst_rate: RATE }], { supplyType: 'intra', currency: 'INR', exchangeRate: 1 });
    if (t.total !== NEW_TOTAL) {
      console.warn(`${LOG} ${doc.number} left as it is: it would total ${inr(t.total)}.`);
      continue;
    }
    const l = t.lines[0];
    try {
      await knex.transaction(async (trx) => {
        const now = stamp();
        await trx('gst_document_lines').where({ id: line.id }).update({
          quantity: 1, rate, gross: l.gross, discount: 0, taxable: l.taxable, gst_rate: RATE, cgst: l.cgst, sgst: l.sgst, igst: 0, total: l.total,
        });
        const patch = { updated_at: now };
        for (const k of ['gross', 'discount', 'taxable', 'cgst', 'sgst', 'igst', 'round_off', 'total', 'inr_taxable', 'inr_cgst', 'inr_sgst', 'inr_igst', 'inr_total']) patch[k] = t[k];
        await trx('gst_documents').where({ id: doc.id }).update(patch);
        await refreshSettlement(trx, doc.id);
        await trx('gst_audit').insert({
          entity_type: 'document', entity_id: doc.id, action: 'corrected', user_name: 'System', created_at: now,
          summary: `Price corrected at the owner’s request: ${inr(OLD_TOTAL)} → ${inr(NEW_TOTAL)} (taxable ${inr(doc.taxable)} → ${inr(t.taxable)}, CGST + SGST ${inr(Number(doc.cgst) + Number(doc.sgst))} → ${inr(t.cgst + t.sgst)}). Backup kept as ${backup}.`.slice(0, 500),
        });
      });
      console.log(`${LOG} ${doc.number} (${doc.bill_name}) is now ${inr(t.taxable)} + CGST ${inr(t.cgst)} + SGST ${inr(t.sgst)} = ${inr(t.total)}.`);
    } catch (err) {
      console.error(`${LOG} ${doc.number} could not be corrected: ${err.message}`);
    }
  }
};

// The old figures are in the kept backup and the audit log; this isn't undone automatically.
exports.down = async function down() {};
