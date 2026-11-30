import { createServer, type Server } from 'node:http';
import { mkdtempSync, rmSync, writeFileSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { afterEach, describe, expect, it, vi } from 'vitest';
import {
  couldNotReachModel,
  localModelUrl,
  modelAnswers,
  waitForModel,
} from '../src/agent/model-wait.js';

const dirs: string[] = [];
const servers: Server[] = [];

afterEach(async () => {
  for (const dir of dirs.splice(0)) rmSync(dir, { recursive: true, force: true });
  for (const server of servers.splice(0)) await new Promise((r) => server.close(r));
});

function piDir(settings: object, models: object): string {
  const dir = mkdtempSync(join(tmpdir(), 'piscord-model-wait-'));
  dirs.push(dir);
  writeFileSync(join(dir, 'settings.json'), JSON.stringify(settings));
  writeFileSync(join(dir, 'models.json'), JSON.stringify(models));
  return dir;
}

async function serve(status: () => number): Promise<string> {
  const server = createServer((req, res) => {
    res.statusCode = req.url === '/v1/models' ? status() : 404;
    res.end('{}');
  });
  servers.push(server);
  await new Promise<void>((r) => server.listen(0, '127.0.0.1', r));
  const { port } = server.address() as { port: number };
  return `http://127.0.0.1:${port}/v1`;
}

describe('localModelUrl', () => {
  const dir = () =>
    piDir(
      { defaultProvider: 'local-strata', defaultModel: 'qwen3.8-flash' },
      {
        providers: {
          'local-strata': { baseUrl: 'http://localhost:8090/v1' },
          'local-llama': { baseUrl: 'http://127.0.0.1:8001/v1' },
          'lan-box': { baseUrl: 'http://192.168.50.84:8090/v1' },
          cloud: { baseUrl: 'https://api.example.com/v1' },
        },
      },
    );

  it('finds the server of a model on this machine', () => {
    const d = dir();
    expect(localModelUrl('local-strata/qwen3.8-flash', d)).toBe('http://localhost:8090/v1');
    expect(localModelUrl('local-llama/qwen3.6-35b-q4', d)).toBe('http://127.0.0.1:8001/v1');
  });

  it("uses pi's default provider for an empty reference", () => {
    expect(localModelUrl('', dir())).toBe('http://localhost:8090/v1');
  });

  it('leaves cloud, other machines and unknown providers alone', () => {
    const d = dir();
    expect(localModelUrl('cloud/big-model', d)).toBeNull();
    expect(localModelUrl('lan-box/qwen', d)).toBeNull();
    expect(localModelUrl('openai-codex/gpt-5.5', d)).toBeNull();
    expect(localModelUrl('qwen3.8-flash', d)).toBeNull();
  });

  it('copes with missing or broken pi files', () => {
    const d = mkdtempSync(join(tmpdir(), 'piscord-model-wait-'));
    dirs.push(d);
    expect(localModelUrl('', d)).toBeNull();
    writeFileSync(join(d, 'models.json'), '{ not json');
    expect(localModelUrl('local-strata/qwen3.8-flash', d)).toBeNull();
  });
});

describe('modelAnswers', () => {
  it('is true for a server that answers and false while it loads (503)', async () => {
    let status = 503;
    const url = await serve(() => status);
    expect(await modelAnswers(url)).toBe(false);
    status = 200;
    expect(await modelAnswers(url)).toBe(true);
  });

  it('is false when nothing listens', async () => {
    const url = await serve(() => 200);
    await new Promise((r) => servers.pop()!.close(r));
    expect(await modelAnswers(url)).toBe(false);
  });
});

describe('waitForModel', () => {
  it('returns at once without a notice when the model answers', async () => {
    const onWaiting = vi.fn();
    expect(await waitForModel('u', { answers: async () => true, onWaiting })).toBe(true);
    expect(onWaiting).not.toHaveBeenCalled();
  });

  it('says it is waiting once, then returns when the model is back', async () => {
    const replies = [false, false, false, true];
    const answers = vi.fn(async () => replies.shift()!);
    const onWaiting = vi.fn();
    expect(await waitForModel('u', { answers, onWaiting, everyMs: 1 })).toBe(true);
    expect(onWaiting).toHaveBeenCalledTimes(1);
    expect(answers).toHaveBeenCalledTimes(4);
  });

  it('gives up after maxMs', async () => {
    expect(await waitForModel('u', { answers: async () => false, maxMs: 30, everyMs: 5 })).toBe(false);
  });

  it('stops waiting when the turn is aborted', async () => {
    const controller = new AbortController();
    const started = Date.now();
    const waiting = waitForModel('u', {
      answers: async () => false,
      everyMs: 60_000,
      signal: controller.signal,
      onWaiting: () => {
        setTimeout(() => controller.abort(), 10);
      },
    });
    expect(await waiting).toBe(false);
    expect(Date.now() - started).toBeLessThan(2000);
  });
});

describe('couldNotReachModel', () => {
  it('knows the ways pi says the server is gone', () => {
    for (const error of [
      'Connection error.',
      'fetch failed',
      'connect ECONNREFUSED 127.0.0.1:8090',
      'read ECONNRESET',
      'terminated',
      'other side closed',
    ]) {
      expect(couldNotReachModel(error)).toBe(true);
    }
  });

  it('leaves other errors alone', () => {
    for (const error of [
      undefined,
      '',
      '400 context length exceeded',
      'Agent invocation aborted',
      'No API key found for openai',
    ]) {
      expect(couldNotReachModel(error)).toBe(false);
    }
  });
});
