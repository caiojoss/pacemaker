'use strict';

// E2E smoke (#20): roda contra servidor estático local por padrão.
// Para rodar contra o Preview/staging: BASE_URL=https://<preview> npm run e2e
const { defineConfig } = require('@playwright/test');

const baseURL = process.env.BASE_URL || 'http://127.0.0.1:4173';

module.exports = defineConfig({
  testDir: './e2e',
  timeout: 30_000,
  retries: process.env.CI ? 1 : 0,
  use: { baseURL },
  webServer: process.env.BASE_URL
    ? undefined
    : {
        command: 'python3 -m http.server 4173 --bind 127.0.0.1',
        url: baseURL,
        reuseExistingServer: true,
      },
});
