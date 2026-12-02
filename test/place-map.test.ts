import { mkdtempSync, readdirSync, rmSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { resolve } from 'node:path';
import { afterAll, beforeEach, describe, expect, it, vi } from 'vitest';

// 「可以在piscord 上做類似的功能嗎」 then 「我想要讓discord 也可以操作…操作地圖」
// (2026-11-28): a reply's ```map block goes to Discord as a map picture with
// buttons that move it, each press drawing the next picture into the same
// message. The drawing itself (piweb's place-map.js in the snapshot tab) is
// stood in for here; what is asked of it, and what goes to Discord, is not.

const root = mkdtempSync(resolve(tmpdir(), 'piscord-place-map-'));
process.env.LIVE_PAGE_DIR = resolve(root, 'live-pages');
process.env.LIVE_PAGE_PUBLIC_URL = 'https://maps.example.test:8443/';

const drawn: any[] = [];
let failNext = false;
/** Run while a picture is drawn (what the snapshot tab may ask meanwhile). */
let whileDrawing: (() => Promise<void>) | null = null;
vi.mock('../src/live-page/snapshot.js', () => ({
  renderPlaceMapImage: vi.fn(async (request: any) => {
    drawn.push(structuredClone(request));
    await whileDrawing?.();
    if (failNext) {
      failNext = false;
      return null;
    }
    // Looked up: the points piweb's lookups would find, none for 不存在的地方.
    const known: Record<string, [number, number] | null> = {
      中埔穀倉農創園區: [23.42, 120.52],
      不存在的地方: null,
      赤崁樓: [22.99, 120.2],
    };
    const places =
      request.places ??
      [...new Set(String(request.source).split('\n').map((line) => line.replace(/^\s*(?:[-*]|\d+[.)])\s*/, '').split(/\s*[|｜]\s*/)[0]).filter(Boolean))].map(
        (name) => ({ name, address: '', point: known[name] ?? null }),
      );
    const zoom = request.camera?.zoom ?? 9;
    const center = request.camera?.center ?? [120.36, 23.2];
    return { image: Buffer.from(`jpeg ${drawn.length}`), places, camera: { center, zoom } };
  }),
}));

const map = await import('../src/live-page/place-map.js');

afterAll(() => rmSync(root, { recursive: true, force: true }));
beforeEach(() => {
  drawn.length = 0;
  failNext = false;
  whileDrawing = null;
});

const BLOCK = [
  '```map',
  '1. 中埔穀倉農創園區 | 嘉義縣中埔鄉頂山門36號',
  '- 不存在的地方',
  '赤崁樓｜臺南市中西區民族路二段212號',
  '赤崁樓 | 臺南市中西區民族路二段212號',
  '```',
].join('\n');

const ids = (rows: any[]) => rows.map((row) => row.toJSON().components.map((c: any) => c.custom_id ?? c.url));
const labels = (rows: any[]) => rows.map((row) => row.toJSON().components.map((c: any) => c.label));

describe('a ```map block in Discord', () => {
  it('reads its places as piweb does: list markers dropped, either bar, no repeats', () => {
    expect(map.parseMapPlaces(map.mapBlockBody(BLOCK))).toEqual([
      { name: '中埔穀倉農創園區', address: '嘉義縣中埔鄉頂山門36號' },
      { name: '不存在的地方', address: '' },
      { name: '赤崁樓', address: '臺南市中西區民族路二段212號' },
    ]);
  });

  it('lists them as numbered Google Maps links that Discord does not unfurl', () => {
    const list = map.placeList([
      { name: '中埔穀倉農創園區', address: '嘉義縣中埔鄉頂山門36號' },
      { name: 'A [B] *C*', address: '' },
    ]);
    expect(list.split('\n')).toEqual([
      `1. [中埔穀倉農創園區](<https://www.google.com/maps/search/?api=1&query=${encodeURIComponent('中埔穀倉農創園區 嘉義縣中埔鄉頂山門36號')}>)　嘉義縣中埔鄉頂山門36號`,
      `2. [A \\[B\\] \\*C\\*](<https://www.google.com/maps/search/?api=1&query=${encodeURIComponent('A [B] *C*')}>)`,
    ]);
  });

  it('goes up as a picture of every place with its list and the buttons that move it', async () => {
    const message = (await map.placeMapMessage(BLOCK))!;
    expect(drawn).toEqual([
      { source: map.mapBlockBody(BLOCK), selected: 0, camera: null },
    ]);
    expect(message.content.split('\n')).toHaveLength(3);
    expect(message.files.map((f: any) => f.name)).toEqual(['map.jpg']);
    expect(labels(message.components)).toEqual([
      ['◀', '▶', '－', '＋', '全部'],
      ['←', '↑', '↓', '→', '互動地圖'],
    ]);
    const [[prev], [left, , , , live]] = ids(message.components);
    const id = prev.split(':')[1];
    expect(prev).toBe(`pmap:${id}:prev`);
    expect(left).toBe(`pmap:${id}:left`);
    // The live map, where fingers move it.
    expect(live).toBe(`https://maps.example.test:8443/m/${id}`);
    // What it shows is kept, so a press after a restart still knows.
    expect(await map.loadMapState(id)).toMatchObject({
      id,
      source: map.mapBlockBody(BLOCK),
      selected: 0,
      camera: { center: [120.36, 23.2], zoom: 9 },
    });
  });

  // The snapshot tab asks /api/place-point for the pins of the map it draws
  // (「另外他載入地圖太久了」, 2026-12-02), before the map is saved.
  it('its places count as on a map while its first picture is drawn, and once it is saved', async () => {
    const block = '```map\n林百貨 | 臺南市中西區忠義路二段63號\n```';
    const mapped = () => map.isMappedPlace('林百貨', '臺南市中西區忠義路二段63號');
    expect(await mapped()).toBe(false);
    let during: boolean | null = null;
    whileDrawing = async () => {
      during = await mapped();
    };
    failNext = true;
    await map.placeMapMessage(block);
    expect(during).toBe(true);
    // Not drawn, not saved: not on a map.
    expect(await mapped()).toBe(false);
    await map.placeMapMessage(block);
    expect(await mapped()).toBe(true);
    expect(await map.isMappedPlace('台北101', '台北市信義區')).toBe(false);
  });

  it('one place: no buttons to step between places', async () => {
    const message = (await map.placeMapMessage('```map\n赤崁樓 | 臺南市中西區民族路二段212號\n```'))!;
    expect(labels(message.components)[0]).toEqual(['－', '＋', '全部']);
  });

  it('the list alone when no picture can be drawn, and nothing for a block with no place', async () => {
    failNext = true;
    const message = (await map.placeMapMessage(BLOCK))!;
    expect(message.files).toEqual([]);
    expect(message.components).toEqual([]);
    expect(message.content).toContain('[赤崁樓](<https://www.google.com/maps/search/');
    expect(await map.placeMapMessage('```map\n\n```')).toBeNull();
  });
});

describe('a press on a map button', () => {
  const state = (over: Partial<any> = {}) => ({
    id: 'x'.repeat(22),
    source: '',
    places: [
      { name: 'a', address: '', point: [23, 120] },
      { name: 'b', address: '', point: null },
      { name: 'c', address: '', point: [22, 121] },
    ],
    selected: 0,
    camera: { center: [120.5, 22.5] as [number, number], zoom: 9 },
    createdAt: 0,
    ...over,
  });

  it('brings the next or previous place to the middle at the zoom the map is at, round the ends', () => {
    expect(map.pressRequest(state({ selected: 1 }), 'next')).toEqual({
      selected: 2,
      camera: { place: 2, zoom: 9 },
    });
    expect(map.pressRequest(state(), 'prev')).toEqual({ selected: 2, camera: { place: 2, zoom: 9 } });
    // A place with no pin leaves the map where it is (its card says so).
    expect(map.pressRequest(state(), 'next')).toEqual({ selected: 1, camera: state().camera });
  });

  it('zooms about the middle within 3 to 19, pans a third of the picture, and frames every place again', () => {
    expect(map.pressRequest(state(), 'in').camera).toEqual({ center: [120.5, 22.5], zoom: 10 });
    expect(map.pressRequest(state(), 'out').camera).toEqual({ center: [120.5, 22.5], zoom: 8 });
    expect(map.pressRequest(state({ camera: { center: [0, 0], zoom: 19 } }), 'in').camera).toMatchObject({ zoom: 19 });
    expect(map.pressRequest(state(), 'left')).toEqual({ selected: 0, camera: state().camera, pan: [-213, 0] });
    expect(map.pressRequest(state(), 'down').pan).toEqual([0, 133]);
    expect(map.pressRequest(state({ selected: 2 }), 'all')).toEqual({ selected: 2, camera: null });
  });

  function interaction(customId: string) {
    const calls: string[] = [];
    const edits: any[] = [];
    return {
      calls,
      edits,
      customId,
      deferUpdate: vi.fn(async () => void calls.push('defer')),
      editReply: vi.fn(async (payload: any) => {
        calls.push('edit');
        edits.push(payload);
      }),
      reply: vi.fn(async (payload: any) => void calls.push(`reply ${payload.content}`)),
      followUp: vi.fn(async (payload: any) => void calls.push(`followUp ${payload.content}`)),
    };
  }

  it('draws the next picture into the same message, each press building on the last', async () => {
    const message = (await map.placeMapMessage(BLOCK))!;
    const id = ids(message.components)[0][0].split(':')[1];
    drawn.length = 0;

    // Two quick presses: the second waits for the first, then zooms from it.
    const next = interaction(`pmap:${id}:next`);
    const zoom = interaction(`pmap:${id}:in`);
    await Promise.all([
      map.handlePlaceMapButton(next as any),
      map.handlePlaceMapButton(zoom as any),
    ]);
    expect(next.calls).toEqual(['defer', 'edit']);
    expect(zoom.calls).toEqual(['defer', 'edit']);
    expect(drawn.map(({ selected, camera, pan }) => ({ selected, camera, pan }))).toEqual([
      // 2 has no pin: the map stays, its card comes to the front.
      { selected: 1, camera: { center: [120.36, 23.2], zoom: 9 }, pan: undefined },
      { selected: 1, camera: { center: [120.36, 23.2], zoom: 10 }, pan: undefined },
    ]);
    // Drawn where they were found, not looked up again.
    expect(drawn[0].places.map((p: any) => p.point)).toEqual([[23.42, 120.52], null, [22.99, 120.2]]);
    const edit = zoom.edits[0];
    expect(edit.attachments).toEqual([]);
    expect(edit.files.map((f: any) => f.name)).toEqual(['map.jpg']);
    expect(ids(edit.components)).toEqual(ids(message.components));
    expect(await map.loadMapState(id)).toMatchObject({ selected: 1, camera: { zoom: 10 } });
  });

  it('says so when the picture cannot be drawn, leaving the map as it was', async () => {
    const message = (await map.placeMapMessage(BLOCK))!;
    const id = ids(message.components)[0][0].split(':')[1];
    failNext = true;
    const press = interaction(`pmap:${id}:in`);
    await map.handlePlaceMapButton(press as any);
    expect(press.calls).toEqual(['defer', 'followUp 地圖暫時畫不出來，請再按一次。']);
    expect(await map.loadMapState(id)).toMatchObject({ camera: { zoom: 9 } });
  });

  it('answers a press on a map that is gone without drawing anything', async () => {
    const press = interaction(`pmap:${'y'.repeat(22)}:in`);
    await map.handlePlaceMapButton(press as any);
    expect(press.calls).toEqual(['reply 這張地圖已經過期了。']);
    expect(drawn).toEqual([]);
    expect(map.isPlaceMapButton('pmap:abc:in')).toBe(true);
    expect(map.isPlaceMapButton('model:abc')).toBe(false);
  });
});

describe('the live map page', () => {
  it('opens piweb\'s full-screen map on the block\'s lines, with nothing in them read as HTML', () => {
    const html = map.renderPlaceMapPageHtml({
      id: 'z'.repeat(22),
      source: '</script><b>x</b> | 臺南',
      places: [{ name: '</script><b>x</b>', address: '臺南', point: null }],
      selected: 0,
      camera: null,
      createdAt: 0,
    });
    expect(html).toContain("import { renderPlaceMap, openPlaceMapViewer } from '/place-map.js';");
    expect(html).toContain('"\\u003c/script>\\u003cb>x\\u003c/b> | 臺南"');
    expect(html).toContain('<title>&#60;/script&#62;&#60;b&#62;x&#60;/b&#62;</title>');
    expect(html.match(/<\/script>/g)).toHaveLength(3);
  });

  it('keeps its maps beside the live pages, not among them', () => {
    expect(readdirSync(resolve(root, 'place-maps')).some((f) => f.endsWith('.json'))).toBe(true);
  });
});
