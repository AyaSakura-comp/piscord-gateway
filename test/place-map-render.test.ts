import { existsSync, mkdtempSync, rmSync, writeFileSync } from 'node:fs';
import { homedir, tmpdir } from 'node:os';
import { resolve } from 'node:path';
import { afterAll, beforeAll, describe, expect, it } from 'vitest';

// The map pictures for real: headless Chrome on the live page's /snap tab,
// piweb's own place-map.js (~/src/piweb/public), OpenStreetMap lookups and
// OpenFreeMap tiles. It needs the network, so it runs only when asked:
//   LIVE_MAP_E2E=1 npx vitest run test/place-map-render.test.ts
// (LIVE_MAP_E2E_OUT=<dir> keeps the pictures to look at.)

const ASSETS = process.env.LIVE_PAGE_ASSETS_DIR || resolve(homedir(), 'src/piweb/public');
const CHROME = process.env.LIVE_SNAPSHOT_CHROME || '/usr/bin/google-chrome';
const run = Boolean(process.env.LIVE_MAP_E2E) && existsSync(resolve(ASSETS, 'place-map.js')) && existsSync(CHROME);

const root = mkdtempSync(resolve(tmpdir(), 'piscord-place-map-render-'));
const PORT = 19_900 + Math.floor(Math.random() * 90);
process.env.LIVE_PAGE_PUBLIC_URL = `http://127.0.0.1:${PORT}/`;
process.env.LIVE_PAGE_PORT = String(PORT);
process.env.LIVE_PAGE_HOST = '127.0.0.1';
process.env.LIVE_PAGE_DIR = resolve(root, 'pages');
process.env.LIVE_PAGE_ASSETS_DIR = ASSETS;
process.env.LIVE_SNAPSHOT_SCALE = '2';

const keep = (name: string, image: Buffer) => {
  if (process.env.LIVE_MAP_E2E_OUT) writeFileSync(resolve(process.env.LIVE_MAP_E2E_OUT, name), image);
};
const isJpeg = (image: Buffer | null) => Boolean(image && image[0] === 0xff && image[1] === 0xd8);

describe.skipIf(!run)('a ```map block drawn for Discord, for real', () => {
  let stop = () => {};
  let snapshot: typeof import('../src/live-page/snapshot.js');
  let map: typeof import('../src/live-page/place-map.js');

  beforeAll(async () => {
    const live = await import('../src/live-page/server.js');
    stop = await live.startLivePageServer();
    snapshot = await import('../src/live-page/snapshot.js');
    map = await import('../src/live-page/place-map.js');
  });
  afterAll(async () => {
    await snapshot?.stopSnapshots();
    stop();
    rmSync(root, { recursive: true, force: true });
  });

  it('looks the places up, draws them all, then moves the map with each press', async () => {
    const source = [
      '中埔穀倉農創園區 | 嘉義縣中埔鄉頂山門36號',
      '不存在的地方amanaplanacanal',
      '赤崁樓 | 臺南市中西區民族路二段212號',
    ].join('\n');
    const first = (await snapshot.renderPlaceMapImage({ source, selected: 0, camera: null }))!;
    expect(isJpeg(first.image)).toBe(true);
    keep('map-1-all.jpg', first.image!);
    expect(first.places.map((p) => p.name)).toEqual(['中埔穀倉農創園區', '不存在的地方amanaplanacanal', '赤崁樓']);
    const [chiayi, nowhere, tainan] = first.places.map((p) => p.point);
    expect(nowhere).toBeNull();
    // 中埔 (Chiayi) lies north-east of 赤崁樓 (Tainan); the frame holds both.
    expect(chiayi![0]).toBeGreaterThan(tainan![0]);
    expect(chiayi![1]).toBeGreaterThan(tainan![1]);
    const { center, zoom } = first.camera!;
    expect(center[1]).toBeLessThan(chiayi![0]);
    expect(center[1]).toBeGreaterThan(tainan![0]);
    expect(zoom).toBeGreaterThan(6);
    expect(zoom).toBeLessThan(12);

    const state = {
      id: 'a'.repeat(22),
      source,
      places: first.places,
      selected: 0,
      camera: first.camera,
      createdAt: Date.now(),
    };
    // ▶ twice: 赤崁樓 comes to the middle, at the zoom the map is at.
    const toTainan = map.pressRequest({ ...state, selected: 1 }, 'next');
    const second = (await snapshot.renderPlaceMapImage({ places: state.places, ...toTainan }))!;
    keep('map-2-tainan.jpg', second.image!);
    expect(second.camera!.zoom).toBeCloseTo(zoom, 5);
    expect(Math.abs(second.camera!.center[0] - tainan![1])).toBeLessThan(1e-4);
    expect(Math.abs(second.camera!.center[1] - tainan![0])).toBeLessThan(1e-4);

    // ＋ three times from there, then → : closer in, then east.
    let camera = second.camera!;
    let n = 1;
    for (const action of ['in', 'in', 'in', 'right'] as const) {
      const request = map.pressRequest({ ...state, selected: 2, camera }, action);
      const next = (await snapshot.renderPlaceMapImage({ places: state.places, ...request }))!;
      expect(isJpeg(next.image)).toBe(true);
      keep(`map-3-${n++}-${action}.jpg`, next.image!);
      if (action === 'right') expect(next.camera!.center[0]).toBeGreaterThan(camera.center[0]);
      else {
        expect(next.camera!.zoom).toBeCloseTo(camera.zoom + 1, 5);
        // Zoom keeps the place in the middle above the card, in sight.
        expect(Math.abs(next.camera!.center[0] - tainan![1])).toBeLessThan(1e-4);
        expect(Math.abs(next.camera!.center[1] - tainan![0])).toBeLessThan(1e-4);
      }
      camera = next.camera!;
    }
  }, 120_000);

  it('serves the live map page with what it needs to load', async () => {
    const message = (await map.placeMapMessage('```map\n赤崁樓 | 臺南市中西區民族路二段212號\n```'))!;
    const url = (message.components[1].toJSON().components.at(-1) as any).url as string;
    const response = await fetch(url);
    expect(response.status).toBe(200);
    expect(response.headers.get('content-security-policy')).toContain("connect-src 'self' https:");
    expect(await response.text()).toContain('赤崁樓 | 臺南市中西區民族路二段212號');
    for (const asset of ['place-map.js', 'app.css', 'vendor/maplibre-gl-6.17.0/maplibre-gl.js'])
      expect((await fetch(`http://127.0.0.1:${PORT}/${asset}`)).status, asset).toBe(200);
  }, 60_000);
});
