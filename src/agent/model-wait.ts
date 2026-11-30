/**
 * Wait out a model server on this machine that is restarting.
 *
 * piscord's default model runs here (Strata on :8090), and restarting it takes
 * one to five minutes. pi's own retries give up after about 16 s, so a message
 * that arrived meanwhile was answered "⚠️ Agent error: Connection error." and
 * lost. The queue asks the model's server before a pi turn, and again once
 * after a turn that could not reach it, and waits for it to come back.
 *
 * Only servers on this machine are waited for: a cloud provider that cannot be
 * reached is not restarting, and its error should reach the user at once.
 */
import { readFileSync } from 'node:fs';
import { homedir } from 'node:os';
import { join } from 'node:path';

export const MODEL_WAIT_MS = 5 * 60_000;
export const MODEL_RESTARTING_NOTICE = '⏳ 模型正在重新啟動，好了會馬上回答（最多等 5 分鐘）。';
export const MODEL_GONE_ERROR = '模型 5 分鐘內都沒有回來，請稍後再傳一次。';

function piAgentDir(): string {
  return process.env.PI_CODING_AGENT_DIR || join(homedir(), '.pi/agent');
}

function readJson(path: string): any {
  try {
    return JSON.parse(readFileSync(path, 'utf8'));
  } catch {
    return undefined;
  }
}

function isThisMachine(hostname: string): boolean {
  return (
    hostname === 'localhost' ||
    hostname === '[::1]' ||
    hostname === '0.0.0.0' ||
    /^127\.\d+\.\d+\.\d+$/.test(hostname)
  );
}

/**
 * The base URL of the model's server when it runs on this machine, else null.
 * An empty reference is pi's own default model (settings.json).
 */
export function localModelUrl(modelRef: string, dir = piAgentDir()): string | null {
  const slash = modelRef.indexOf('/');
  const provider = modelRef
    ? slash > 0
      ? modelRef.slice(0, slash)
      : ''
    : readJson(join(dir, 'settings.json'))?.defaultProvider ?? '';
  if (!provider) return null;
  const baseUrl = readJson(join(dir, 'models.json'))?.providers?.[provider]?.baseUrl;
  if (typeof baseUrl !== 'string') return null;
  try {
    return isThisMachine(new URL(baseUrl).hostname) ? baseUrl : null;
  } catch {
    return null;
  }
}

/** Whether the model's server answers. One still loading its model says 503. */
export async function modelAnswers(baseUrl: string, timeoutMs = 3000): Promise<boolean> {
  try {
    const res = await fetch(`${baseUrl.replace(/\/+$/, '')}/models`, {
      signal: AbortSignal.timeout(timeoutMs),
    });
    await res.body?.cancel().catch(() => {});
    return res.status < 500;
  } catch {
    return false;
  }
}

// What pi reports when the model's server is down or went away mid-reply:
// the OpenAI SDK's "Connection error.", undici's "fetch failed"/"terminated".
const UNREACHABLE =
  /connection error|ECONNREFUSED|ECONNRESET|fetch failed|socket hang up|other side closed|\bterminated\b/i;

export function couldNotReachModel(error: string | undefined): boolean {
  return Boolean(error && UNREACHABLE.test(error));
}

function pause(ms: number, signal?: AbortSignal): Promise<void> {
  return new Promise((resolve) => {
    if (signal?.aborted) return resolve();
    const done = () => {
      clearTimeout(timer);
      signal?.removeEventListener('abort', done);
      resolve();
    };
    const timer = setTimeout(done, ms);
    signal?.addEventListener('abort', done, { once: true });
  });
}

/**
 * Resolve true once the server answers, false after `maxMs` or on abort.
 * `onWaiting` runs once, only when the server did not answer at first.
 */
export async function waitForModel(
  baseUrl: string,
  opts: {
    signal?: AbortSignal;
    maxMs?: number;
    everyMs?: number;
    answers?: (baseUrl: string) => Promise<boolean>;
    onWaiting?: () => void | Promise<void>;
  } = {},
): Promise<boolean> {
  const answers = opts.answers ?? modelAnswers;
  if (await answers(baseUrl)) return true;
  if (opts.signal?.aborted) return false;
  await opts.onWaiting?.();
  const end = Date.now() + (opts.maxMs ?? MODEL_WAIT_MS);
  while (Date.now() < end) {
    await pause(opts.everyMs ?? 3000, opts.signal);
    if (opts.signal?.aborted) return false;
    if (await answers(baseUrl)) return true;
  }
  return false;
}
