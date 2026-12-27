import { defineConfig } from '@playwright/test';

// one column with each panel open, and in a wide window a layout with the CPU flow in view and no closed pane.
// perf.spec.mjs starts as a new visitor.
const group = (size, ...tabs) => ({ size, tabs, active: tabs[0] });
const results = { dir: 'col', size: 74, kids: [group(60, 'answer', 'compare', 'instructions-panel', 'scope'), group(40, 'flow-panel', 'timeline-panel', 'heatmap-panel', 'validation-panel', 'tables-panel')] };
const stored = {
  'simd-labs-folds': { 'busy-fold': true, 'validation-fold': true, 'heatmap-fold': true },
  'simd-labs-dock': { tree: { dir: 'row', size: 1, kids: [group(26, 'run-form'), results] }, closed: [] },
};

export default defineConfig({
  testDir: 'test',
  testMatch: '*.spec.mjs',
  outputDir: 'test-results',
  use: {
    baseURL: 'http://127.0.0.1:8787',
    viewport: { width: 990, height: 720 },
    storageState: {
      cookies: [],
      origins: [{ origin: 'http://127.0.0.1:8787', localStorage: Object.entries(stored).map(([name, value]) => ({ name, value: JSON.stringify(value) })) }],
    },
  },
  webServer: {
    command: 'python3 -m http.server 8787 --bind 127.0.0.1',
    url: 'http://127.0.0.1:8787',
    reuseExistingServer: !process.env.CI,
  },
});
