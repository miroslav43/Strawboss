#!/usr/bin/env node
// pdf-smoke-test.mjs  (F151 / F140)
//
// Run it inside the freshly built backend image BEFORE promoting it. It checks the
// two things that cannot be checked at typecheck time and that this remediation
// touched:
//
//   1. Chromium is installed in the image, launches with the flags the backend
//      uses, and renders a PDF (Dockerfile.backend now pins the chromium package;
//      a base-image bump that drops/changes it would otherwise only show up when
//      the first CMR job fails in production);
//   2. documents/pdf-render.ts really serializes renders: N concurrent calls never
//      put more than PDF_RENDER_CONCURRENCY browsers on the box at once.
//
// It also confirms the page's request blocking (a remote <img> must NOT be
// fetched) — the SSRF guard moved into pdf-render.ts with the refactor.
//
//   docker cp scripts/remediation/2026-12-09/pdf-smoke-test.mjs <container>:/tmp/
//   docker exec <container> sh -c 'cd /app/backend/service && node /tmp/pdf-smoke-test.mjs'
//
// Exit code 0 = all checks passed, 1 = a check failed. No database, no network
// access needed (the SSRF check uses a non-routable address on purpose and only
// asserts that the render still succeeds quickly). Needs the compiled backend
// (dist/) and its node_modules, i.e. the container's WORKDIR.
// NOT EXECUTED by the remediation agent (no Docker access).

import { createRequire } from 'node:module';
import { readdirSync, readFileSync } from 'node:fs';
import path from 'node:path';

const require = createRequire(path.join(process.cwd(), 'noop.js'));
const { renderHtmlToPdf } = require(path.join(process.cwd(), 'dist/documents/pdf-render.js'));

const CONCURRENT_RENDERS = 5;
const expectedMax = Math.min(Math.max(Math.trunc(Number(process.env.PDF_RENDER_CONCURRENCY) || 1), 1), 2);
const margin = { top: '10mm', bottom: '10mm', left: '10mm', right: '10mm' };

let failures = 0;
const check = (ok, label, detail = '') => {
  console.log(`${ok ? 'PASS' : 'FAIL'}  ${label}${detail ? `  (${detail})` : ''}`);
  if (!ok) failures += 1;
};

/** Browser (main) processes: chromium with a remote-debugging flag and no --type=. */
function browserProcessCount() {
  let n = 0;
  for (const pid of readdirSync('/proc').filter((p) => /^\d+$/.test(p))) {
    try {
      const cmd = readFileSync(`/proc/${pid}/cmdline`, 'latin1').split('\0').join(' ');
      if (/chrom/i.test(cmd) && cmd.includes('--remote-debugging') && !cmd.includes('--type=')) n += 1;
    } catch {
      /* process vanished */
    }
  }
  return n;
}

const html = (label) => `<!doctype html><html><body>
  <h1>${label}</h1><p>Smoke test — ăâîșț ȘȚ</p>
  <img src="http://10.255.255.1/should-never-be-fetched.png" width="10" height="10">
</body></html>`;

async function main() {
  console.log(`PUPPETEER_EXECUTABLE_PATH=${process.env.PUPPETEER_EXECUTABLE_PATH ?? '(unset)'}`);
  console.log(`expected max concurrent browsers = ${expectedMax}\n`);

  // 1. a single render
  const t0 = Date.now();
  const one = await renderHtmlToPdf(html('single'), { margin });
  check(
    Buffer.isBuffer(one) && one.subarray(0, 5).toString('latin1') === '%PDF-' && one.length > 1000,
    'single render produces a PDF',
    `${one.length} B in ${Date.now() - t0} ms`,
  );
  check(Date.now() - t0 < 25_000, 'the blocked remote <img> did not stall the render');

  // 2. concurrency is bounded
  let peak = 0;
  const poll = setInterval(() => {
    peak = Math.max(peak, browserProcessCount());
  }, 100);
  const started = Date.now();
  const results = await Promise.allSettled(
    Array.from({ length: CONCURRENT_RENDERS }, (_, i) => renderHtmlToPdf(html(`burst ${i}`), { margin })),
  );
  clearInterval(poll);
  const ok = results.filter((r) => r.status === 'fulfilled').length;
  check(ok === CONCURRENT_RENDERS, `${CONCURRENT_RENDERS} concurrent renders all succeed`, `${ok} ok in ${Date.now() - started} ms`);
  check(peak <= expectedMax, 'never more browsers than PDF_RENDER_CONCURRENCY', `peak ${peak}, limit ${expectedMax}`);
  check(browserProcessCount() === 0, 'no browser process left behind');
}

main()
  .catch((err) => {
    console.error(err);
    failures += 1;
  })
  .finally(() => {
    console.log(failures === 0 ? '\nALL CHECKS PASSED' : `\n${failures} CHECK(S) FAILED`);
    process.exit(failures === 0 ? 0 : 1);
  });
