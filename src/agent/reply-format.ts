import { existsSync } from 'node:fs';
import { resolve } from 'node:path';
import { config } from '../config.js';

/**
 * What piscord asks of a Pi agent's replies.
 *
 * Places on a map (「可以在piscord 上做類似的功能嗎」, 2026-11-28, after piweb's
 * place maps): the agent lists the places it named in a ```map block, which
 * goes to Discord as a map picture with a numbered pin per place and buttons
 * that move it (live-page/place-map.ts).
 *
 * Pi gets it through piweb's reply-format extension
 * (~/src/piweb/pi-extensions/piweb-reply-format.ts), which appends
 * PIWEB_REPLY_GUIDANCE to the system prompt of each run. Not Pi's
 * --append-system-prompt: that replaces ~/.pi/agent/APPEND_SYSTEM.md.
 */
export const PLACE_MAP_GUIDANCE =
  'Places on a map: when your reply gives the address or location of physical places someone may go to ' +
  '(venues, shops, event sites, street addresses), end the reply with a fenced code block whose language is ' +
  '`map`, one place per line (up to 10) written as `name | address`: the place\'s own name (the venue, not ' +
  'the event), then its street address with city and district, e.g. `中埔穀倉農創園區 | 嘉義縣中埔鄉頂山門36號`. ' +
  'A line may be just the name or just the address when that is all you know. Discord shows the block as one ' +
  'map with a numbered pin per line and buttons to move it, each place opening in Google Maps. Keep naming ' +
  'the places in your text as usual; the block only adds the map. No physical place, no block.';

/** piweb's extension, beside the renderer the live pages already use. */
export function replyFormatExtension(): string {
  return resolve(config.livePageAssetsDir, '../pi-extensions/piweb-reply-format.ts');
}

/**
 * What a Pi process is started with so its replies list their places for a
 * map. Nothing when maps cannot be drawn here: they are drawn on the live
 * page's snapshot tab, so they need the live page and its in-place pictures.
 */
export function piReplyFormatSpawn(): { args: string[]; env: Record<string, string> } {
  const extension = replyFormatExtension();
  const maps = Boolean(config.livePageEnabled && config.livePagePublicUrl && config.liveRichImages);
  if (!maps || !existsSync(extension)) return { args: [], env: {} };
  return { args: ['--extension', extension], env: { PIWEB_REPLY_GUIDANCE: PLACE_MAP_GUIDANCE } };
}
