// Taking one documentation screenshot and saving it small. Every image is a PNG in docs/images/, at a
// fixed browser size (see VIEWPORT in run.ts), in the light theme, with the development-only overlays hidden.
import { createRequire } from 'node:module';
import fs from 'node:fs';
import path from 'node:path';
import type { Locator, Page } from '@playwright/test';
import { ROOT_DIR } from './server';

/**
 * Hidden on every screenshot:
 * - `nextjs-portal`: the development server's "N" badge and error overlay.
 * - Transitions, animations and the text cursor, so the picture does not depend on timing.
 */
export const SCREENSHOT_CSS = `
nextjs-portal { display: none !important; }
*, *::before, *::after { transition: none !important; animation: none !important; caret-color: transparent !important; }
`;

/** sharp comes with Next.js (apps/web); found from there, so the repo needs no extra dependency. */
type Sharp = (input: Buffer) => {
  png(options: Record<string, unknown>): { toBuffer(): Promise<Buffer> };
  ensureAlpha(): { raw(): { toBuffer(options: { resolveWithObject: true }): Promise<{ data: Buffer; info: { width: number; height: number } }> } };
};
function loadSharp(): Sharp | null {
  try {
    const fromWeb = createRequire(path.join(ROOT_DIR, 'apps', 'web', 'package.json'));
    const fromNext = createRequire(fromWeb.resolve('next/package.json'));
    return fromNext('sharp') as Sharp;
  } catch {
    return null;
  }
}
const sharp = loadSharp();
let warnedAboutSharp = false;

/** Makes the PNG small: a palette of at most 256 colours (screens of flat colour lose nothing visible). */
async function compress(png: Buffer): Promise<Buffer> {
  if (!sharp) {
    if (!warnedAboutSharp) console.warn('sharp was not found (it comes with Next.js): the images are saved uncompressed.');
    warnedAboutSharp = true;
    return png;
  }
  const small = await sharp(png).png({ palette: true, quality: 90, effort: 10, compressionLevel: 9 }).toBuffer();
  return small.length < png.length ? small : png;
}

/**
 * Whether two PNG files show the same pixels. Without sharp, only byte-equal files count as the same.
 * A picture that looks the same is not written again, so an unchanged screen leaves its file (and git) alone.
 */
async function samePicture(a: Buffer, b: Buffer): Promise<boolean> {
  if (a.equals(b)) return true;
  if (!sharp) return false;
  try {
    const [left, right] = await Promise.all([a, b].map(png => sharp(png).ensureAlpha().raw().toBuffer({ resolveWithObject: true })));
    return left!.info.width === right!.info.width && left!.info.height === right!.info.height && left!.data.equals(right!.data);
  } catch {
    return false;
  }
}

export interface ShotOptions {
  /** Scroll back to the top of the page first (a click further down may have scrolled it). */
  top?: boolean;
  /** Only this part of the page (an element screenshot), with `padding` pixels of the page around it. */
  element?: Locator;
  padding?: number;
  /** For `element`: at most this many pixels from its top. */
  maxHeight?: number;
  /** The whole page, not only what fits in the window. */
  fullPage?: boolean;
}

export class Screenshots {
  /** Every picture taken; `written` is false when the file already held the same picture. */
  readonly saved: { name: string; bytes: number; written: boolean }[] = [];

  /** `only`: the names of the pictures to take (`--only`); the others are skipped. Null for all. */
  constructor(private readonly outDir: string, private readonly only: readonly string[] | null = null) {
    fs.mkdirSync(outDir, { recursive: true });
  }

  async take(page: Page, name: string, options: ShotOptions = {}): Promise<void> {
    if (this.only && !this.only.includes(name)) return;
    await page.waitForLoadState('networkidle').catch(() => undefined);
    // Placeholders shown while a list loads (the `animate-pulse` bars): wait until the content is there.
    await page.locator('.animate-pulse').first().waitFor({ state: 'detached', timeout: 60_000 })
      .catch(() => { throw new Error(`${name}: the page still shows loading placeholders after a minute.`); });
    await page.addStyleTag({ content: SCREENSHOT_CSS });
    // Fonts and images that are still loading would make the picture differ from run to run.
    // No focus ring on the field typed in last, and no pointer hovering over a control.
    await page.evaluate(async () => {
      await document.fonts.ready;
      (document.activeElement as HTMLElement | null)?.blur();
    });
    await page.mouse.move(0, 0);
    if (options.top) await page.evaluate(() => window.scrollTo(0, 0));
    let png: Buffer;
    if (options.element) {
      await options.element.scrollIntoViewIfNeeded();
      const box = await options.element.boundingBox();
      if (!box) throw new Error(`${name}: the element to photograph is not on the page.`);
      const padding = options.padding ?? 16;
      const viewport = page.viewportSize() ?? { width: 1440, height: 900 };
      // The box is measured from the window; a full-page clip is measured from the top of the page.
      const scroll = await page.evaluate(() => ({ x: window.scrollX, y: window.scrollY }));
      const x = Math.max(0, box.x + scroll.x - padding);
      const y = Math.max(0, box.y + scroll.y - padding);
      png = await page.screenshot({
        clip: {
          x, y,
          width: Math.min(viewport.width - x, box.width + 2 * padding),
          height: Math.min(options.maxHeight ?? Infinity, box.height + 2 * padding),
        },
        fullPage: true,
      });
    } else {
      png = await page.screenshot({ fullPage: options.fullPage ?? false });
    }
    const small = await compress(png);
    const file = path.join(this.outDir, `${name}.png`);
    const unchanged = fs.existsSync(file) && await samePicture(fs.readFileSync(file), small);
    if (!unchanged) fs.writeFileSync(file, small);
    this.saved.push({ name, bytes: small.length, written: !unchanged });
    console.log(`  ${name}.png  ${Math.round(small.length / 1024)} KB${unchanged ? '  (unchanged, not written)' : ''}`);
  }
}
