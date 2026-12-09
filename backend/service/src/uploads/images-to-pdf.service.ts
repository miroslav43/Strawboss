import { BadRequestException, Injectable } from '@nestjs/common';
import sharp from 'sharp';
import { renderHtmlToPdf } from '../documents/pdf-render';

/** Downscale target — matches the on-device compression in cmrScanUpload.ts. */
const PAGE_MAX_WIDTH = 1600;
const JPEG_QUALITY = 80;

/**
 * Convert photographed CMR pages (JPEG/PNG/WebP) into a single paginated A4
 * PDF, server-side.
 *
 * Mirrors `buildCmrPdf()` in `apps/mobile/src/lib/cmrScanUpload.ts` — same
 * per-page normalization, same "one full-bleed page per photo" layout — so a
 * CMR built on the loader's phone and one uploaded through the external
 * driver's browser look alike. This is the path a driver's arrival-CMR photo
 * takes: the public upload has no on-device scanner, so the conversion that
 * usually happens on the phone happens here instead.
 */
@Injectable()
export class ImagesToPdfService {
  /**
   * Each input buffer is normalized independently — EXIF auto-rotated,
   * resized, re-encoded to JPEG — before being embedded as a base64 data URL.
   * Re-encoding through sharp also strips EXIF (including GPS) rather than
   * carrying a stranger's photo metadata into a stored legal document.
   *
   * Rendering goes through `renderHtmlToPdf`, the same renderer (and SSRF guard)
   * `CmrService.generateCmr` uses: only data:/about:/blob: requests are allowed
   * through the headless page, so nothing embedded in a page can make the
   * renderer fetch an external URL.
   */
  async renderImagesToPdf(images: Buffer[]): Promise<Buffer> {
    if (images.length === 0) {
      throw new BadRequestException('No pages to render');
    }

    let pageDivs: string[];
    try {
      pageDivs = await Promise.all(
        images.map(async (buf) => {
          const normalized = await sharp(buf, { failOn: 'error' })
            .rotate() // respect EXIF orientation before it's discarded below
            .resize({ width: PAGE_MAX_WIDTH, withoutEnlargement: true })
            .jpeg({ quality: JPEG_QUALITY }) // re-encoding drops EXIF/GPS metadata
            .toBuffer();
          return `<div class="page"><img src="data:image/jpeg;base64,${normalized.toString('base64')}" /></div>`;
        }),
      );
    } catch (err) {
      // A photo sharp cannot decode is the CALLER's fault: 400, not a 5xx the
      // phone's outbox would retry forever. The response says only "Invalid image" —
      // sharp's own message (library internals, a path, a codec detail) goes in
      // `cause`, which AllExceptionsFilter writes to the log and never to the caller.
      // This is the PUBLIC arrival-CMR upload, so nothing of the library may leak (F138).
      throw new BadRequestException('Invalid image', { cause: err });
    }

    const html = `<!doctype html>
<html>
<head>
<style>
  @page { size: A4; margin: 0; }
  * { box-sizing: border-box; }
  body { margin: 0; }
  .page {
    width: 210mm;
    height: 297mm;
    display: flex;
    align-items: center;
    justify-content: center;
    page-break-after: always;
  }
  .page:last-child { page-break-after: auto; }
  .page img { max-width: 100%; max-height: 100%; object-fit: contain; }
</style>
</head>
<body>${pageDivs.join('')}</body>
</html>`;

    // Through the shared renderer (F151): one process-wide semaphore for ALL Chromium
    // use, launch/page/render timeouts, and the same outbound-request block (only
    // data:/about:/blob:). This used to puppeteer.launch() its own browser, so a burst
    // of public arrival-CMR uploads could run Chromiums in parallel next to the
    // CMR/comandă renders.
    return renderHtmlToPdf(html, {
      margin: { top: '0', bottom: '0', left: '0', right: '0' },
    });
  }
}
