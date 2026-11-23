'use strict';

// Asked for on 23 Nov 2026: student fee invoices are official GST tax invoices, filed with the
// rest, so they live in GST Invoices under a "Student invoices" tab with a series of their own
// (HTS/26-27/0001…). The nine HTE/26-27/0005 to 0013 from the older Education screen are
// reissued there in order, same date, same ₹2,117.80 + CGST 9% + SGST 9% = ₹2,499, and the old
// HTE rows are voided with a note saying where they went. Only an unpaid HTE invoice still
// exactly as sent (₹2,499, one line, no payment) is moved; anything else is left alone and
// logged, so this is safe to re-run.

const { db } = require('../db');
const docs = require('../lib/gst/documents');
const { getProfile, homeStateCode } = require('../lib/gst/profile');
const { mirror } = require('../lib/gst/clients');
const { audit } = require('../lib/gst/audit');
const { nowSql } = require('../lib/util');

// saveDraft/finalise open transactions of their own, so this migration runs outside knex's.
exports.config = { transaction: false };

const LOG = '[student-gst]';
const NUMBERS = ['0005', '0006', '0007', '0008', '0009', '0010', '0011', '0012', '0013'].map((n) => `HTE/26-27/${n}`);
const TOTAL = 249900;
const SAC = '999293';
const day = (v) => String(v || '').slice(0, 10);
const inr = (paise) => `₹${(Number(paise) / 100).toLocaleString('en-IN', { minimumFractionDigits: 2 })}`;

exports.up = async function up(knex) {
  if (!(await knex.schema.hasTable('gst_documents')) || !(await knex('invoices').whereIn('number', NUMBERS).first())) return;
  const owner = await knex('users').where({ is_active: true }).whereIn('role', ['owner', 'admin'])
    .orderByRaw("CASE WHEN role = 'owner' THEN 0 ELSE 1 END").orderBy('id').first();
  if (!owner) {
    console.warn(`${LOG} No active owner or admin to issue the invoices under; left as it is.`);
    return;
  }
  const who = { id: owner.id, name: 'System', ip: null };
  const profile = await getProfile();
  const item = await knex('gst_items').where({ sac: SAC }).orderBy('id').first();

  for (const number of NUMBERS) {
    const inv = await knex('invoices').where({ number }).first();
    if (!inv) continue;
    if (inv.status === 'void' && /Reissued as /.test(inv.notes || '')) continue; // already moved
    const client = await knex('clients').where({ id: inv.client_id }).first();
    const items = await knex('line_items').where({ doc_type: 'invoice', doc_id: inv.id });
    const blockers = [
      !(client && client.segment === 'student') && 'not a student invoice',
      !['sent', 'overdue'].includes(inv.status) && `status is ${inv.status}`,
      Number(inv.amount_paid) !== 0 && 'a payment is recorded',
      (await knex('payments').where({ invoice_id: inv.id }).first()) && 'it has payment entries',
      Number(inv.total) !== TOTAL && `total is ${inr(inv.total)}, not ${inr(TOTAL)}`,
      items.length !== 1 && `it has ${items.length} lines`,
    ].filter(Boolean);
    if (blockers.length) {
      console.warn(`${LOG} ${number} left as it is: ${blockers.join('; ')}.`);
      continue;
    }
    try {
      const gstClientId = await mirror(client.id);
      const input = {
        client_id: gstClientId,
        issue_date: day(inv.issue_date),
        due_date: day(inv.due_date) || day(inv.issue_date),
        payment_terms: 'Net 7',
        pos_code: homeStateCode(profile), // CGST + SGST for every student, as the owner asked
        currency: 'INR',
        exchange_rate: 1,
        subject: (inv.title || items[0].description || 'Programme fee').slice(0, 255),
        notes: `Reissued from ${number} on the older Education screen; the fee is unchanged.`,
        terms: inv.terms || profile.default_terms || null,
      };
      const lines = [{
        item_id: item ? item.id : null,
        description: (items[0].description || inv.title || 'Programme fee').slice(0, 500),
        sac: items[0].sac || SAC,
        unit: 'Nos',
        quantity: 1,
        rate: Math.round((TOTAL * 100) / 118), // ₹2,117.80: the fee with 18% GST taken out
        discount: 0,
        gst_rate: 18,
      }];
      const docId = await docs.saveDraft({ kind: 'invoice', input, lines, who });
      const doc = await db('gst_documents').where({ id: docId }).first();
      if (Number(doc.total) !== TOTAL) {
        await docs.discard(docId, who);
        console.warn(`${LOG} ${number} left as it is: the GST invoice would total ${inr(doc.total)}, not ${inr(TOTAL)}.`);
        continue;
      }
      let newNumber;
      try {
        newNumber = await docs.finalise(docId, who);
      } catch (err) {
        await docs.discard(docId, who).catch(() => {});
        throw err;
      }
      await knex('invoices').where({ id: inv.id }).update({
        status: 'void', notes: `${inv.notes ? `${inv.notes}\n` : ''}Reissued as ${newNumber} under GST Invoices → Student invoices.`, updated_at: nowSql(),
      });
      await knex('activities').insert({
        entity_type: 'client', entity_id: client.id, user_id: null, kind: 'system', created_at: nowSql(),
        body: `${number} reissued as GST tax invoice ${newNumber} (${inr(TOTAL)}, CGST + SGST included) at the owner’s request; the old invoice is void.`,
      });
      await audit(who, { entity: 'document', id: docId, action: 'reissued', summary: `Reissued from ${number} (older Education screen) at the owner’s request; ${number} is now void.` });
      console.log(`${LOG} ${number} (${client.name}) is now ${newNumber}.`);
    } catch (err) {
      console.error(`${LOG} ${number} could not be reissued: ${err.message}`);
    }
  }
};

// The old numbers are in the notes and the audit log; this isn't undone automatically.
exports.down = async function down() {};
