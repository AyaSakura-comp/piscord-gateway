import { mkdirSync, mkdtempSync, rmSync, writeFileSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { resolve } from 'node:path';
import { afterAll, afterEach, describe, expect, it, vi } from 'vitest';

// Pi is asked for a ```map block of a reply's places through piweb's
// reply-format extension (2026-11-28); only where the map can be drawn.

const root = mkdtempSync(resolve(tmpdir(), 'piscord-reply-format-'));
const assets = resolve(root, 'piweb/public');
mkdirSync(assets, { recursive: true });
mkdirSync(resolve(root, 'piweb/pi-extensions'));
writeFileSync(resolve(root, 'piweb/pi-extensions/piweb-reply-format.ts'), 'export default () => {};');
const saved = { ...process.env };

afterEach(() => {
  vi.resetModules();
  for (const key of Object.keys(process.env)) if (!(key in saved)) delete process.env[key];
  Object.assign(process.env, saved);
});
afterAll(() => rmSync(root, { recursive: true, force: true }));

async function spawnWith(env: Record<string, string>) {
  delete process.env.LIVE_PAGE_PUBLIC_URL;
  delete process.env.LIVE_RICH_IMAGES;
  Object.assign(process.env, { LIVE_PAGE_ASSETS_DIR: assets }, env);
  const { piReplyFormatSpawn, PLACE_MAP_GUIDANCE } = await import('../src/agent/reply-format.js');
  return { spawn: piReplyFormatSpawn(), guidance: PLACE_MAP_GUIDANCE };
}

describe('the reply format Pi is started with', () => {
  it('loads piweb\'s extension with the map guidance where maps are drawn', async () => {
    const { spawn, guidance } = await spawnWith({ LIVE_PAGE_PUBLIC_URL: 'https://x.test:8443' });
    expect(spawn.args).toEqual(['--extension', resolve(root, 'piweb/pi-extensions/piweb-reply-format.ts')]);
    expect(spawn.env).toEqual({ PIWEB_REPLY_GUIDANCE: guidance });
    // research's closing line asks for the block when the guidance does (pi-nodriver-browser).
    expect(guidance).toContain('`map`');
    expect(guidance).toContain('`name | address`');
  });

  it('asks nothing without the live page, its in-place pictures, or the extension', async () => {
    expect((await spawnWith({})).spawn).toEqual({ args: [], env: {} });
    vi.resetModules();
    expect((await spawnWith({ LIVE_PAGE_PUBLIC_URL: 'https://x.test', LIVE_RICH_IMAGES: 'false' })).spawn.args).toEqual([]);
    vi.resetModules();
    expect(
      (await spawnWith({ LIVE_PAGE_PUBLIC_URL: 'https://x.test', LIVE_PAGE_ASSETS_DIR: resolve(root, 'elsewhere') })).spawn.args,
    ).toEqual([]);
  });
});
