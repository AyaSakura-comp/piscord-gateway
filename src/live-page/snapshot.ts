/**
 * Render one Markdown block (table, display math, mermaid) to a PNG.
 *
 * A single headless Chrome tab stays open on the live-page server's /snap
 * page, which carries piweb's renderer, so an image looks exactly like the web
 * page and a render costs a fraction of a second instead of a browser launch.
 * Renders are serialized; a crashed tab, or a stuck or crashed browser, is
 * thrown away and the next render starts a fresh one.
 */
import puppeteer, { type Browser, type Page } from 'puppeteer-core';
import { config } from '../config.js';
import { logger } from '../logger.js';
import type { MapCamera, MapPlace, StillRequest } from './place-map.js';

const RENDER_TIMEOUT_MS = 20_000;
/** React roots accumulate in the tab; recycle it now and then. */
const RENDERS_PER_PAGE = 60;

let browser: Browser | undefined;
let page: Page | undefined;
let rendersOnPage = 0;
let chain: Promise<unknown> = Promise.resolve();

function snapUrl(): string {
  const host = config.livePageHost.split(',')[0]?.trim() || '127.0.0.1';
  return `http://${host.includes(':') ? `[${host}]` : host}:${config.livePagePort}/snap`;
}

async function ensurePage(): Promise<Page> {
  if (page && !page.isClosed() && browser?.connected && rendersOnPage < RENDERS_PER_PAGE)
    return page;
  if (page && !page.isClosed()) await page.close().catch(() => undefined);
  if (!browser?.connected) {
    browser = await puppeteer.launch({
      executablePath: config.liveSnapshotChrome,
      headless: true,
      // No GPU (it serves the models), but WebGL in software for map
      // pictures (place-map.ts): MapLibre needs WebGL2.
      args: [
        '--disable-gpu',
        '--use-angle=swiftshader',
        '--enable-unsafe-swiftshader',
        '--hide-scrollbars',
        '--font-render-hinting=none',
        '--mute-audio',
      ],
    });
    browser.on('disconnected', () => {
      browser = undefined;
      page = undefined;
    });
  }
  page = await browser.newPage();
  rendersOnPage = 0;
  // A tab whose renderer was killed (earlyoom picks Chrome renderers first when
  // memory runs low) stays open and connected but never answers again, so the
  // next render would wait out the timeout and the table go out as text. Drop
  // it the moment it crashes; the next render opens a fresh tab.
  const tab = page;
  tab.on('error', () => {
    if (page === tab) page = undefined;
    void tab.close().catch(() => undefined);
  });
  await page.setViewport({
    width: 1400,
    height: 900,
    deviceScaleFactor: config.liveSnapshotScale,
  });
  // A renderer module that 404s or throws leaves __snapReady unset; name it in
  // the error instead of a bare timeout.
  const loadProblems: string[] = [];
  const onResponse = (r: { status(): number; url(): string }) => {
    const path = new URL(r.url()).pathname;
    // Chrome asks for /favicon.ico on its own; the page never needs it.
    if (r.status() >= 400 && path !== '/favicon.ico') loadProblems.push(`${r.status()} ${path}`);
  };
  const onError = (e: unknown) => {
    loadProblems.push(`pageerror: ${e instanceof Error ? e.message : String(e)}`);
  };
  page.on('response', onResponse);
  page.on('pageerror', onError);
  try {
    await page.goto(snapUrl(), { waitUntil: 'load' });
    await page.waitForFunction('window.__snapReady === true', { timeout: 10_000 });
  } catch (err: any) {
    throw new Error(
      loadProblems.length
        ? `snap page did not load: ${loadProblems.join('; ')}`
        : (err?.message ?? String(err)),
    );
  } finally {
    page.off('response', onResponse);
    page.off('pageerror', onError);
  }
  return page;
}

async function renderOnce(source: string): Promise<Buffer | null> {
  const tab = await ensurePage();
  rendersOnPage++;
  const ok = await tab.evaluate(
    (src) => (window as any).__snapRender(src) as Promise<boolean>,
    source,
  );
  if (!ok) return null;
  const element = await tab.$('#snap');
  if (!element) return null;
  const png = await element.screenshot({ type: 'png' });
  return Buffer.from(png);
}

async function reset(): Promise<void> {
  const old = browser;
  browser = undefined;
  page = undefined;
  await old?.close().catch(() => undefined);
}

/** One render at a time on the tab; a stuck or failed one resets the browser. */
function serialized<T>(what: string, render: () => Promise<T | null>, size: (out: T) => number): Promise<T | null> {
  const run = chain.then(async () => {
    const started = Date.now();
    let timer: NodeJS.Timeout | undefined;
    try {
      const out = await Promise.race([
        render(),
        new Promise<never>((_, fail) => {
          timer = setTimeout(() => fail(new Error('render timed out')), RENDER_TIMEOUT_MS);
        }),
      ]);
      logger.info(
        { ms: Date.now() - started, bytes: out ? size(out) : 0 },
        out ? `live-page: ${what} rendered` : `live-page: ${what} did not render`,
      );
      return out;
    } catch (err: any) {
      logger.warn({ err: err?.message }, `live-page: ${what} render failed`);
      await reset();
      return null;
    } finally {
      clearTimeout(timer);
    }
  });
  chain = run.catch(() => undefined);
  return run;
}

/** PNG of the block, or null when it cannot be rendered (callers fall back to text). */
export function renderBlockImage(source: string): Promise<Buffer | null> {
  return serialized('block', () => renderOnce(source), (png) => png.length);
}

export interface PlaceMapImage {
  /** JPEG of the map, or null when no place was found to draw. */
  image: Buffer | null;
  /** The places with the points found for them. */
  places: MapPlace[];
  /** What the picture shows, for the next press to build on. */
  camera: MapCamera | null;
}

/**
 * A picture of a ```map block's places (see place-map.ts), drawn with piweb's
 * place-map.js on the same tab. Given only `source` (the block's lines), the
 * places are looked up first (OpenStreetMap's Photon and Nominatim, as in
 * piweb); given `places`, they are drawn where they were found.
 */
export function renderPlaceMapImage(
  request: StillRequest & { source?: string; places?: MapPlace[] },
): Promise<PlaceMapImage | null> {
  return serialized(
    'map',
    async () => {
      const tab = await ensurePage();
      rendersOnPage++;
      try {
        const drawn = (await tab.evaluate(
          (req) => (window as any).__snapPlaceMap(req),
          { ...request, width: MAP_SIZE.width, height: MAP_SIZE.height },
        )) as { places: MapPlace[]; camera: MapCamera | null } | null;
        if (!drawn) return null;
        if (!drawn.camera) return { image: null, places: drawn.places, camera: null };
        const element = await tab.$('#snap');
        if (!element) return null;
        const jpeg = await element.screenshot({ type: 'jpeg', quality: 86 });
        return { image: Buffer.from(jpeg), places: drawn.places, camera: drawn.camera };
      } finally {
        // The map's WebGL context goes as soon as its picture is taken.
        await tab.evaluate(() => (window as any).__snapPlaceMapDone?.()).catch(() => undefined);
      }
    },
    (out) => out.image?.length ?? 0,
  );
}

/** Kept in step with place-map.ts MAP_WIDTH / MAP_HEIGHT (no import: that module imports this one). */
const MAP_SIZE = { width: 640, height: 400 };

export async function stopSnapshots(): Promise<void> {
  await reset();
}

/** The page the renderer tab sits on: piweb's renderer, Discord's dark palette. */
export function renderSnapHtml(): string {
  return `<!doctype html>
<html lang="zh-Hant" data-theme="dark">
<head>
<meta charset="utf-8">
<meta name="robots" content="noindex, nofollow">
<link rel="stylesheet" href="/vendor/katex/katex.min.css">
<link rel="stylesheet" href="/app.css">
<style>
  html, body { height: auto; overflow: visible; margin: 0; background: #313338; }
  #snap { display: inline-block; max-width: 1360px; padding: 18px 22px; background: #313338; }
  #snap .msg-text { font-size: 17px; line-height: 1.55; white-space: normal; }
  #snap .table-wrap { margin: 0; overflow: visible; }
  #snap table { font-size: 16px; }
  #snap th, #snap td { white-space: normal; max-width: 360px; padding: 8px 12px; vertical-align: top; }
  #snap .katex-display, #snap .math-display { margin: 2px 0; overflow: visible; font-size: 1.45em; }
  #snap .mermaid-wrap { margin: 0; border: 0; background: transparent; }
  #snap .mermaid-header { display: none; }
  #snap .mermaid-scroll { overflow: visible; max-height: none; }
  #snap .mermaid-chart { padding: 4px; }
</style>
</head>
<body>
<div id="snap"></div>
<script src="/vendor/katex/katex.min.js"></script>
<script src="/vendor/highlight/highlight.min.js"></script>
<script type="module">
  import { renderLobehubStatic } from '/lobehub-rich.js';
  const frame = () => new Promise((r) => requestAnimationFrame(() => requestAnimationFrame(r)));
  window.__snapRender = async (src) => {
    const snap = document.createElement('div');
    snap.id = 'snap';
    const body = document.createElement('div');
    body.className = 'msg-text';
    snap.append(body);
    document.getElementById('snap').replaceWith(snap);
    renderLobehubStatic(body, src);
    const mermaid = /^\\s*(\`{3,}|~{3,})\\s*mermaid/i.test(src);
    const deadline = Date.now() + 15000;
    while (Date.now() < deadline) {
      await new Promise((r) => setTimeout(r, 40));
      if (mermaid) {
        const wrap = body.querySelector('.mermaid-wrap');
        if (wrap && !wrap.dataset.renderPending) {
          await document.fonts.ready;
          await frame();
          return !!wrap.querySelector('.mermaid-chart svg');
        }
      } else if (body.firstElementChild) {
        await document.fonts.ready;
        await frame();
        return true;
      }
    }
    return false;
  };
  // A \`\`\`map block's places, drawn as piweb draws them (place-map.ts).
  let still = null;
  window.__snapPlaceMapDone = () => {
    still?.remove();
    still = null;
  };
  window.__snapPlaceMap = async ({ source, places, selected, camera, pan, width, height }) => {
    window.__snapPlaceMapDone();
    // Only when a map is asked for: tables and formulas never wait on it.
    const { placeMapStill, parsePlaces, locateAll } = await import('/place-map.js');
    if (!places) {
      const parsed = parsePlaces(source);
      if (!parsed.length) return null;
      const points = await locateAll(parsed);
      places = parsed.map((place, i) => ({ name: place.name, address: place.address, point: points[i] ?? null }));
    }
    if (!places.some((place) => place.point)) return { places, camera: null };
    const snap = document.createElement('div');
    snap.id = 'snap';
    snap.style.cssText = \`display:block;padding:0;width:\${width}px;height:\${height}px\`;
    document.getElementById('snap').replaceWith(snap);
    still = await placeMapStill(snap, places, { selected, camera, pan: pan ?? null, theme: 'dark' });
    await document.fonts.ready;
    await frame();
    return { places, camera: still.camera };
  };
  window.__snapReady = true;
</script>
</body>
</html>
`;
}
