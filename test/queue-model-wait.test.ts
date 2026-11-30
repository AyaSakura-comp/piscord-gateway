import Database from 'better-sqlite3';
import { mkdtempSync, rmSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { afterEach, describe, expect, it, vi } from 'vitest';

const mocks = vi.hoisted(() => ({
  prompt: vi.fn(),
  sendResponse: vi.fn(),
  postNotice: vi.fn(),
  removeNotice: vi.fn(),
  answers: [] as boolean[],
}));

vi.mock('../src/agent/rpc-session.js', () => ({
  closeAllRpcSessions: vi.fn(),
  closeRpcSession: vi.fn(),
  getRpcSession: vi.fn(() => ({ prompt: mocks.prompt })),
}));

vi.mock('../src/discord/client.js', () => ({
  sendFilesResponse: vi.fn(),
  sendResponse: mocks.sendResponse,
  postNotice: mocks.postNotice,
  discardLiveResponse: vi.fn(),
  discardThinkingMessage: vi.fn(),
  setTyping: vi.fn(async () => {}),
}));

vi.mock('../src/discord/stream-events.js', () => ({
  createEventStreamer: vi.fn(() => vi.fn()),
}));

// The channel's model runs on this machine; whether it answers is scripted
// per test (true = up). The real waiting is covered in model-wait.test.ts.
vi.mock('../src/agent/model-wait.js', async (importOriginal) => {
  const real = await importOriginal<typeof import('../src/agent/model-wait.js')>();
  return {
    ...real,
    localModelUrl: () => 'http://127.0.0.1:8090/v1',
    waitForModel: (url: string, opts: any) =>
      real.waitForModel(url, {
        ...opts,
        everyMs: 1,
        answers: async () => mocks.answers.shift() ?? true,
      }),
  };
});

const originalEnv = { ...process.env };
const dirs: string[] = [];

afterEach(() => {
  vi.clearAllMocks();
  vi.resetModules();
  mocks.answers.length = 0;
  for (const key of ['DB_PATH', 'SESSIONS_DIR', 'POLL_INTERVAL_MS', 'MAX_CONCURRENCY', 'PI_CWD', 'RPC_STEER']) {
    if (originalEnv[key] === undefined) delete process.env[key];
    else process.env[key] = originalEnv[key];
  }
  for (const dir of dirs.splice(0)) rmSync(dir, { recursive: true, force: true });
});

async function runOneMessage(): Promise<string> {
  const dir = mkdtempSync(join(tmpdir(), 'piscord-queue-model-wait-'));
  dirs.push(dir);
  const dbPath = join(dir, 'gateway.db');
  Object.assign(process.env, {
    DB_PATH: dbPath,
    SESSIONS_DIR: join(dir, 'sessions'),
    POLL_INTERVAL_MS: '1',
    MAX_CONCURRENCY: '1',
    PI_CWD: dir,
    RPC_STEER: 'true',
  });
  mocks.postNotice.mockResolvedValue(mocks.removeNotice);
  mocks.sendResponse.mockResolvedValue(true);

  vi.resetModules();
  const db = await import('../src/db.js');
  const queue = await import('../src/agent/queue.js');
  db.initDb();
  try {
    db.registerChannel({
      jid: 'dc:wait',
      name: 'wait test',
      folder: 'ch_wait',
      requiresTrigger: false,
      isMain: false,
      modelOverride: '',
      thinkingOverride: '',
      cwdOverride: '',
      thinkingToolStatusEnabled: true,
    });
    db.enqueueMessage({
      channelJid: 'dc:wait',
      sender: 'u1',
      senderName: 'Alice',
      content: '你好',
      timestamp: new Date().toISOString(),
    });
    queue.startProcessingLoop();
    let status = '';
    await vi.waitFor(
      () => {
        const inspect = new Database(dbPath, { readonly: true });
        status = (inspect.prepare('select status from message_queue limit 1').get() as any).status;
        inspect.close();
        expect(['done', 'failed']).toContain(status);
      },
      { timeout: 3000, interval: 10 },
    );
    return status;
  } finally {
    await queue.stopProcessingLoop({ timeoutMs: 1000 });
    db.closeDb();
  }
}

const answer = { ok: true, text: '嗨！' };
const unreachable = { ok: false, text: '', error: 'Connection error.' };

describe('queue waits for a restarting local model', () => {
  it('answers right away when the model is up, with no notice', async () => {
    mocks.prompt.mockResolvedValueOnce(answer);
    expect(await runOneMessage()).toBe('done');
    expect(mocks.postNotice).not.toHaveBeenCalled();
    expect(mocks.prompt).toHaveBeenCalledTimes(1);
    expect(mocks.sendResponse).toHaveBeenCalledWith('dc:wait', '嗨！');
  });

  it('says the model is restarting, waits, then answers and removes the notice', async () => {
    mocks.answers.push(false, false, true);
    mocks.prompt.mockResolvedValueOnce(answer);
    expect(await runOneMessage()).toBe('done');
    expect(mocks.postNotice).toHaveBeenCalledWith('dc:wait', expect.stringContaining('模型正在重新啟動'));
    expect(mocks.removeNotice).toHaveBeenCalledTimes(1);
    expect(mocks.prompt).toHaveBeenCalledTimes(1);
    expect(mocks.sendResponse).toHaveBeenCalledWith('dc:wait', '嗨！');
  });

  it('asks again once the model is back when a turn could not reach it', async () => {
    // Up before the turn, down when the turn fails, back on the next check.
    mocks.answers.push(true, false, true);
    mocks.prompt.mockResolvedValueOnce(unreachable).mockResolvedValueOnce(answer);
    expect(await runOneMessage()).toBe('done');
    expect(mocks.prompt).toHaveBeenCalledTimes(2);
    expect(mocks.removeNotice).toHaveBeenCalledTimes(1);
    expect(mocks.sendResponse).toHaveBeenCalledTimes(1);
    expect(mocks.sendResponse).toHaveBeenCalledWith('dc:wait', '嗨！');
  });

  it('does not ask again after a tool ran, so nothing happens twice', async () => {
    mocks.prompt.mockImplementationOnce(async (_prompt: string, onEvent: (e: any) => void) => {
      onEvent({ type: 'tool_execution_start', toolName: 'bash' });
      return unreachable;
    });
    expect(await runOneMessage()).toBe('failed');
    expect(mocks.prompt).toHaveBeenCalledTimes(1);
    expect(mocks.sendResponse).toHaveBeenCalledWith('dc:wait', expect.stringContaining('Connection error.'));
  });

  it('does not ask again for errors that are not about reaching the model', async () => {
    mocks.prompt.mockResolvedValueOnce({ ok: false, text: '', error: '400 context length exceeded' });
    expect(await runOneMessage()).toBe('failed');
    expect(mocks.prompt).toHaveBeenCalledTimes(1);
  });
});
