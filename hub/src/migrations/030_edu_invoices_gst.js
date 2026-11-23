'use strict';

// Asked for on 23 Nov 2026: student fee invoices carry 18% GST, with the fee as the GST-inclusive
// price, so ₹2,499 is ₹2,117.80 + ₹381.20 GST.
//
// 1. From now on: student invoices only charge GST when the company GSTIN is saved under Settings
//    and the Education GST rate isn't 0. A blank GSTIN is filled from the GST Business Profile and
//    a 0 rate becomes 18.
// 2. HTE/26-27/0005 to 0013 went out at ₹2,499 with no GST. Each one that is still exactly that
//    (a student invoice, unpaid, ₹2,499, no tax, one line) is re-split into fee + 18% GST with the
//    same total: CGST + SGST for Karnataka or an unknown state, IGST for another state. Anything
//    else is left alone and logged, so it is safe to re-run.

const { computeTotals } = require('../lib/money');

const LOG = '[edu-gst]';
const PROFILE_GSTIN = '29AASFH7857G1ZK'; // the GST Business Profile's default, when no row overrides it
const NUMBERS = ['0005', '0006', '0007', '0008', '0009', '0010', '0011', '0012', '0013'].map((n) => `HTE/26-27/${n}`);
const TOTAL = 249900;
const RATE = 18;
const stamp = () => new Date().toISOString().slice(0, 19).replace('T', ' ');
const inr = (paise) => `₹${(Number(paise) / 100).toLocaleString('en-IN', { minimumFractionDigits: 2 })}`;

async function setting(trx, key) {
  const row = await trx('settings').where({ key }).first();
  return row ? row.value : undefined;
}

async function saveSetting(trx, key, value) {
  const updated = await trx('settings').where({ key }).update({ value });
  if (!updated) await trx('settings').insert({ key, value });
}

exports.up = async function up(knex) {
  await knex.transaction(async (trx) => {
    if (!(await setting(trx, 'gstin'))) {
      const profile = (await trx.schema.hasTable('gst_profile')) ? await trx('gst_profile').where({ key: 'gstin' }).first() : null;
      const gstin = (profile && profile.value) || PROFILE_GSTIN;
      await saveSetting(trx, 'gstin', gstin);
      console.log(`${LOG} Company GSTIN set to ${gstin}, so new invoices charge GST.`);
    }
    const eduRate = await setting(trx, 'edu_gst_rate');
    if (eduRate !== undefined && !(Number(eduRate) > 0)) {
      await saveSetting(trx, 'edu_gst_rate', String(RATE));
      console.log(`${LOG} Education GST rate set to ${RATE}%.`);
    }
    const home = ((await setting(trx, 'state')) || 'Karnataka').toLowerCase();
    const sac = (await setting(trx, 'edu_sac')) || '999293';

    for (const number of NUMBERS) {
      const inv = await trx('invoices').where({ number }).first();
      if (!inv) continue;
      const tax = Number(inv.cgst) + Number(inv.sgst) + Number(inv.igst);
      if (tax > 0) continue; // already has GST
      const client = await trx('clients').where({ id: inv.client_id }).first();
      const items = await trx('line_items').where({ doc_type: 'invoice', doc_id: inv.id });
      const blockers = [
        !(client && client.segment === 'student') && 'not a student invoice',
        !['sent', 'overdue'].includes(inv.status) && `status is ${inv.status}`,
        Number(inv.amount_paid) !== 0 && 'a payment is recorded',
        (await trx('payments').where({ invoice_id: inv.id }).first()) && 'it has payment entries',
        (Number(inv.total) !== TOTAL || Number(inv.discount) !== 0) && `total is ${inr(inv.total)}, not ${inr(TOTAL)}`,
        items.length !== 1 && `it has ${items.length} lines`,
        client && client.country && client.country.toLowerCase() !== 'india' && 'the student is outside India',
      ].filter(Boolean);
      if (blockers.length) {
        console.warn(`${LOG} ${number} left as it is: ${blockers.join('; ')}.`);
        continue;
      }
      const taxMode = client.state && client.state.toLowerCase() !== home ? 'inter' : 'intra';
      const item = items[0];
      const rate = Math.round((TOTAL * 100) / (100 + RATE) / (Number(item.quantity) || 1));
      const totals = computeTotals([{ quantity: Number(item.quantity) || 1, rate }], { taxMode, gstRate: RATE, discount: 0 });
      if (totals.total !== TOTAL) {
        console.warn(`${LOG} ${number} left as it is: fee + GST comes to ${inr(totals.total)}, not ${inr(TOTAL)}.`);
        continue;
      }
      await trx('line_items').where({ id: item.id }).update({ rate, amount: totals.subtotal, sac: item.sac || sac });
      await trx('invoices').where({ id: inv.id }).update({
        tax_mode: taxMode, gst_rate: RATE, place_of_supply: inv.place_of_supply || client.state || null,
        subtotal: totals.subtotal, cgst: totals.cgst, sgst: totals.sgst, igst: totals.igst, total: totals.total, updated_at: stamp(),
      });
      await trx('activities').insert({
        entity_type: 'client', entity_id: client.id, user_id: null, kind: 'system', created_at: stamp(),
        body: `${number} re-split at the owner’s request: ${inr(totals.subtotal)} + ${RATE}% GST ${inr(totals.total - totals.subtotal)} = ${inr(totals.total)} (was ${inr(TOTAL)} with no GST).`,
      });
      console.log(`${LOG} ${number} (${client.name}) is now ${inr(totals.subtotal)} + ${taxMode === 'inter' ? 'IGST' : 'CGST + SGST'} ${inr(totals.total - totals.subtotal)} = ${inr(totals.total)}.`);
    }
  });
};

// The old figures are in the activity log; this isn't undone automatically.
exports.down = async function down() {};
