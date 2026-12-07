'use strict';

// Agreements signed online: a PDF uploaded on a client's page, a private link for the client, and
// a signed copy (signature stamped in the agreed box, a short line on every page, and an audit
// page with who signed, when, from where, and the original file's SHA-256).

const crypto = require('crypto');
const { PDFDocument, StandardFonts, rgb } = require('pdf-lib');
const config = require('../config');
const { db } = require('../db');
const { nowSql, randomToken, formatDateTime, str, isEmail } = require('./util');
const { logActivity } = require('./activity');

const MAX_PDF = 15 * 1024 * 1024;
const NAVY = rgb(17 / 255, 26 / 255, 46 / 255);
const MUTED = rgb(0.42, 0.45, 0.52);

class AgreementError extends Error {
  constructor(message) {
    super(message);
    this.agreement = true;
  }
}

const url = (a) => `${config.baseUrl}/a/${a.public_token}`;
const sha = (buf) => crypto.createHash('sha256').update(buf).digest('hex');
// The standard PDF fonts only cover Latin-1; anything else is shown as '?'.
const latin = (s) => String(s || '').replace(/[‘’]/g, "'").replace(/[“”]/g, '"').replace(/[–—]/g, '-').replace(/[^\x20-\x7E\xA0-\xFF]/g, '?');

/** "4,160,560,120,46" -> { page, x, y, w, h } (points, from the top-left), or null. */
function parseBox(v) {
  const n = String(v || '').split(',').map((x) => Number(x.trim()));
  if (n.length !== 5 || n.some((x) => !Number.isFinite(x) || x < 0)) return null;
  const [page, x, y, w, h] = n;
  return page >= 1 && w >= 20 && h >= 10 ? { page: Math.floor(page), x, y, w, h } : null;
}

async function create(clientId, { title, number, signBox, signerHint, data, name }, user) {
  if (!Buffer.isBuffer(data) || !data.length) throw new AgreementError('The file is empty.');
  if (data.length > MAX_PDF) throw new AgreementError('The PDF is larger than 15 MB.');
  if (data.subarray(0, 5).toString('latin1') !== '%PDF-') throw new AgreementError('Upload a PDF file.');
  let pages;
  try {
    pages = (await PDFDocument.load(data, { updateMetadata: false })).getPageCount();
  } catch {
    throw new AgreementError('That PDF could not be read. Export it again and retry.');
  }
  const box = signBox ? parseBox(signBox) : null;
  if (signBox && !box) throw new AgreementError('Signature position must be page, x, y, width, height (points from the top-left).');
  if (box && box.page > pages) throw new AgreementError(`The PDF has ${pages} pages, so the signature can’t go on page ${box.page}.`);
  const now = nowSql();
  const [fileId] = await db('files').insert({
    name: str(name, 190) || 'agreement.pdf', mime: 'application/pdf', size: data.length, data, uploaded_by: user ? user.id : null, created_at: now,
  });
  const row = {
    client_id: clientId, title: str(title, 190) || 'Agreement', number: str(number, 60) || null, file_id: Array.isArray(fileId) ? fileId[0] : fileId,
    sha256: sha(data), sign_box: box ? [box.page, box.x, box.y, box.w, box.h].join(',') : null, signer_hint: str(signerHint, 190) || null,
    public_token: randomToken(24), status: 'sent', created_by: user ? user.id : null, created_at: now, updated_at: now,
  };
  const [id] = await db('agreements').insert(row);
  const a = await db('agreements').where({ id: Array.isArray(id) ? id[0] : id }).first();
  await logActivity('client', clientId, user ? user.id : null, 'system', `Agreement “${a.title}”${a.number ? ` (${a.number})` : ''} added for online signing.`);
  return a;
}

const fileData = async (id) => (id ? db('files').where({ id }).first() : null);

/** The signed copy: signature in its box, a footer line on every page, and the audit page. */
async function buildSigned(a, original, sig) {
  const pdf = await PDFDocument.load(original, { updateMetadata: false });
  const font = await pdf.embedFont(StandardFonts.Helvetica);
  const bold = await pdf.embedFont(StandardFonts.HelveticaBold);
  const png = await pdf.embedPng(Buffer.from(sig.signature.split(',')[1], 'base64'));
  const when = `${formatDateTime(sig.signed_at)} IST`;
  const who = latin([sig.signer_name, sig.signer_title].filter(Boolean).join(', '));
  const ref = `Ref ${a.public_token.slice(0, 12)}`;

  const box = parseBox(a.sign_box);
  if (box) {
    const page = pdf.getPage(box.page - 1);
    const { height } = page.getSize();
    const scale = Math.min(box.w / png.width, box.h / png.height);
    const w = png.width * scale;
    const h = png.height * scale;
    page.drawImage(png, { x: box.x + (box.w - w) / 2, y: height - box.y - box.h + (box.h - h) / 2, width: w, height: h });
    page.drawText(latin(`${sig.signer_name} · ${when}`), { x: box.x, y: height - box.y - box.h - 22, size: 7.5, font: bold, color: NAVY });
  }

  const footer = latin(`Signed electronically by ${who} on ${when} · ${ref}`);
  pdf.getPages().forEach((page) => {
    const { width } = page.getSize();
    const size = 6.5;
    page.drawText(footer, { x: Math.max(20, (width - font.widthOfTextAtSize(footer, size)) / 2), y: 8, size, font, color: MUTED });
  });

  // Audit page
  const page = pdf.addPage([595.92, 842.88]);
  let y = 780;
  const line = (label, value, opts = {}) => {
    page.drawText(latin(label), { x: 56, y, size: 9, font, color: MUTED });
    const chunks = latin(value).match(/.{1,70}(\s|$)|.{1,70}/g) || [''];
    chunks.forEach((c, i) => page.drawText(c.trim(), { x: 190, y: y - i * 13, size: 10, font: opts.bold ? bold : font, color: NAVY }));
    y -= 13 * chunks.length + 9;
  };
  page.drawText('Signature certificate', { x: 56, y, size: 20, font: bold, color: NAVY });
  y -= 22;
  page.drawText('Electronic signature record, added by Haptags Hub', { x: 56, y, size: 10, font, color: MUTED });
  y -= 36;
  line('Document', a.title, { bold: true });
  if (a.number) line('Document no.', a.number);
  line('Client', sig.client_name || '');
  line('Original file SHA-256', a.sha256);
  line('Sent by', 'HAPTAGS LLP');
  y -= 8;
  line('Signed by', sig.signer_name, { bold: true });
  if (sig.signer_title) line('Title', sig.signer_title);
  if (sig.signer_email) line('Email', sig.signer_email);
  line('Signed at', when);
  line('IP address', sig.signed_ip || 'unknown');
  line('Browser', sig.signed_ua || 'unknown');
  line('Consent', 'The signer ticked: "I have read this document and agree to it. My drawn signature below is my legal signature."');
  y -= 6;
  page.drawText('Signature', { x: 56, y, size: 9, font, color: MUTED });
  const s = Math.min(240 / png.width, 90 / png.height);
  page.drawRectangle({ x: 186, y: y - 100, width: 260, height: 104, borderColor: rgb(0.85, 0.87, 0.9), borderWidth: 1 });
  page.drawImage(png, { x: 196, y: y - 95, width: png.width * s, height: png.height * s });
  y -= 130;
  page.drawText(latin(`Verify: ${url(a)}`), { x: 56, y, size: 8.5, font, color: MUTED });
  page.drawText(latin(footer), { x: 56, y: 40, size: 7, font, color: MUTED });
  pdf.setTitle(latin(`${a.title} (signed)`));
  return Buffer.from(await pdf.save());
}

/** Records the client's signature and makes the signed copy. */
async function sign(a, { name, title, email, signature, agree, ip, ua }) {
  if (a.status !== 'sent') throw new AgreementError(a.status === 'signed' ? 'This agreement is already signed.' : 'This agreement can no longer be signed.');
  const signerName = str(name, 190);
  if (!signerName) throw new AgreementError('Please type your full name.');
  if (agree !== '1') throw new AgreementError('Please tick the box to confirm you agree to the document.');
  const signerEmail = str(email, 190);
  if (signerEmail && !isEmail(signerEmail)) throw new AgreementError('That email address doesn’t look right.');
  if (!/^data:image\/png;base64,[A-Za-z0-9+/=]+$/.test(String(signature || '')) || signature.length < 200 || signature.length > 280000) {
    throw new AgreementError('Please draw your signature in the box.');
  }
  const client = await db('clients').where({ id: a.client_id }).first();
  const original = await fileData(a.file_id);
  const sig = {
    signer_name: signerName, signer_title: str(title, 120), signer_email: signerEmail, signature,
    signed_at: nowSql(), signed_ip: str(ip, 64), signed_ua: str(ua, 300), client_name: client ? client.name : '',
  };
  let signedPdf;
  try {
    signedPdf = await buildSigned(a, original.data, sig);
  } catch (err) {
    throw new AgreementError(`The signed copy could not be made (${err.message}). Please try again or contact us.`);
  }
  const fileName = `${(a.number || a.title).replace(/[^\w.-]+/g, '-')}-signed.pdf`.slice(0, 190);
  await db.transaction(async (trx) => {
    const fresh = await trx('agreements').where({ id: a.id }).first();
    if (fresh.status !== 'sent') throw new AgreementError('This agreement is already signed.');
    const [fid] = await trx('files').insert({ name: fileName, mime: 'application/pdf', size: signedPdf.length, data: signedPdf, created_at: sig.signed_at });
    const { client_name: _c, ...cols } = sig;
    await trx('agreements').where({ id: a.id }).update({ ...cols, status: 'signed', signed_file_id: Array.isArray(fid) ? fid[0] : fid, updated_at: sig.signed_at });
    await logActivity('client', a.client_id, null, 'system', `Agreement “${a.title}” signed online by ${signerName}${sig.signer_title ? `, ${sig.signer_title}` : ''}.`, trx);
  });
  return { agreement: await db('agreements').where({ id: a.id }).first(), signedPdf, fileName, client };
}

async function decline(a, reason) {
  if (a.status !== 'sent') throw new AgreementError('This agreement can no longer be changed.');
  await db('agreements').where({ id: a.id }).update({ status: 'declined', decline_reason: str(reason, 1000), updated_at: nowSql() });
  await logActivity('client', a.client_id, null, 'system', `Agreement “${a.title}” declined by the client${reason ? `: “${str(reason, 300)}”` : ''}.`);
}

module.exports = { AgreementError, create, sign, decline, buildSigned, parseBox, fileData, url, MAX_PDF };
