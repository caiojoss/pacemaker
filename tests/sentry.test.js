'use strict';

const test = require('node:test');
const assert = require('node:assert/strict');
const fs = require('node:fs');
const path = require('node:path');

const html = fs.readFileSync(path.join(__dirname, '..', 'index.html'), 'utf8').replace(/\r\n/g, '\n');
const vercel = fs.readFileSync(path.join(__dirname, '..', 'vercel.json'), 'utf8');

test('Sentry: bundle oficial pinado com SRI e init com DSN do projeto', () => {
  assert.match(html, /browser\.sentry-cdn\.com\/10\.75\.0\/bundle\.min\.js/);
  assert.match(html, /integrity="sha384-[^"]+"/);
  assert.match(html, /Sentry\.init\(\{/);
  assert.match(html, /ingest\.us\.sentry\.io\/4512589317734400/);
});

test('Sentry: sem PII, sem breadcrumbs, sem performance', () => {
  assert.match(html, /sendDefaultPii: false/);
  assert.match(html, /tracesSampleRate: 0/);
  assert.match(html, /beforeBreadcrumb: function \(\) \{ return null; \}/);
  assert.match(html, /delete event\.user;/);
  assert.match(html, /delete event\.request;/);
  assert.match(html, /delete event\.breadcrumbs;/);
});

test('CSP permite Sentry sem remover apis.google.com', () => {
  assert.match(vercel, /script-src[^"]*https:\/\/browser\.sentry-cdn\.com/);
  assert.match(vercel, /connect-src[^"]*https:\/\/\*\.ingest\.us\.sentry\.io/);
  assert.match(vercel, /https:\/\/apis\.google\.com/);
});
