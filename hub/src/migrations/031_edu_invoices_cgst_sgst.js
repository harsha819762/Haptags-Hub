'use strict';

// Asked for on 23 Nov 2026, right after 030: student fee invoices always carry CGST 9% + SGST 9%,
// never IGST. HTE/26-27/0005 to 0013 had been split as IGST 18% because the students' saved
// states are outside Karnataka; each one still unpaid with IGST is switched to CGST + SGST, same
// total. Safe to re-run: an invoice already on CGST + SGST is skipped.

const LOG = '[edu-cgst-sgst]';
const NUMBERS = ['0005', '0006', '0007', '0008', '0009', '0010', '0011', '0012', '0013'].map((n) => `HTE/26-27/${n}`);
const stamp = () => new Date().toISOString().slice(0, 19).replace('T', ' ');
const inr = (paise) => `₹${(Number(paise) / 100).toLocaleString('en-IN', { minimumFractionDigits: 2 })}`;

exports.up = async function up(knex) {
  await knex.transaction(async (trx) => {
    for (const number of NUMBERS) {
      const inv = await trx('invoices').where({ number }).first();
      if (!inv || inv.tax_mode !== 'inter' || !(Number(inv.igst) > 0)) continue;
      if (Number(inv.amount_paid) !== 0 || (await trx('payments').where({ invoice_id: inv.id }).first())) {
        console.warn(`${LOG} ${number} left as it is: a payment is recorded.`);
        continue;
      }
      const igst = Number(inv.igst);
      const cgst = Math.round(igst / 2);
      const sgst = igst - cgst;
      await trx('invoices').where({ id: inv.id }).update({ tax_mode: 'intra', cgst, sgst, igst: 0, updated_at: stamp() });
      await trx('activities').insert({
        entity_type: 'client', entity_id: inv.client_id, user_id: null, kind: 'system', created_at: stamp(),
        body: `${number} changed from IGST ${inr(igst)} to CGST ${inr(cgst)} + SGST ${inr(sgst)} at the owner’s request; total ${inr(inv.total)} unchanged.`,
      });
      console.log(`${LOG} ${number} is now CGST ${inr(cgst)} + SGST ${inr(sgst)} (was IGST ${inr(igst)}).`);
    }
  });
};

exports.down = async function down() {};
