'use strict';

// The CSV links a client's Google Sheet pulls with IMPORTDATA. The token in the link is the only key,
// so anyone who has the link can read that client's projects and client-visible updates; a new token
// (from the client page) cuts off old links.
const express = require('express');
const rateLimit = require('express-rate-limit');
const S = require('../lib/sheets');

const router = express.Router();
const limiter = rateLimit({ windowMs: 15 * 60 * 1000, limit: 120, standardHeaders: 'draft-7', legacyHeaders: false });

router.get('/sheets/:token/:feed.csv', limiter, async (req, res, next) => {
  if (!S.FEEDS.includes(req.params.feed)) return next();
  const client = await S.clientForToken(req.params.token);
  if (!client) return next();
  res.set('Content-Type', 'text/csv; charset=utf-8');
  res.set('Cache-Control', 'no-store');
  res.set('X-Robots-Tag', 'noindex');
  res.send(await S.feed(client, req.params.feed));
});

module.exports = router;
