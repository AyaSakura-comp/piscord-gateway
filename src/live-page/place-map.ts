/**
 * Places on a map, in Discord (「可以在piscord 上做類似的功能嗎」, then
 * 「我想要讓discord 也可以操作…操作地圖」, 2026-11-28).
 *
 * piweb draws a reply's ```map block (one `name | address` per line) as a map
 * that fingers move. A Discord message cannot hold a live map, so the block
 * goes up as a picture of it, drawn by piweb's own place-map.js in the snapshot
 * tab (the same colours, numbered pins and card), with buttons under it that
 * move it: the place before or after, zoom, pan, every place again. Each press
 * draws a new picture into the same message. A link button opens the live map
 * on the web page (/m/<id>), where fingers move it as in piweb.
 *
 * What a map shows is kept on disk (one JSON file per map, as long as the live
 * pages), so its buttons still work after a restart.
 */
import { mkdirSync } from 'node:fs';
import { readdir, readFile, rename, stat, unlink, writeFile } from 'node:fs/promises';
import { randomBytes } from 'node:crypto';
import { resolve } from 'node:path';
import {
  ActionRowBuilder,
  AttachmentBuilder,
  ButtonBuilder,
  ButtonStyle,
  MessageFlags,
  type ButtonInteraction,
} from 'discord.js';
import { config } from '../config.js';
import { logger } from '../logger.js';
import { renderPlaceMapImage } from './snapshot.js';

export interface MapPlace {
  name: string;
  address: string;
  /** [lat, lon], or null where no lookup found it. */
  point: [number, number] | null;
}

/** The canvas's middle, [lon, lat], and the zoom. */
export interface MapCamera {
  center: [number, number];
  zoom: number;
}

export interface MapState {
  id: string;
  /** The ```map block's lines, as the web page renders them. */
  source: string;
  places: MapPlace[];
  /** The place in front: its card at the foot, its pin standing out. */
  selected: number;
  /** What the picture shows now; null until drawn. */
  camera: MapCamera | null;
  createdAt: number;
}

/** What the renderer is asked for one picture. */
export interface StillRequest {
  selected: number;
  /** null: every place in one frame; a place in the middle; or exactly this. */
  camera: null | { place: number; zoom?: number } | MapCamera;
  /** CSS px to move the camera by, after placing it. */
  pan?: [number, number];
}

/** The picture's size in CSS px (drawn at the snapshot scale). */
export const MAP_WIDTH = 640;
export const MAP_HEIGHT = 400;
const MIN_ZOOM = 3;
const MAX_ZOOM = 19;
const MAX_PLACES = 10;

export const MAP_ACTIONS = ['prev', 'next', 'out', 'in', 'all', 'left', 'up', 'down', 'right'] as const;
export type MapAction = (typeof MAP_ACTIONS)[number];

const BUTTON_PREFIX = 'pmap';
const ID_RE = /^[A-Za-z0-9_-]{22}$/;

/** The lines inside a ```map fence (the fence itself dropped). */
export function mapBlockBody(source: string): string {
  const lines = source.replace(/\n+$/, '').split('\n');
  if (/^ {0,3}(`{3,}|~{3,})/.test(lines[0] ?? '')) lines.shift();
  if (lines.length && /^ {0,3}(`{3,}|~{3,})\s*$/.test(lines.at(-1)!)) lines.pop();
  return lines.join('\n');
}

/**
 * The places as piweb's parsePlaces reads them (`name | address`, or one of
 * them; list markers dropped; no repeats; at most 10), for the text that goes
 * with the picture or stands in for it.
 */
export function parseMapPlaces(body: string): Array<{ name: string; address: string }> {
  const seen = new Set<string>();
  const places: Array<{ name: string; address: string }> = [];
  for (const raw of body.split('\n')) {
    const line = raw
      .replace(/^\s*(?:[-*+•·]|\d+[.)、])\s*/, '')
      .replace(/\s+/g, ' ')
      .trim();
    if (!line) continue;
    const [name, ...rest] = line.split(/\s*[|｜]\s*/).filter(Boolean);
    if (!name) continue;
    const address = rest.join(' ');
    const key = `${name}\n${address}`;
    if (seen.has(key)) continue;
    seen.add(key);
    places.push({ name, address });
    if (places.length === MAX_PLACES) break;
  }
  return places;
}

/** The place in Google Maps, as piweb's cards open it. */
export function placeSearchUrl({ name, address }: { name: string; address: string }): string {
  const query = address ? `${name} ${address}` : name;
  return `https://www.google.com/maps/search/?api=1&query=${encodeURIComponent(query)}`;
}

/** Discord's Markdown would read these in a link's text. */
const escapeLinkText = (text: string) => text.replace(/([\\[\]*_~`|>])/g, '\\$1');

/**
 * The places as a numbered list, each name opening Google Maps; the angle
 * brackets keep Discord from unfurling every link into a preview.
 */
export function placeList(places: Array<{ name: string; address: string }>): string {
  return places
    .map(
      (place, i) =>
        `${i + 1}. [${escapeLinkText(place.name)}](<${placeSearchUrl(place)}>)` +
        (place.address ? `　${escapeLinkText(place.address)}` : ''),
    )
    .join('\n');
}

/** What a button press asks the renderer to draw next. */
export function pressRequest(state: MapState, action: MapAction): StillRequest {
  const count = state.places.length;
  const camera = state.camera;
  const located = (i: number) => Boolean(state.places[i]?.point);
  switch (action) {
    case 'prev':
    case 'next': {
      const selected = (state.selected + (action === 'next' ? 1 : -1) + count) % count;
      // As a swipe in piweb's full-screen map: the place comes to the middle,
      // at the zoom the map is at. A place with no pin leaves the map as it is.
      if (!located(selected)) return { selected, camera };
      return { selected, camera: { place: selected, zoom: camera?.zoom } };
    }
    case 'in':
    case 'out': {
      if (!camera) return { selected: state.selected, camera: null };
      const zoom = Math.min(MAX_ZOOM, Math.max(MIN_ZOOM, camera.zoom + (action === 'in' ? 1 : -1)));
      return { selected: state.selected, camera: { center: camera.center, zoom } };
    }
    case 'all':
      return { selected: state.selected, camera: null };
    default: {
      const step = { left: [-1, 0], right: [1, 0], up: [0, -1], down: [0, 1] }[action];
      return {
        selected: state.selected,
        camera,
        pan: [Math.round((step[0] * MAP_WIDTH) / 3), Math.round((step[1] * MAP_HEIGHT) / 3)],
      };
    }
  }
}

/** Where the live map of `id` is on the web, or null without a public URL. */
export function placeMapPageUrl(id: string): string | null {
  return config.livePagePublicUrl ? `${config.livePagePublicUrl}/m/${id}` : null;
}

const BUTTONS: Record<MapAction, { label: string; name: string }> = {
  prev: { label: '◀', name: '上一個地點' },
  next: { label: '▶', name: '下一個地點' },
  out: { label: '－', name: '縮小' },
  in: { label: '＋', name: '放大' },
  all: { label: '全部', name: '顯示全部地點' },
  left: { label: '←', name: '往左' },
  up: { label: '↑', name: '往上' },
  down: { label: '↓', name: '往下' },
  right: { label: '→', name: '往右' },
};

/** The buttons under a map: places and zoom, then pan and the live map. */
export function mapButtons(state: MapState): ActionRowBuilder<ButtonBuilder>[] {
  const button = (action: MapAction) =>
    new ButtonBuilder()
      .setCustomId(`${BUTTON_PREFIX}:${state.id}:${action}`)
      .setLabel(BUTTONS[action].label)
      .setStyle(ButtonStyle.Secondary);
  const first = (state.places.length > 1 ? (['prev', 'next'] as MapAction[]) : []).concat([
    'out',
    'in',
    'all',
  ]);
  const second = (['left', 'up', 'down', 'right'] as MapAction[]).map(button);
  const url = placeMapPageUrl(state.id);
  if (url) second.push(new ButtonBuilder().setLabel('互動地圖').setEmoji('🗺️').setStyle(ButtonStyle.Link).setURL(url));
  return [
    new ActionRowBuilder<ButtonBuilder>().addComponents(first.map(button)),
    new ActionRowBuilder<ButtonBuilder>().addComponents(second),
  ];
}

// ── storage ────────────────────────────────────────────────────────────

function mapsDir(): string {
  return resolve(config.livePageDir, '..', 'place-maps');
}

function statePath(id: string): string {
  return resolve(mapsDir(), `${id}.json`);
}

export async function saveMapState(state: MapState): Promise<void> {
  mkdirSync(mapsDir(), { recursive: true });
  const path = statePath(state.id);
  const tmp = `${path}.${process.pid}.${randomBytes(4).toString('hex')}.tmp`;
  await writeFile(tmp, JSON.stringify(state));
  await rename(tmp, path);
}

export async function loadMapState(id: string): Promise<MapState | null> {
  if (!ID_RE.test(id)) return null;
  try {
    const saved = JSON.parse(await readFile(statePath(id), 'utf8'));
    if (!Array.isArray(saved.places) || typeof saved.source !== 'string') return null;
    return { ...saved, id };
  } catch {
    return null;
  }
}

/** Each saved map's source (its ```map lines); a map's places never change. */
const mapSources = new Map<string, string>();
/** The sources of maps whose first picture is being drawn, not saved yet: their pins are looked up too. */
const drawingSources = new Set<string>();

/**
 * Whether a place, by the name and address the live map asks with, is on a
 * map piscord drew. The live map's page has no login, so Google's card is
 * looked up only for those (server.ts, /api/place-info), never for anything
 * a visitor names.
 */
export async function isMappedPlace(name: string, address: string): Promise<boolean> {
  if (!name && !address) return false;
  const holds = (source: string) => (!name || source.includes(name)) && (!address || source.includes(address));
  for (const source of drawingSources) if (holds(source)) return true;
  let ids: string[];
  try {
    ids = (await readdir(mapsDir())).filter((f) => f.endsWith('.json')).map((f) => f.slice(0, -5));
  } catch {
    return false;
  }
  for (const id of mapSources.keys()) if (!ids.includes(id)) mapSources.delete(id);
  for (const id of ids) {
    let source = mapSources.get(id);
    if (source === undefined) {
      source = (await loadMapState(id))?.source;
      if (source === undefined) continue;
      mapSources.set(id, source);
    }
    if (holds(source)) return true;
  }
  return false;
}

let lastCleanup = 0;

/** Maps go when their live pages do (LIVE_PAGE_RETENTION_DAYS after their last press). */
async function cleanupOldMaps(): Promise<void> {
  if (config.livePageRetentionDays <= 0 || Date.now() - lastCleanup < 6 * 3_600_000) return;
  lastCleanup = Date.now();
  const cutoff = Date.now() - config.livePageRetentionDays * 86_400_000;
  try {
    for (const name of await readdir(mapsDir())) {
      if (!name.endsWith('.json')) continue;
      const path = resolve(mapsDir(), name);
      const info = await stat(path).catch(() => null);
      if (info && info.mtimeMs < cutoff) await unlink(path).catch(() => undefined);
    }
  } catch (err: any) {
    if (err?.code !== 'ENOENT') logger.warn({ err: err?.message }, 'place-map: cleanup failed');
  }
}

// ── messages ───────────────────────────────────────────────────────────

export interface PlaceMapMessage {
  content: string;
  files: AttachmentBuilder[];
  components: ActionRowBuilder<ButtonBuilder>[];
}

const mapFile = (image: Buffer) => new AttachmentBuilder(image, { name: 'map.jpg' });

/**
 * The message a ```map block becomes: its places as a list of Google Maps
 * links, the picture and the buttons; only the list when no picture could be
 * drawn (no place found, or the renderer failed).
 */
export async function placeMapMessage(source: string): Promise<PlaceMapMessage | null> {
  const body = mapBlockBody(source);
  const listed = parseMapPlaces(body);
  if (!listed.length) return null;
  const content = placeList(listed);
  const id = randomBytes(16).toString('base64url').slice(0, 22);
  // Its places are looked up while it is drawn (/api/place-point), before it is saved.
  drawingSources.add(body);
  const drawn = await renderPlaceMapImage({ source: body, selected: 0, camera: null })
    .catch(() => null)
    .finally(() => drawingSources.delete(body));
  if (!drawn?.image || !drawn.camera) return { content, files: [], components: [] };
  const state: MapState = {
    id,
    source: body,
    places: drawn.places,
    selected: 0,
    camera: drawn.camera,
    createdAt: Date.now(),
  };
  try {
    await saveMapState(state);
  } catch (err: any) {
    // The picture still goes up; only its buttons would have nothing to move.
    logger.warn({ err: err?.message }, 'place-map: saving the map failed');
    return { content, files: [mapFile(drawn.image)], components: [] };
  }
  void cleanupOldMaps();
  return { content, files: [mapFile(drawn.image)], components: mapButtons(state) };
}

/** Presses on one map, one at a time, each building on the last. */
const pressing = new Map<string, Promise<void>>();

export function isPlaceMapButton(customId: string): boolean {
  return customId.startsWith(`${BUTTON_PREFIX}:`);
}

/** A press on a map's button: draw the next picture into the same message. */
export function handlePlaceMapButton(interaction: ButtonInteraction): Promise<void> {
  const [, id, action] = interaction.customId.split(':');
  const run = (pressing.get(id) ?? Promise.resolve()).then(() => press(interaction, id, action));
  const settled = run.catch((err) =>
    logger.warn({ id, action, err: err?.message }, 'place-map: press failed'),
  );
  pressing.set(id, settled);
  void settled.then(() => {
    if (pressing.get(id) === settled) pressing.delete(id);
  });
  return settled;
}

async function press(interaction: ButtonInteraction, id: string, action: string): Promise<void> {
  const state = await loadMapState(id);
  if (!state || !(MAP_ACTIONS as readonly string[]).includes(action)) {
    await interaction.reply({ content: '這張地圖已經過期了。', flags: MessageFlags.Ephemeral });
    return;
  }
  // Drawing takes longer than the three seconds Discord waits for an answer.
  await interaction.deferUpdate();
  const request = pressRequest(state, action as MapAction);
  const drawn = await renderPlaceMapImage({ places: state.places, ...request }).catch(() => null);
  if (!drawn?.image || !drawn.camera) {
    await interaction.followUp({ content: '地圖暫時畫不出來，請再按一次。', flags: MessageFlags.Ephemeral });
    return;
  }
  state.selected = request.selected;
  state.camera = drawn.camera;
  await saveMapState(state);
  await interaction.editReply({
    files: [mapFile(drawn.image)],
    attachments: [],
    components: mapButtons(state),
  });
}

// ── the live map on the web ────────────────────────────────────────────

const json = (value: unknown) => JSON.stringify(value).replace(/</g, '\\u003c');

/**
 * The map full screen in the browser, as piweb's own (place-map.js
 * openPlaceMapViewer): one finger pans, two pinch, the cards at the foot. ✕
 * leaves the map's still card under it.
 */
export function renderPlaceMapPageHtml(state: MapState): string {
  const title = state.places.map((place) => place.name).join('、');
  return `<!doctype html>
<html lang="zh-Hant" data-theme="dark">
<head>
<meta charset="utf-8">
<meta name="viewport" content="width=device-width, initial-scale=1, viewport-fit=cover">
<meta name="robots" content="noindex, nofollow">
<title>${escapeHtml(title || '地圖')}</title>
<link rel="stylesheet" href="/app.css">
<style>
  html, body { margin: 0; min-height: 100%; background: var(--bg); color: var(--text); }
  main { box-sizing: border-box; max-width: 600px; margin: 0 auto; padding: calc(env(safe-area-inset-top) + 16px) 16px 24px; }
  main .place-map { width: 100%; margin: 0; }
</style>
<script>
  if (matchMedia('(prefers-color-scheme: light)').matches) document.documentElement.dataset.theme = 'light';
</script>
</head>
<body>
<main class="msg-text"></main>
<script type="application/json" id="places">${json(state.source)}</script>
<script type="module">
  import { renderPlaceMap, openPlaceMapViewer } from '/place-map.js';
  const card = renderPlaceMap(JSON.parse(document.getElementById('places').textContent));
  if (card) {
    document.querySelector('main').append(card);
    const open = () => card.dataset.state === 'ready' && (observer.disconnect(), openPlaceMapViewer(card));
    const observer = new MutationObserver(open);
    observer.observe(card, { attributes: true, attributeFilter: ['data-state'] });
    open();
  }
</script>
</body>
</html>
`;
}

function escapeHtml(text: string): string {
  return text.replace(/[&<>"']/g, (c) => `&#${c.charCodeAt(0)};`);
}
