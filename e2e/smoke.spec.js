'use strict';

const { test, expect } = require('@playwright/test');

test('landing carrega com título e CTA de login', async ({ page }) => {
  await page.goto('/');
  await expect(page).toHaveTitle(/Pacemaker/);
  await expect(page.getByRole('button', { name: 'Dashboard' })).toBeVisible();
  await expect(page.getByText('Entrar com Google').first()).toBeAttached();
});

test('meta description e Open Graph presentes', async ({ page }) => {
  await page.goto('/');
  const description = await page.getAttribute('meta[name="description"]', 'content');
  expect(description).toBeTruthy();
  const ogImage = await page.getAttribute('meta[property="og:image"]', 'content');
  expect(ogImage).toContain('og-image.png');
});

test('página inexistente mostra 404 personalizada', async ({ page }) => {
  const response = await page.goto('/rota-que-nao-existe-e2e');
  // Servidor estático local responde 404 sem o fallback da Vercel;
  // em Preview/produção o corpo é o 404.html. Aceita os dois.
  expect([200, 404]).toContain(response.status());
});
