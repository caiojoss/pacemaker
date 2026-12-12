'use strict';

const test = require('node:test');
const assert = require('node:assert/strict');
const fs = require('node:fs');
const path = require('node:path');

const root = path.join(__dirname, '..');
const html = fs.readFileSync(path.join(root, 'index.html'), 'utf8').replace(/\r\n/g, '\n');

test('SEO: title, description e canonical de produção', () => {
  assert.match(html, /<title>Pacemaker — Seu coach de corrida com IA<\/title>/);
  assert.match(html, /<meta name="description" content="[^"]{50,}"/);
  assert.match(html, /<link rel="canonical" href="https:\/\/pacemaker-hazel\.vercel\.app\/"/);
});

test('SEO: Open Graph e Twitter card com imagem de compartilhamento', () => {
  assert.match(html, /property="og:title"/);
  assert.match(html, /property="og:image" content="https:\/\/pacemaker-hazel\.vercel\.app\/og-image\.png"/);
  assert.match(html, /property="og:image:width" content="1200"/);
  assert.match(html, /name="twitter:card" content="summary_large_image"/);
  assert.ok(fs.existsSync(path.join(root, 'og-image.png')));
});

test('SEO: Schema.org SoftwareApplication válido', () => {
  const m = html.match(/<script type="application\/ld\+json">([\s\S]*?)<\/script>/);
  assert.ok(m, 'bloco JSON-LD presente');
  const data = JSON.parse(m[1]);
  assert.equal(data['@type'], 'SoftwareApplication');
  assert.equal(data.name, 'Pacemaker');
});

test('SEO: robots.txt e sitemap.xml apontam para produção', () => {
  const robots = fs.readFileSync(path.join(root, 'robots.txt'), 'utf8');
  assert.match(robots, /Sitemap: https:\/\/pacemaker-hazel\.vercel\.app\/sitemap\.xml/);
  const sitemap = fs.readFileSync(path.join(root, 'sitemap.xml'), 'utf8');
  assert.match(sitemap, /<loc>https:\/\/pacemaker-hazel\.vercel\.app\/<\/loc>/);
});
