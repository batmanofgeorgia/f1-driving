'use strict';

const fs = require('fs');
const { defineConfig, chromium } = require('@playwright/test');

function resolveChromiumExecutable() {
  if (process.env.PLAYWRIGHT_CHROMIUM_EXECUTABLE_PATH) {
    return process.env.PLAYWRIGHT_CHROMIUM_EXECUTABLE_PATH;
  }
  try {
    const managed = chromium.executablePath();
    if (managed && fs.existsSync(managed)) return undefined;
  } catch {}
  const fallbacks = [
    '/usr/bin/google-chrome',
    '/usr/bin/chromium',
    '/usr/bin/chromium-browser',
  ];
  for (const candidate of fallbacks) {
    if (fs.existsSync(candidate)) return candidate;
  }
  return undefined;
}

const executablePath = resolveChromiumExecutable();

module.exports = defineConfig({
  testDir: './tests',
  testMatch: /ui-a11y\.spec\.js/,
  fullyParallel: false,
  workers: 1,
  retries: 0,
  timeout: 60_000,
  expect: {
    timeout: 10_000,
  },
  reporter: [['list']],
  use: {
    browserName: 'chromium',
    headless: true,
    launchOptions: {
      ...(executablePath ? { executablePath } : {}),
      args: ['--no-sandbox', '--disable-dev-shm-usage'],
    },
  },
  projects: [
    {
      name: 'desktop',
      use: {
        viewport: { width: 1280, height: 800 },
      },
    },
    {
      name: 'mobile-portrait',
      use: {
        viewport: { width: 320, height: 568 },
      },
    },
  ],
});
