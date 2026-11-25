'use strict';

// Termination letters for employees (owners and admins only). The wording follows the Haptags
// employment agreement: notice (clause 6), final settlement and the revenue share (clause 3),
// return of property, confidentiality and non-solicitation (clause 5). A letter is a draft until
// it is issued, which numbers it (TL/26-27/0001) and freezes the signatory.

const { db } = require('../db');
const { getSettings } = require('./settings');
const { company } = require('./offers');
const { formatDate, financialYear, nowSql, todayIST, str, isDate } = require('./util');

const REASONS = {
  probation: 'End of employment during probation (7 days’ notice)',
  notice: 'Termination with 30 days’ notice',
  misconduct: 'Termination for serious misconduct (with immediate effect)',
  resignation: 'Acceptance of resignation',
  mutual: 'End of employment by mutual agreement',
};

/** Reads the form. Returns { values, errors }. */
function parseForm(body) {
  const v = {
    user_id: Number(body.user_id) || null,
    employee_name: str(body.employee_name, 190),
    designation: str(body.designation, 190),
    employee_address: str(body.employee_address, 500),
    joined_on: isDate(body.joined_on) ? body.joined_on : null,
    agreement_date: isDate(body.agreement_date) ? body.agreement_date : null,
    letter_date: isDate(body.letter_date) ? body.letter_date : todayIST(),
    last_working_day: isDate(body.last_working_day) ? body.last_working_day : null,
    reason: REASONS[body.reason] ? body.reason : '',
    resignation_date: isDate(body.resignation_date) ? body.resignation_date : null,
    details: str(body.details, 3000),
  };
  const errors = {};
  if (!v.employee_name) errors.employee_name = 'Whose letter is this?';
  if (!v.reason) errors.reason = 'Choose why employment is ending.';
  if (!v.last_working_day) errors.last_working_day = 'Enter the last working day.';
  else if (v.last_working_day < v.letter_date && v.reason !== 'resignation' && v.reason !== 'mutual') errors.last_working_day = 'The last working day can’t be before the letter date.';
  if (v.reason === 'misconduct' && !v.details) errors.details = 'Say briefly what the misconduct was. It is printed in the letter.';
  if (v.reason === 'resignation' && !v.resignation_date) errors.resignation_date = 'Enter the date of their resignation.';
  return { values: v, errors };
}

/** The opening paragraph, by reason. */
function opening(l, co) {
  const agreement = l.agreement_date ? `your Employment Agreement with ${co.legal_name} dated ${formatDate(l.agreement_date)}` : `your Employment Agreement with ${co.legal_name}`;
  const lwd = formatDate(l.last_working_day);
  switch (l.reason) {
    case 'probation':
      return `This letter is to inform you that, in accordance with clause 6.1 of ${agreement}, ${co.legal_name} has decided to end your employment during your probation period. This letter is your 7 days’ written notice, and your last working day will be ${lwd}.`;
    case 'notice':
      return `This letter is to inform you that, in accordance with clause 6.2 of ${agreement}, ${co.legal_name} is ending your employment. This letter is your written notice, and your last working day will be ${lwd}.`;
    case 'misconduct':
      return `This letter is to inform you that, in accordance with clause 6.3 of ${agreement}, ${co.legal_name} is ending your employment with immediate effect for serious misconduct. Your last working day is ${lwd}.`;
    case 'resignation':
      return `We acknowledge your resignation dated ${formatDate(l.resignation_date)} and accept it in accordance with ${agreement}. Your last working day will be ${lwd}.`;
    default:
      return `As discussed and agreed between us, your employment with ${co.legal_name} under ${agreement} will end by mutual agreement. Your last working day will be ${lwd}.`;
  }
}

/** Everything the PDF needs (the offer-letter renderer lays it out). */
async function letterContent(l) {
  const s = await getSettings();
  const co = await company();
  const issued = l.status === 'issued';
  const first = String(l.employee_name).trim().split(/\s+/)[0];
  const details = [
    ['Employee', l.employee_name],
    l.designation && ['Designation', l.designation],
    l.joined_on && ['Date of joining', formatDate(l.joined_on)],
    ['Basis', REASONS[l.reason]],
    l.reason === 'resignation' && l.resignation_date && ['Resignation received', formatDate(l.resignation_date)],
    ['Last working day', formatDate(l.last_working_day)],
  ].filter(Boolean);
  const terms = [
    { heading: 'Final settlement', text: `${co.legal_name} will pay your fixed payout up to your last working day, and any revenue share due to you under clause 3 of your agreement, less any amounts you owe the Firm, within the time required by law. All payments are subject to tax deduction at source.` },
    { heading: 'Revenue share after you leave', text: 'You will receive the revenue share only on Employee-Generated Revenue that the Firm actually receives up to 3 months after your last working day. No share is due on invoices that remain unpaid, and any refund or credit will be adjusted.' },
    { heading: 'Return of property', text: 'On or before your last working day, please return all property, files, documents, devices, access cards and passwords of the Firm and its clients, and hand over your work and client contacts to the person the Firm names.' },
    { heading: 'Confidentiality', text: 'Your duty to keep the Firm’s and its clients’ information confidential continues after your employment ends. All work you created during your employment belongs to the Firm.' },
    { heading: 'Non-solicitation', text: 'For 12 months after your last working day, you must not directly or indirectly solicit or take away the Firm’s clients (including the client you were assigned to) or its employees with whom you dealt.' },
    { heading: 'Client money', text: 'You must not collect or receive any money from the Firm’s clients from today. All payments go directly to the Firm’s bank account.' },
  ];
  if (l.reason !== 'misconduct') terms.push({ heading: 'Relieving letter', text: 'Once the handover is complete, the Firm will issue your relieving letter and experience certificate.' });
  const intro = [opening(l, co)];
  if (l.details) intro.push(l.reason === 'misconduct' ? `The reason for this decision: ${l.details}` : l.details);
  return {
    company: co,
    title: 'Termination Letter',
    reference: l.number || 'Draft, not yet issued',
    date: formatDate(l.letter_date),
    to: [l.employee_name, l.designation, l.employee_address].filter(Boolean),
    subject: l.reason === 'resignation' ? 'Acceptance of resignation and relieving terms' : 'Termination of employment',
    salutation: `Dear ${first},`,
    intro,
    details,
    joining: '',
    termsLabel: 'What happens next',
    terms,
    closing: [
      l.reason === 'misconduct'
        ? 'Please contact us if you have any questions about your final settlement.'
        : `We thank you for your contribution to ${co.brand} and wish you the very best for the future. Please contact us if you have any questions about your final settlement.`,
    ],
    signoff: {
      lead: 'Yours sincerely,', company: `For ${co.legal_name}`,
      name: issued ? l.signatory_name : s.offer_signatory_name,
      designation: (issued ? l.signatory_designation : s.offer_signatory_designation) || 'Authorised Signatory',
    },
    acceptance: {
      heading: 'Acknowledgement by the employee',
      text: `I, ${l.employee_name}, acknowledge receipt of this letter.`,
      accepted: null,
    },
    status: issued ? 'issued' : 'draft',
  };
}

/** Numbers and issues a draft. Returns the number. */
async function issue(id) {
  const s = await getSettings();
  return db.transaction(async (trx) => {
    const l = await trx('termination_letters').where({ id }).first();
    if (!l || l.status !== 'draft') return l && l.number;
    const head = `TL/${financialYear(String(l.letter_date).slice(0, 10))}/`;
    const taken = await trx('termination_letters').where('number', 'like', `${head}%`).pluck('number');
    const seq = taken.reduce((m, n) => Math.max(m, Number(n.slice(head.length)) || 0), 0) + 1;
    const number = `${head}${String(seq).padStart(4, '0')}`;
    await trx('termination_letters').where({ id }).update({
      number, status: 'issued', issued_at: nowSql(), signatory_name: s.offer_signatory_name, signatory_designation: s.offer_signatory_designation, updated_at: nowSql(),
    });
    return number;
  });
}

module.exports = { REASONS, parseForm, letterContent, issue };
