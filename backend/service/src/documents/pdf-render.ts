import { withDeadline } from '../auth/jwks-fetch';

/**
 * Headless-Chromium PDF rendering with a hard ceiling on how many browsers can
 * exist at once, and a deadline on every page (F151 / F140).
 *
 * Every PDF the backend produces (CMR, comandă, and the photo-to-PDF of the
 * external driver's arrival CMR) used to `puppeteer.launch()` its own Chromium,
 * with no limit: a burst of three renders put three browsers (≈250-400 MB each)
 * into a container capped at 1 GiB, and a hung page held its browser — and the
 * BullMQ worker slot behind it — forever.
 *
 * ── HOW IT IS BOUNDED ───────────────────────────────────────────────────────
 *
 *   * a process-wide semaphore (`PDF_RENDER_CONCURRENCY`, default 1, hard max 2)
 *     queues renders instead of launching them in parallel. Per-PROCESS on
 *     purpose: the constraint is the memory of THIS container, not a cluster-wide
 *     resource, so there is nothing to coordinate across the two replicas;
 *   * waiting for a slot has its own deadline (a queue that cannot drain must
 *     fail loudly, not pile up);
 *   * `launch`, `setContent` and the whole render each have a timeout, and the
 *     browser is always closed in `finally` — the deadline abandons the work but
 *     the `finally` still reaps the process.
 *
 * Callers elsewhere (uploads/images-to-pdf.service.ts) should render through
 * `renderHtmlToPdf` too so ALL Chromium use shares the one semaphore.
 */

const HARD_MAX_CONCURRENCY = 2;

function resolveConcurrency(): number {
  const raw = Number(process.env.PDF_RENDER_CONCURRENCY);
  if (!Number.isFinite(raw) || raw < 1) return 1;
  return Math.min(Math.trunc(raw), HARD_MAX_CONCURRENCY);
}

/** How long a render may wait for a free slot before giving up. */
export const PDF_QUEUE_WAIT_MS = 90_000;
/** Budget for the page itself: launch + setContent + pdf. */
export const PDF_RENDER_DEADLINE_MS = 60_000;
/** `setContent` / navigation timeout inside the page. */
const PAGE_TIMEOUT_MS = 30_000;
const LAUNCH_TIMEOUT_MS = 30_000;

class Semaphore {
  private active = 0;
  private readonly waiters: Array<() => void> = [];

  constructor(private readonly max: number) {}

  /** Resolves with a `release` function once a slot is free. */
  acquire(waitMs: number): Promise<() => void> {
    return new Promise((resolve, reject) => {
      const grant = () => {
        this.active += 1;
        let released = false;
        resolve(() => {
          if (released) return;
          released = true;
          this.active -= 1;
          const next = this.waiters.shift();
          if (next) next();
        });
      };
      if (this.active < this.max) {
        grant();
        return;
      }
      const timer = setTimeout(() => {
        const idx = this.waiters.indexOf(onTurn);
        if (idx >= 0) this.waiters.splice(idx, 1);
        reject(new Error(`PDF render queue wait exceeded ${waitMs}ms`));
      }, waitMs);
      const onTurn = () => {
        clearTimeout(timer);
        grant();
      };
      this.waiters.push(onTurn);
    });
  }
}

const semaphore = new Semaphore(resolveConcurrency());

export interface RenderPdfOptions {
  margin: { top: string; bottom: string; left: string; right: string };
}

/**
 * Render `html` to an A4 PDF. Outbound requests from the page are blocked — only
 * inline `data:` / `about:` / `blob:` resources are needed, anything else must
 * not be fetched (SSRF / data exfiltration through a signature field).
 */
export async function renderHtmlToPdf(html: string, opts: RenderPdfOptions): Promise<Buffer> {
  const release = await semaphore.acquire(PDF_QUEUE_WAIT_MS);
  try {
    // In Docker (Alpine) there is no bundled Chrome — PUPPETEER_EXECUTABLE_PATH
    // points at the system Chromium installed in the image. Unset locally, where
    // Puppeteer falls back to its own downloaded browser.
    const puppeteer = await import('puppeteer');
    const browser = await puppeteer.launch({
      headless: true,
      args: ['--no-sandbox', '--disable-setuid-sandbox'],
      executablePath: process.env.PUPPETEER_EXECUTABLE_PATH || undefined,
      timeout: LAUNCH_TIMEOUT_MS,
    });
    try {
      const work = (async () => {
        const page = await browser.newPage();
        page.setDefaultTimeout(PAGE_TIMEOUT_MS);
        page.setDefaultNavigationTimeout(PAGE_TIMEOUT_MS);
        await page.setRequestInterception(true);
        page.on('request', (req) => {
          const url = req.url();
          const allowed =
            url.startsWith('data:') || url.startsWith('about:') || url.startsWith('blob:');
          (allowed ? req.continue() : req.abort()).catch(() => {});
        });
        await page.setContent(html, { waitUntil: 'networkidle0', timeout: PAGE_TIMEOUT_MS });
        const pdf = await page.pdf({
          format: 'A4',
          printBackground: true,
          margin: opts.margin,
        });
        return Buffer.from(pdf);
      })();
      return await withDeadline(work, PDF_RENDER_DEADLINE_MS, 'PDF render');
    } finally {
      await browser.close().catch(() => {});
    }
  } finally {
    release();
  }
}
