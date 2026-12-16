'use strict';
// Regressão 15/12 (iPhone): foto caía em "Não consegui ler essa foto",
// painel inline e só câmera. Cobre decode/fallback, modal e as 2 entradas.
const test = require('node:test');
const assert = require('node:assert/strict');
const fs = require('node:fs');
const path = require('node:path');
const vm = require('node:vm');

const html = fs.readFileSync(path.join(__dirname, '..', 'index.html'), 'utf8');

function extract(name) {
  const m = html.match(new RegExp(`(?:async )?function ${name}\\([\\s\\S]*?\\n\\}`));
  assert.ok(m, `não encontrei ${name}() em index.html`);
  return m[0];
}

const sandbox = {
  console,
  Uint8Array,
  btoa: (s) => Buffer.from(s, 'binary').toString('base64'),
};
vm.createContext(sandbox);
vm.runInContext(
  [
    extract('foodImageKind'),
    extract('foodImageErrorMessage'),
    extract('foodTargetSize'),
    extract('foodBlobToBase64'),
  ].join('\n'),
  sandbox,
);
const { foodImageKind, foodImageErrorMessage, foodTargetSize, foodBlobToBase64 } = sandbox;
const plain = (x) => JSON.parse(JSON.stringify(x));

test('kind detecta HEIC por type e por extensão (iOS às vezes manda type vazio)', () => {
  assert.equal(foodImageKind({ type: 'image/heic', name: 'IMG_1.HEIC' }), 'heic');
  assert.equal(foodImageKind({ type: '', name: 'IMG_2.heif' }), 'heic');
  assert.equal(foodImageKind({ type: 'image/jpeg', name: 'a.jpg' }), 'jpeg');
  assert.equal(foodImageKind({ type: '', name: 'a.PNG' }), 'png');
  assert.equal(foodImageKind({ type: 'image/webp', name: 'a' }), 'webp');
  assert.equal(foodImageKind({ type: 'application/pdf', name: 'a.pdf' }), 'unknown');
  assert.equal(foodImageKind(null), 'unknown');
});

test('erro específico por causa: HEIC orienta galeria/Mais compatível', () => {
  const heic = foodImageErrorMessage('heic', 'decode');
  assert.match(heic, /HEIC/);
  assert.match(heic, /ENVIAR DA GALERIA/);
  assert.match(heic, /Mais compatível/);
  assert.match(foodImageErrorMessage('jpeg', 'decode'), /ENVIAR DA GALERIA/);
  assert.match(foodImageErrorMessage('unknown', 'decode'), /não parece uma foto/);
  assert.match(foodImageErrorMessage('jpeg', 'too-large'), /grande demais/);
  assert.ok(!heic.includes('Tente outra imagem (JPG ou PNG).'),
    'mensagem genérica antiga não pode voltar');
});

test('target size reduz maior lado pra ≤1024 sem ampliar nem quebrar proporção', () => {
  assert.deepEqual(plain(foodTargetSize(4032, 3024, 1024)), { width: 1024, height: 768 });
  assert.deepEqual(plain(foodTargetSize(3024, 4032, 1024)), { width: 768, height: 1024 });
  assert.deepEqual(plain(foodTargetSize(800, 600, 1024)), { width: 800, height: 600 });
  assert.equal(foodTargetSize(0, 600, 1024), null);
  assert.equal(foodTargetSize(NaN, 600, 1024), null);
});

test('base64 em chunks de blob grande confere com Buffer', async () => {
  const bytes = new Uint8Array(200000).map((_, i) => i % 251);
  const blob = { arrayBuffer: async () => bytes.buffer };
  assert.equal(await foodBlobToBase64(blob), Buffer.from(bytes).toString('base64'));
});

test('guarda: decode em camadas (bitmap reduzindo → img → FileReader) e toBlob', () => {
  assert.match(html, /createImageBitmap\(file, opts\)/);
  assert.match(html, /resizeWidth: 1024/);
  assert.match(html, /imageOrientation: 'from-image'/);
  assert.match(html, /el\.decode\(\)/);
  assert.match(html, /readAsDataURL\(file\)/);
  assert.match(html, /canvas\.toBlob\(resolve, 'image\/jpeg', quality\)/);
  assert.ok(!html.includes("reject(new Error('Não consegui ler essa foto."),
    'erro genérico antigo removido');
});

test('guarda: duas entradas — fotografar com capture e galeria sem capture', () => {
  assert.ok(html.includes("'📷 FOTOGRAFAR'"), 'botão fotografar ausente');
  assert.ok(html.includes("'🖼️ ENVIAR DA GALERIA'"), 'botão galeria ausente');
  assert.match(html, /const cameraInput = makeInput\(true\)/);
  assert.match(html, /const galleryInput = makeInput\(false\)/);
  assert.match(html, /if\(capture\) input\.setAttribute\('capture', 'environment'\)/);
  // accept sem heic/image/*: iPhone converte HEIC→JPEG na origem.
  assert.match(html, /input\.accept = 'image\/jpeg,image\/png,image\/webp'/);
  assert.ok(!html.includes("fileInput.accept = 'image/*'"), 'accept antigo voltou');
  assert.match(html, /input\.value = '';/, 'reenvio da mesma foto após erro');
});

test('guarda: Food e Health abrem como pop-up modal, não inline', () => {
  for (const id of ['modal-food', 'modal-health']) {
    assert.ok(html.includes(`class="modal-overlay db-v2-feed-modal" id="${id}"`),
      `${id} não é modal-overlay`);
  }
  assert.match(html, /role="dialog" aria-modal="true" aria-labelledby="modal-food-title"/);
  assert.match(html, /role="dialog" aria-modal="true" aria-labelledby="modal-health-title"/);
  assert.ok(html.includes('onclick="closeFoodModal()"'), 'fechar Food ausente');
  assert.ok(html.includes('onclick="closeHealthModal()"'), 'fechar Health ausente');
  assert.match(html, /openFeedModal\('modal-food'\)/);
  assert.match(html, /openFeedModal\('modal-health'\)/);
  // Painéis não moram mais inline na seção do feed.
  assert.ok(!html.includes('<div class="db-v2-food-panel" id="db-food-panel" style="display:none">'),
    'painel Food inline voltou');
  assert.ok(!html.includes('<div class="db-v2-health-panel" id="db-health-panel" style="display:none">'),
    'painel Health inline voltou');
  // Scroll do fundo travado, Escape fecha, foco retorna ao card.
  assert.match(html, /document\.body\.style\.overflow = 'hidden'/);
  assert.match(html, /e\.key !== 'Escape'/);
  assert.match(html, /_feedModalReturnFocus\.focus\(\)/);
});
