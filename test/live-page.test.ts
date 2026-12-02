import { afterAll, beforeAll, describe, expect, it } from 'vitest';
import { existsSync, mkdtempSync, mkdirSync, writeFileSync } from 'node:fs';
import { homedir } from 'node:os';
import { tmpdir } from 'node:os';
import { resolve } from 'node:path';

const root = mkdtempSync(resolve(tmpdir(), 'piscord-live-page-'));
const assets = resolve(root, 'public');
mkdirSync(resolve(assets, 'vendor'), { recursive: true });
writeFileSync(resolve(assets, 'app.css'), 'body{}');
// The renderer's module graph, minified and not: lobehub-rich → markdown →
// media-files → deep; app.js is a sibling nothing imports.
writeFileSync(resolve(assets, 'lobehub-rich.js'), 'import{a as b}from"./markdown.js";export{b}');
writeFileSync(
  resolve(assets, 'markdown.js'),
  "import { x } from './media-files.js';\nexport const a = x;",
);
writeFileSync(resolve(assets, 'media-files.js'), "export const x = 1; import('./deep.js');");
writeFileSync(resolve(assets, 'deep.js'), 'export {};');
writeFileSync(resolve(assets, 'app.js'), 'secret();');
writeFileSync(resolve(root, 'secret.txt'), 'nope');
// piweb's place lookup beside its public/ (src/web/place-info.ts), standing in
// for Google, and a map piscord drew (place-maps/, beside the pages).
mkdirSync(resolve(root, 'src/web'), { recursive: true });
writeFileSync(
  resolve(root, 'src/web/place-info.ts'),
  `export function placeInfoQuery(params: URLSearchParams) {
     const name = params.get('name') ?? '';
     const address = params.get('address') ?? '';
     return name || address ? { name, address, near: null } : null;
   }
   export function createPlaceInfoLookup() {
     return Object.assign(
       async ({ name }: { name: string }) => {
         if (name === '壞掉的店') throw new Error('Google Maps embed answered 500');
         return { name, rating: 4.2 };
       },
       {
         locate: async ({ name }: { name: string }) => {
           if (name === '壞掉的店') throw new Error('Google Maps embed answered 500');
           return [34.6637, 135.5023];
         },
       },
     );
   }`,
);
mkdirSync(resolve(root, 'place-maps'), { recursive: true });
writeFileSync(
  resolve(root, 'place-maps', `${'M'.repeat(22)}.json`),
  JSON.stringify({
    source: '寿し炉端 喜多郎寿し | 大阪府大阪市中央区難波千日前14-18\n壞掉的店 | 大阪府大阪市中央区千日前2-5-2',
    places: [],
    selected: 0,
    camera: null,
  }),
);
const PORT = 18_792 + Math.floor(Math.random() * 500);
process.env.LIVE_PAGE_PUBLIC_URL = `http://127.0.0.1:${PORT}/`;
process.env.LIVE_PAGE_PORT = String(PORT);
process.env.LIVE_PAGE_DIR = resolve(root, 'pages');
process.env.LIVE_PAGE_ASSETS_DIR = assets;
process.env.LIVE_PAGE_MODE = 'auto';

const live = await import('../src/live-page/server.js');
const base = `http://127.0.0.1:${PORT}`;
const TABLE = '| a | b |\n|---|---|\n| 1 | 2 |\n';
let stop = () => {};

beforeAll(async () => {
  stop = await live.startLivePageServer();
});
afterAll(() => stop());

const idOf = (url: string) => url.split('/r/')[1];

describe('needsLivePage', () => {
  it('links what Discord renders badly and nothing else', () => {
    expect(live.needsLivePage('hello **world**')).toBe(false);
    expect(live.needsLivePage(`intro\n\n${TABLE}`)).toBe(true);
    expect(live.needsLivePage('a | b but no separator')).toBe(false);
    expect(live.needsLivePage('$$\nx^2\n$$')).toBe(true);
    expect(live.needsLivePage('```mermaid\ngraph TD\n```')).toBe(true);
    expect(live.needsLivePage('x'.repeat(2001))).toBe(true);
  });
});

describe('live page lifecycle', () => {
  it('links once, as soon as a table arrives, and keeps streaming', async () => {
    live.beginLivePage('dc:1');
    expect(live.updateLivePage('dc:1', 'Here is a table:\n\n')).toBeNull();
    const url = live.updateLivePage('dc:1', `Here is a table:\n\n${TABLE}`);
    expect(url).toMatch(new RegExp(`^${base}/r/[A-Za-z0-9_-]{22}$`));
    expect(live.updateLivePage('dc:1', `Here is a table:\n\n${TABLE}\nmore`)).toBeNull();

    const html = await (await fetch(url!)).text();
    expect(html).toContain('og:title');
    expect(html).toContain("from '/lobehub-rich.js'");
    expect(html).toContain('生成中');

    // SSE: the first frame is the current text, the last one marks completion.
    const res = await fetch(`${url}/events`);
    const reader = res.body!.getReader();
    const first = new TextDecoder().decode((await reader.read()).value);
    expect(first).toContain('more');
    expect(live.completeLivePage('dc:1', `Here is a table:\n\n${TABLE}\nmore!`)).toBeNull();
    let rest = '';
    for (;;) {
      const { value, done } = await reader.read();
      if (done) break;
      rest += new TextDecoder().decode(value);
    }
    expect(rest).toContain('"complete":true');
    expect(rest).toContain('more!');

    const md = await (await fetch(`${url}.md`)).text();
    expect(md).toBe(`Here is a table:\n\n${TABLE}\nmore!`);
  });

  it('keeps the fuller streamed text when the final text is only its tail', () => {
    live.beginLivePage('dc:2');
    const url = live.updateLivePage('dc:2', `run one\n\n${TABLE}\nrun two`)!;
    live.completeLivePage('dc:2', 'run two');
    return fetch(`${url}.md`)
      .then((r) => r.text())
      .then((md) => expect(md).toBe(`run one\n\n${TABLE}\nrun two`));
  });

  it('does not link or keep plain replies', () => {
    live.beginLivePage('dc:3');
    expect(live.updateLivePage('dc:3', 'just words')).toBeNull();
    expect(live.completeLivePage('dc:3', 'just words')).toBeNull();
  });

  it('links an unstreamed reply once, even if it is settled twice', () => {
    const text = `whole\n\n${TABLE}`;
    const url = live.completeLivePage('dc:4', text);
    expect(url).toMatch(/\/r\//);
    expect(live.completeLivePage('dc:4', text)).toBeNull();
  });

  it('serves a finished page from disk after a restart', async () => {
    const id = 'A'.repeat(22);
    writeFileSync(
      resolve(root, 'pages', `${id}.json`),
      JSON.stringify({ text: 'saved', complete: false, createdAt: 1, updatedAt: 1 }),
    );
    const html = await (await fetch(`${base}/r/${id}`)).text();
    expect(html).toContain('已完成');
    expect(html).toContain('"text":"saved"');
  });
});

describe('http surface', () => {
  it('serves only the renderer assets', async () => {
    expect((await fetch(`${base}/app.css`)).status).toBe(200);
    expect((await fetch(`${base}/secret.txt`)).status).toBe(404);
    expect((await fetch(`${base}/vendor/../../secret.txt`)).status).toBe(404);
    expect((await fetch(`${base}/vendor/%2e%2e/%2e%2e/secret.txt`)).status).toBe(404);
    expect((await fetch(`${base}/r/${'B'.repeat(22)}`)).status).toBe(404);
  });

  it('serves every module the renderer imports, however deep, and no other script', async () => {
    for (const file of ['lobehub-rich.js', 'markdown.js', 'media-files.js', 'deep.js'])
      expect((await fetch(`${base}/${file}`)).status, file).toBe(200);
    expect((await fetch(`${base}/app.js`)).status).toBe(404);
  });

  it('reports what the renderer needs and this server never serves', async () => {
    const dir = mkdtempSync(resolve(tmpdir(), 'piscord-renderer-'));
    writeFileSync(resolve(dir, 'lobehub-rich.js'), 'import"./markdown.js";import"react";');
    writeFileSync(
      resolve(dir, 'markdown.js'),
      "import { x } from '../src/x.js';\nexport * from './sub/y.js';\nimport('./gone.js');",
    );
    const { files, problems } = await live.rendererModuleGraph(dir);
    expect([...files].sort()).toEqual(['gone.js', 'lobehub-rich.js', 'markdown.js']);
    expect(problems.sort()).toEqual([
      'gone.js is missing',
      'lobehub-rich.js imports react, which is not a ./name.js beside it',
      'markdown.js imports ../src/x.js, which is not a ./name.js beside it',
      'markdown.js imports ./sub/y.js, which is not a ./name.js beside it',
    ]);
  });

  it('cannot be broken out of by the reply text', () => {
    const html = live.renderPageHtml({
      id: idOf(`${base}/r/${'C'.repeat(22)}`),
      text: '</script><script>alert(1)</script> "quoted"',
      complete: false,
    });
    expect(html).not.toContain('</script><script>alert(1)');
    expect(html).toMatch(/og:description" content="[^"]*&quot;quoted&quot;/);
  });

  it('serves the local pictures a reply names, and nothing else', async () => {
    const png = resolve(root, 'pic.png');
    writeFileSync(png, 'PNGDATA');
    writeFileSync(resolve(root, 'other.png'), 'OTHER');
    live.beginLivePage('dc:img');
    const url = live.updateLivePage('dc:img', `圖：\n[[image: ${png}]]\n\n${TABLE}`)!;
    const html = await (await fetch(url.replace(/^.*\/r\//, `${base}/r/`))).text();
    const img = /\/r\/[\w-]{22}\/img\/[0-9a-f]{20}/.exec(html)?.[0];
    expect(img).toBeTruthy();
    expect(html).not.toContain('[[image:');
    const res = await fetch(`${base}${img}`);
    expect(res.headers.get('content-type')).toBe('image/png');
    expect(await res.text()).toBe('PNGDATA');
    expect((await fetch(`${base}${img!.replace(/img\/.*/, `img/${'0'.repeat(20)}`)}`)).status).toBe(
      404,
    );
  });
});

// The renderer this bot really serves: piweb's public/, as checked out beside
// it. Skipped where piweb is not there (CI); piweb runs the same contract in
// test/piscord-renderer-contract.test.ts and test/e2e/piscord-renderer.spec.ts.
const PIWEB_PUBLIC = resolve(homedir(), 'src/piweb/public');
describe.skipIf(!existsSync(resolve(PIWEB_PUBLIC, 'lobehub-rich.js')))(
  'piweb renderer contract',
  () => {
    it('loads entirely from what this server serves', async () => {
      const { files, problems } = await live.rendererModuleGraph(PIWEB_PUBLIC);
      expect(problems).toEqual([]);
      expect(files.has('markdown.js')).toBe(true);
    });

    it('exports what the snap and live pages import', async () => {
      const { readFileSync } = await import('node:fs');
      const bundle = readFileSync(resolve(PIWEB_PUBLIC, 'lobehub-rich.js'), 'utf8');
      const exported = /export\s*\{([^}]*)\}\s*;?\s*$/.exec(bundle.trim())?.[1] ?? '';
      const names = exported.split(',').map((e) =>
        e
          .trim()
          .split(/\s+as\s+/)
          .pop(),
      );
      expect(names).toEqual(expect.arrayContaining(['renderLobehubStatic', 'updateLobehubRich']));
      for (const file of [
        'app.css',
        'vendor/katex/katex.min.js',
        'vendor/highlight/highlight.min.js',
      ])
        expect(existsSync(resolve(PIWEB_PUBLIC, file)), file).toBe(true);
    });
  },
);

// The live map (/m/<id>) shows Google's card for the place in front, asked of
// /api/place-info like piweb (「點開地點後沒有跑出詳細的資訊卡」, 2026-12-01).
describe('place info for the live map', () => {
  const ask = (params: Record<string, string>) =>
    fetch(`${base}/api/place-info?${new URLSearchParams(params)}`);

  it("answers with piweb's lookup for a place on a map piscord drew", async () => {
    const res = await ask({ name: '寿し炉端 喜多郎寿し', address: '大阪府大阪市中央区難波千日前14-18', near: '34.66,135.50' });
    expect(res.status).toBe(200);
    expect(res.headers.get('content-type')).toContain('application/json');
    expect(res.headers.get('cache-control')).toBe('no-store');
    expect(await res.json()).toEqual({ place: { name: '寿し炉端 喜多郎寿し', rating: 4.2 } });
  });

  it('looks up nothing a visitor names that no map holds', async () => {
    expect((await ask({ name: '台北101', address: '台北市信義區' })).status).toBe(403);
    expect((await ask({ name: '寿し炉端 喜多郎寿し', address: '東京都新宿区' })).status).toBe(403);
    expect((await ask({})).status).toBe(400);
  });

  it('says Google did not answer when the lookup fails', async () => {
    const res = await ask({ name: '壞掉的店', address: '大阪府大阪市中央区千日前2-5-2' });
    expect(res.status).toBe(502);
  });

  // Where Google puts a place, for its pin, before Photon and Nominatim
  // (「另外他載入地圖太久了」, 2026-12-02): for the places on a map only.
  it('pins a place on a map piscord drew where Google puts it', async () => {
    const point = (params: Record<string, string>) =>
      fetch(`${base}/api/place-point?${new URLSearchParams(params)}`);
    const res = await point({ name: '寿し炉端 喜多郎寿し', address: '大阪府大阪市中央区難波千日前14-18' });
    expect(res.status).toBe(200);
    expect(res.headers.get('cache-control')).toBe('no-store');
    expect(await res.json()).toEqual({ point: [34.6637, 135.5023] });
    expect((await point({ name: '台北101', address: '台北市信義區' })).status).toBe(403);
    expect((await point({ name: '壞掉的店', address: '大阪府大阪市中央区千日前2-5-2' })).status).toBe(502);
    expect((await point({})).status).toBe(400);
  });
});
