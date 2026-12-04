// End-to-end tests of the editor's vocal synth (e2e/). See e2e/README.md.
// The built app is served by `vite preview`; every API and media request is stubbed in the browser.
import { defineConfig } from '@playwright/test';

const PORT = Number(process.env.E2E_PORT ?? 4173);
const HOST = '127.0.0.1';

export default defineConfig({
  testDir: 'e2e',
  testMatch: '**/*.e2e.ts',
  // the tests measure audio timing: one at a time
  workers: 1,
  fullyParallel: false,
  forbidOnly: !!process.env.CI,
  retries: process.env.CI ? 1 : 0,
  timeout: 90_000,
  reporter: process.env.CI ? [['list'], ['github']] : [['list']],
  use: {
    baseURL: `http://${HOST}:${PORT}`,
    // Always headless and always muted: these tests must never open a window or make a sound.
    headless: true,
    // Playwright's bundled chromium by default (CI); E2E_CHANNEL=chrome uses the installed Chrome.
    channel: process.env.E2E_CHANNEL || undefined,
    viewport: { width: 1600, height: 1000 },
    launchOptions: {
      args: [
        '--mute-audio',
        '--autoplay-policy=no-user-gesture-required',
        // belt and braces under the request stubs: nothing but this machine resolves
        '--host-resolver-rules=MAP * ~NOTFOUND, EXCLUDE localhost, EXCLUDE 127.0.0.1',
      ],
    },
    trace: 'retain-on-failure',
  },
  webServer: {
    command: `pnpm exec vite preview --host ${HOST} --port ${PORT} --strictPort`,
    url: `http://${HOST}:${PORT}/`,
    reuseExistingServer: false,
    timeout: 60_000,
  },
});
