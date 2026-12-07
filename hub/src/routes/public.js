'use strict';

const express = require('express');
const rateLimit = require('express-rate-limit');
const config = require('../config');
const { db } = require('../db');
const { getSettings } = require('../lib/settings');
const { parseEnquiry, createLead } = require('../lib/leads');
const { homeFor } = require('../lib/auth');
const { upiFor, loadDoc } = require('../lib/docs');
const { recordPayment } = require('../lib/billing');
const { createOrder, verifyPaymentSignature } = require('../lib/razorpay');
const { logActivity } = require('../lib/activity');
const { sendMail } = require('../lib/mailer');
const { formatINR, toPaise } = require('../lib/money');
const { nowSql, todayIST, str, safeEqual, formatDate, formatDateTime } = require('../lib/util');
const offers = require('../lib/offers');
const { renderOfferPdf } = require('../lib/offer-pdf');
const { imageDataUri } = require('../lib/gst/profile');
const { STAFF_ROLES } = require('../lib/auth');

const router = express.Router();

const enquiryLimiter = rateLimit({ windowMs: 60 * 60 * 1000, limit: 20, standardHeaders: 'draft-7', legacyHeaders: false });
const payLimiter = rateLimit({ windowMs: 15 * 60 * 1000, limit: 30, standardHeaders: 'draft-7', legacyHeaders: false });

// Bots fill hidden fields and submit instantly; people don't.
function looksLikeSpam(body) {
  if (body.website_url || body.fax) return true;
  const started = Number(body.started);
  return Boolean(started) && Date.now() - started < 2500;
}

router.get('/', (req, res) => {
  if (req.user) return res.redirect(homeFor(req.user));
  res.render('public/home', { title: 'Haptags Portal' });
});

router.get('/start', (req, res) => {
  res.render('public/start', { title: 'Start your project', values: { service: req.query.service || '' }, errors: {}, started: Date.now() });
});

router.post('/start', enquiryLimiter, async (req, res) => {
  if (looksLikeSpam(req.body)) return res.redirect('/start/thanks');
  const parsed = parseEnquiry(req.body);
  if (parsed.fields) {
    return res.status(422).render('public/start', { title: 'Start your project', values: req.body, errors: parsed.fields, started: Date.now() });
  }
  await createLead(parsed.lead, { source: 'hub-form', sourceDetail: str(req.body.utm_source || req.get('referer'), 255) });
  res.redirect('/start/thanks');
});

router.get('/start/thanks', (req, res) => {
  res.render('public/message', {
    title: 'Thank you', heading: 'Thanks — we’ve got your enquiry',
    body: 'Our team will get back to you within one working day. For anything urgent, message us on WhatsApp.',
    link: { href: res.locals.settings.website, label: 'Back to haptags.com' },
    whatsapp: true,
  });
});

// ---- Lead intake API -------------------------------------------------------------------
// Server-to-server: send header `X-API-Key: <key from Settings>`.
// Browser: allowed from LEAD_ORIGINS (haptags.com) without a key, with spam checks.
function cors(req, res) {
  const origin = req.get('origin');
  if (origin && config.leadOrigins.includes(origin)) {
    res.set('Access-Control-Allow-Origin', origin);
    res.set('Vary', 'Origin');
    res.set('Access-Control-Allow-Methods', 'POST, OPTIONS');
    res.set('Access-Control-Allow-Headers', 'Content-Type, X-API-Key');
    return true;
  }
  return false;
}

router.options('/api/v1/leads', (req, res) => {
  cors(req, res);
  res.sendStatus(204);
});

router.post('/api/v1/leads', enquiryLimiter, async (req, res) => {
  const allowedOrigin = cors(req, res);
  const s = await getSettings();
  const key = req.get('x-api-key');
  const trusted = Boolean(key) && safeEqual(key, s.lead_api_key);
  if (!trusted && !allowedOrigin) return res.status(401).json({ success: false, error: 'Missing or invalid API key.' });
  if (!trusted && looksLikeSpam(req.body)) return res.json({ success: true });
  const parsed = parseEnquiry(req.body || {});
  if (parsed.fields) return res.status(422).json({ success: false, error: 'Please check the highlighted fields.', fields: parsed.fields });
  const source = trusted ? str(req.body.source, 40) || 'website' : 'website';
  const detail = str(req.body.source_detail || req.body.kind || req.body.page, 255);
  const { id, duplicate } = await createLead(parsed.lead, { source, sourceDetail: detail });
  res.status(duplicate ? 200 : 201).json({ success: true, id, duplicate });
});

// Hosting cron backstop: GET /api/v1/cron?key=<CRON_KEY>
router.get('/api/v1/cron', async (req, res) => {
  if (!config.cronKey || !safeEqual(String(req.query.key || ''), config.cronKey)) return res.status(401).json({ ok: false });
  const { runAutomations } = require('../lib/automation');
  res.json({ ok: true, result: await runAutomations() });
});

// ---- Shareable invoice ------------------------------------------------------------------
async function findInvoice(req) {
  const inv = await db('invoices').where({ public_token: req.params.token }).first();
  if (!inv) return null;
  const isStaff = req.user && STAFF_ROLES.includes(req.user.role);
  if (inv.status === 'draft' && !isStaff) return null; // drafts are visible to the team only
  return inv;
}

router.get('/i/:token', async (req, res, next) => {
  const inv = await findInvoice(req);
  if (!inv) return next();
  const data = await loadDoc('invoice', inv);
  const balance = Math.max(0, Number(inv.total) - Number(inv.amount_paid));
  const payable = balance > 0 && !['draft', 'void'].includes(inv.status);
  const payments = await db('payments').where({ invoice_id: inv.id }).whereIn('status', ['confirmed', 'pending']).orderBy('paid_on');
  res.render('public/invoice', {
    layout: 'doc',
    title: `Invoice ${inv.number || '(draft)'}`,
    ...data,
    balance,
    payable,
    payments,
    upi: payable ? await upiFor(inv, balance) : null,
    razorpay: payable && config.razorpay.enabled,
    paid: req.query.paid === '1',
  });
});

router.post('/i/:token/razorpay-order', payLimiter, async (req, res) => {
  const inv = await findInvoice(req);
  if (!inv) return res.status(404).json({ ok: false, error: 'Invoice not found' });
  const balance = Number(inv.total) - Number(inv.amount_paid);
  if (balance <= 0 || inv.status === 'void' || inv.status === 'draft') return res.status(400).json({ ok: false, error: 'Nothing to pay on this invoice.' });
  if (!config.razorpay.enabled) return res.status(400).json({ ok: false, error: 'Online payment is not available.' });
  const s = await getSettings();
  const client = await db('clients').where({ id: inv.client_id }).first();
  const order = await createOrder({ amount: balance, receipt: inv.number, notes: { invoice: inv.number, invoice_id: String(inv.id) } });
  await db('razorpay_orders').insert({ order_id: order.id, invoice_id: inv.id, amount: balance, status: 'created', created_at: nowSql() });
  res.json({
    ok: true,
    key: config.razorpay.keyId,
    order_id: order.id,
    amount: balance,
    currency: 'INR',
    name: s.legal_name,
    description: `Invoice ${inv.number}`,
    prefill: { name: client.contact_name || client.name, email: client.email || '', contact: client.phone || '' },
  });
});

router.post('/i/:token/razorpay-verify', payLimiter, async (req, res) => {
  const inv = await findInvoice(req);
  if (!inv) return res.status(404).json({ ok: false, error: 'Invoice not found' });
  const { razorpay_order_id: orderId, razorpay_payment_id: paymentId, razorpay_signature: signature } = req.body;
  const order = orderId && await db('razorpay_orders').where({ order_id: orderId, invoice_id: inv.id }).first();
  if (!order || !verifyPaymentSignature({ orderId, paymentId, signature })) {
    return res.status(400).json({ ok: false, error: 'We could not verify this payment. If money was debited, it will be reconciled automatically — or contact us.' });
  }
  await recordPayment({
    invoice_id: inv.id, amount: Number(order.amount), method: 'razorpay', reference: paymentId,
    razorpay_payment_id: paymentId, razorpay_order_id: orderId, paid_on: todayIST(),
  });
  await db('razorpay_orders').where({ id: order.id }).update({ status: 'paid' });
  res.json({ ok: true, redirect: `/i/${inv.public_token}?paid=1` });
});

// Client says "I paid by UPI / bank transfer": recorded as pending until the team confirms it.
router.post('/i/:token/report-payment', payLimiter, async (req, res, next) => {
  const inv = await findInvoice(req);
  if (!inv || ['draft', 'void'].includes(inv.status)) return next();
  const amount = toPaise(req.body.amount);
  const reference = str(req.body.reference, 190);
  const method = req.body.method === 'bank_transfer' ? 'bank_transfer' : 'upi';
  if (amount <= 0 || !reference) {
    req.flash('error', 'Please enter the amount you paid and the UPI/UTR reference number.');
    return res.redirect(`/i/${inv.public_token}#pay`);
  }
  await recordPayment({
    invoice_id: inv.id, amount, method, reference, status: 'pending', paid_on: todayIST(),
    notes: 'Reported by client from the invoice page',
  });
  const client = await db('clients').where({ id: inv.client_id }).first();
  await sendMail({
    to: config.notifyEmail,
    subject: `Verify payment: ${formatINR(amount)} from ${client.name} (${inv.number})`,
    related: ['invoice', inv.id],
    heading: 'A client reported a payment',
    lines: ['Check your bank/UPI statement, then confirm the payment in the Haptags Portal so the invoice is marked paid.'],
    rows: [['Client', client.name], ['Invoice', inv.number], ['Amount', formatINR(amount)], ['Method', method === 'upi' ? 'UPI' : 'Bank transfer'], ['Reference', reference]],
    button: { label: 'Review payment', url: `${config.baseUrl}${process.env.ENABLE_ADMIN === '1' ? '/admin/payments?status=pending' : '/team/billing'}` },
  });
  req.flash('success', 'Thank you! We’ll confirm your payment shortly and email you a receipt.');
  res.redirect(`/i/${inv.public_token}`);
});

// ---- Shareable quote --------------------------------------------------------------------
async function findQuote(req) {
  const q = await db('quotes').where({ public_token: req.params.token }).first();
  if (!q) return null;
  const isStaff = req.user && STAFF_ROLES.includes(req.user.role);
  if (q.status === 'draft' && !isStaff) return null;
  return q;
}

router.get('/q/:token', async (req, res, next) => {
  const q = await findQuote(req);
  if (!q) return next();
  const data = await loadDoc('quote', q);
  res.render('public/quote', { layout: 'doc', title: `Quotation ${q.number}`, ...data, canRespond: q.status === 'sent' });
});

router.post('/q/:token/respond', async (req, res, next) => {
  const q = await findQuote(req);
  if (!q) return next();
  if (q.status !== 'sent') {
    req.flash('error', 'This quotation can no longer be changed.');
    return res.redirect(`/q/${q.public_token}`);
  }
  const accept = req.body.decision === 'accept';
  const name = str(req.body.name, 190);
  if (!name) {
    req.flash('error', 'Please type your name to confirm.');
    return res.redirect(`/q/${q.public_token}#respond`);
  }
  const comment = str(req.body.comment, 2000);
  await db('quotes').where({ id: q.id }).update({
    status: accept ? 'accepted' : 'declined', responded_at: nowSql(), responded_by: name, client_comment: comment, updated_at: nowSql(),
  });
  await logActivity('quote', q.id, req.user ? req.user.id : null, 'status', `${accept ? 'Accepted' : 'Declined'} by ${name}${comment ? `: “${comment}”` : ''}`);
  const client = await db('clients').where({ id: q.client_id }).first();
  if (accept && q.lead_id) await db('leads').where({ id: q.lead_id }).update({ status: 'won', updated_at: nowSql() });
  await sendMail({
    to: config.notifyEmail,
    subject: `${accept ? '🎉 Quote accepted' : 'Quote declined'}: ${q.number} — ${client.name} (${formatINR(q.total)})`,
    related: ['quote', q.id],
    heading: accept ? 'Quotation accepted!' : 'Quotation declined',
    lines: [
      `${name} ${accept ? 'accepted' : 'declined'} ${q.number} for ${client.name}.`,
      comment ? `Comment: “${comment}”` : '',
      accept ? 'Next step: convert it to an invoice for the advance and kick off the project.' : 'Consider a follow-up call to understand what would change their mind.',
    ].filter(Boolean),
    rows: [['Quote', q.number], ['Title', q.title], ['Total', formatINR(q.total)]],
    button: { label: 'Open quotation', url: `${config.baseUrl}/admin/quotes/${q.id}` },
  });
  req.flash('success', accept ? 'Thank you! Your acceptance has been recorded — we’ll be in touch with next steps.' : 'Thanks for letting us know. We’ve recorded your response.');
  res.redirect(`/q/${q.public_token}`);
});

// ---- Internship offer letters: the student reads, downloads and accepts or declines ----------
const offerLimiter = rateLimit({ windowMs: 15 * 60 * 1000, limit: 20, standardHeaders: 'draft-7', legacyHeaders: false });

async function findOffer(req) {
  const o = await db('offer_letters').where({ public_token: req.params.token }).first();
  if (!o) return null;
  const isStaff = req.user && STAFF_ROLES.includes(req.user.role);
  if (o.status === 'draft' && !isStaff) return null;
  return o;
}

router.get('/o/:token', async (req, res, next) => {
  const o = await findOffer(req);
  if (!o) return next();
  const [c, logo, signature] = await Promise.all([offers.letterContent(o), imageDataUri('logo'), imageDataUri('signature')]);
  res.render('public/offer', {
    layout: 'doc', title: `Offer letter ${o.number || '(draft)'}`, styles: ['offer'], letter: o, c, logo, signature,
    status: offers.displayStatus(o), isStaff: Boolean(req.user && STAFF_ROLES.includes(req.user.role)),
  });
});

router.get('/o/:token/pdf', async (req, res, next) => {
  const o = await findOffer(req);
  if (!o) return next();
  res.set({
    'Content-Type': 'application/pdf', 'Cache-Control': 'private, no-store',
    'Content-Disposition': `attachment; filename="Offer-letter-${String(o.number || 'draft').replace(/\//g, '-')}.pdf"`,
  });
  res.send(await renderOfferPdf(await offers.letterContent(o)));
});

router.post('/o/:token/respond', offerLimiter, async (req, res, next) => {
  const o = await findOffer(req);
  if (!o) return next();
  const accept = req.body.decision === 'accept';
  if (accept && req.body.agree !== '1') {
    req.flash('error', 'Please tick the box to confirm you have read and accept the terms.');
    return res.redirect(`/o/${o.public_token}#respond`);
  }
  try {
    const updated = await offers.respond(o, { accept, name: str(req.body.name, 190), note: str(req.body.note, 1000), ip: req.ip });
    // A copy of the accepted letter for the student's records.
    if (accept && updated.candidate_email) {
      const pdf = await renderOfferPdf(await offers.letterContent(updated));
      await sendMail({
        to: updated.candidate_email,
        subject: `Your accepted offer letter ${updated.number}`,
        related: ['offer', updated.id],
        heading: 'Welcome aboard!',
        lines: [`Dear ${updated.candidate_name.split(/\s+/)[0]},`, `Thank you for accepting your internship as ${updated.role_title}. A copy of your accepted offer letter is attached for your records.`, 'We look forward to seeing you on your first day.'],
        rows: [['Reference', updated.number], ['Starts', formatDate(updated.start_date)]],
        button: { label: 'View your offer letter', url: offers.offerUrl(updated) },
        attachments: [{ filename: `Offer-letter-${updated.number.replace(/\//g, '-')}.pdf`, content: pdf, contentType: 'application/pdf' }],
      });
    }
    req.flash('success', accept ? 'Thank you! Your acceptance is recorded. A copy of the letter has been emailed to you.' : 'Thank you for letting us know. Your reply is recorded.');
  } catch (err) {
    if (!err.offer) throw err;
    req.flash('error', err.message);
  }
  res.redirect(`/o/${o.public_token}`);
});

// ---- Agreements: the client reads the PDF, draws a signature and signs --------------------------
const agreements = require('../lib/agreements');

const signLimiter = rateLimit({ windowMs: 15 * 60 * 1000, limit: 20, standardHeaders: 'draft-7', legacyHeaders: false });

async function findAgreement(req) {
  if (!/^[a-f0-9]{48}$/.test(req.params.token)) return null;
  const a = await db('agreements').where({ public_token: req.params.token }).first();
  if (!a || a.status === 'void') return null;
  return a;
}

router.get('/a/:token', async (req, res, next) => {
  const a = await findAgreement(req);
  if (!a) return next();
  const isStaff = Boolean(req.user && STAFF_ROLES.includes(req.user.role));
  if (!a.viewed_at && !isStaff) await db('agreements').where({ id: a.id }).update({ viewed_at: nowSql() });
  const client = await db('clients').where({ id: a.client_id }).first();
  // The page shows the PDF in a frame from this site.
  const csp = res.get('Content-Security-Policy');
  if (csp) res.set('Content-Security-Policy', csp.replace(/frame-src([^;]*)/, "frame-src 'self'$1"));
  res.set('Cache-Control', 'private, no-store');
  res.render('public/agreement', {
    layout: 'doc', title: a.title, agreement: a, client, isStaff, scripts: ['agreement'], noindex: true,
  });
});

router.get('/a/:token/pdf', async (req, res, next) => {
  const a = await findAgreement(req);
  if (!a) return next();
  const signed = a.status === 'signed' && a.signed_file_id;
  const file = await agreements.fileData(signed ? a.signed_file_id : a.file_id);
  if (!file) return next();
  const name = `${(a.number || a.title).replace(/[^\w.-]+/g, '-')}${signed ? '-signed' : ''}.pdf`;
  // The signing page shows this PDF in a frame, so only this site may frame it (the site-wide
  // policy refuses all framing).
  res.set('Content-Security-Policy', "frame-ancestors 'self'");
  res.set({
    'Content-Type': 'application/pdf', 'Cache-Control': 'private, no-store', 'X-Robots-Tag': 'noindex',
    'Content-Disposition': `${req.query.download ? 'attachment' : 'inline'}; filename="${name}"`,
  });
  res.send(file.data);
});

router.post('/a/:token/sign', signLimiter, async (req, res, next) => {
  const a = await findAgreement(req);
  if (!a) return next();
  try {
    const { agreement, signedPdf, fileName, client } = await agreements.sign(a, {
      name: req.body.name, title: req.body.title, email: req.body.email, signature: req.body.signature, agree: req.body.agree,
      ip: req.ip, ua: req.get('user-agent'),
    });
    const attachments = [{ filename: fileName, content: signedPdf, contentType: 'application/pdf' }];
    const rows = [['Document', agreement.title], ...(agreement.number ? [['Reference', agreement.number]] : []), ['Signed by', agreement.signer_name], ['Signed at', `${formatDateTime(agreement.signed_at)} IST`]];
    await sendMail({
      to: config.notifyEmail,
      subject: `✍️ Signed: ${agreement.title} — ${client ? client.name : ''}`,
      related: ['client', a.client_id],
      heading: 'Agreement signed',
      lines: [`${agreement.signer_name}${agreement.signer_title ? `, ${agreement.signer_title}` : ''} signed ${agreement.title} online. The signed copy is attached.`],
      rows,
      button: { label: 'Open client', url: `${config.baseUrl}/team/clients/${a.client_id}` },
      attachments,
    });
    const copyTo = agreement.signer_email || (client && client.email);
    if (copyTo) {
      await sendMail({
        to: copyTo,
        subject: `Your signed copy: ${agreement.title}`,
        related: ['client', a.client_id],
        heading: 'Thank you for signing',
        lines: [`Dear ${agreement.signer_name.split(/\s+/)[0]},`, `Thank you for signing ${agreement.title}. Your signed copy is attached for your records.`],
        rows,
        button: { label: 'View the signed document', url: agreements.url(agreement) },
        attachments,
      });
    }
    req.flash('success', 'Signed. Thank you! A signed copy has been emailed to you, and you can download it below.');
  } catch (err) {
    if (!err.agreement) throw err;
    req.flash('error', err.message);
    return res.redirect(`/a/${a.public_token}#sign`);
  }
  res.redirect(`/a/${a.public_token}`);
});

router.post('/a/:token/decline', signLimiter, async (req, res, next) => {
  const a = await findAgreement(req);
  if (!a) return next();
  try {
    await agreements.decline(a, req.body.reason);
    const client = await db('clients').where({ id: a.client_id }).first();
    await sendMail({
      to: config.notifyEmail, subject: `Agreement declined: ${a.title} — ${client ? client.name : ''}`, related: ['client', a.client_id],
      heading: 'Agreement declined', lines: [`${client ? client.name : 'The client'} declined ${a.title}.`, req.body.reason ? `Reason: “${str(req.body.reason, 1000)}”` : ''].filter(Boolean),
      button: { label: 'Open client', url: `${config.baseUrl}/team/clients/${a.client_id}` },
    });
    req.flash('success', 'Thank you for letting us know. We’ll be in touch.');
  } catch (err) {
    if (!err.agreement) throw err;
    req.flash('error', err.message);
  }
  res.redirect(`/a/${a.public_token}`);
});

module.exports = router;
