/**
 * Message processing loop.
 *
 * Polls SQLite for pending messages, dispatches to pi agent, sends response
 * back to Discord. Enforces per-channel serial processing and global
 * concurrency limit.
 */

import { config } from '../config.js';
import { logger } from '../logger.js';
import {
  channelsWithPending,
  claimNextMessage,
  clearPendingMessages,
  markMessageAborted,
  markMessageDone,
  markMessageFailed,
  recoverStuckMessages,
  logMessage,
  getChannel,
} from '../db.js';
import { invokeAgent, UNTIL_DONE_MARKER } from './invoke.js';
import { invokeAgy, isAgyModelRef } from './agy.js';
import { invokeClaudeTmux, isClaudeTmuxModelRef } from './claude-tmux.js';
import { abortRpcSession, getRpcSession, closeAllRpcSessions, closeRpcSession } from './rpc-session.js';
import { parseOutboxMarkers } from './outbox.js';
import { richImagesActive } from '../live-page/server.js';
import {
  discardLiveResponse,
  discardThinkingMessage,
  postNotice,
  sendResponse,
  sendFilesResponse,
  setTyping,
} from '../discord/client.js';
import { createEventStreamer } from '../discord/stream-events.js';
import { computeEffectiveChannelSettings } from './channel-settings.js';
import type { AgentResult } from '../types.js';
import {
  MODEL_GONE_ERROR,
  MODEL_RESTARTING_NOTICE,
  couldNotReachModel,
  localModelUrl,
  waitForModel,
} from './model-wait.js';

/** Channels currently being processed (per-channel serial lock) */
const activeChannels = new Set<string>();
const activeTaskPromises = new Set<Promise<void>>();
const activeTaskControllers = new Map<number, AbortController>();
const activeChannelControllers = new Map<string, AbortController>();

let running = false;
let pollTimer: NodeJS.Timeout | undefined;
let stopPromise: Promise<void> | null = null;

export function isChannelProcessing(jid: string): boolean {
  return activeChannels.has(jid);
}

export function abortChannelTask(jid: string): { aborted: boolean; cleared: number } {
  const controller = activeChannelControllers.get(jid);
  const aborted = Boolean(controller);
  if (controller) {
    controller.abort();
  }
  const cleared = clearPendingMessages(jid);
  return { aborted, cleared };
}

/** Stop the active turn, preferring Pi's session-preserving RPC abort. */
export function stopChannelTask(jid: string): {
  aborted: boolean;
  cleared: number;
  preservedSession: boolean;
} {
  const channel = getChannel(jid);
  if (channel && abortRpcSession(channel.folder)) {
    return { aborted: true, cleared: 0, preservedSession: true };
  }

  const controller = activeChannelControllers.get(jid);
  if (controller) controller.abort();
  return { aborted: Boolean(controller), cleared: 0, preservedSession: false };
}

/**
 * Interrupt the in-flight run for a channel WITHOUT clearing queued messages.
 *
 * Used when a new user message should pre-empt the current run ("pi stop" then
 * process the new message). Aborts the active controller (SIGTERM → SIGKILL the
 * pi subprocess); the aborted task marks its own message failed and frees the
 * per-channel lock, so the next poll dispatches whatever is queued (including
 * the new message the caller enqueues afterwards).
 *
 * Returns true only if a live, not-already-aborted run was interrupted — so a
 * burst of messages during a single run reports the interrupt exactly once.
 */
export function interruptChannelTask(jid: string): boolean {
  const controller = activeChannelControllers.get(jid);
  if (!controller || controller.signal.aborted) return false;
  controller.abort();
  return true;
}

export function startProcessingLoop(): void {
  if (running) return;

  running = true;
  stopPromise = null;

  // Recover any messages stuck in 'processing' from a previous crash.
  const recovered = recoverStuckMessages();
  if (recovered > 0) {
    logger.info({ count: recovered }, 'Recovered stuck messages');
  }

  schedulePoll(0);
}

export function stopProcessingLoop(opts: { timeoutMs?: number } = {}): Promise<void> {
  if (stopPromise) {
    return stopPromise;
  }

  running = false;
  clearPollTimer();

  stopPromise = drainActiveTasks(opts.timeoutMs ?? config.shutdownTimeoutMs).finally(() => {
    closeAllRpcSessions();
  });
  return stopPromise;
}

function schedulePoll(delayMs = config.pollInterval): void {
  if (!running || pollTimer) return;

  pollTimer = setTimeout(() => {
    pollTimer = undefined;
    poll();
  }, delayMs);
}

function clearPollTimer(): void {
  if (!pollTimer) return;
  clearTimeout(pollTimer);
  pollTimer = undefined;
}

function poll(): void {
  if (!running) return;

  try {
    dispatch();
  } catch (err: any) {
    logger.error({ err: err.message }, 'Poll error');
  } finally {
    schedulePoll();
  }
}

function dispatch(): void {
  if (activeTaskPromises.size >= config.maxConcurrency) return;

  for (const jid of channelsWithPending()) {
    if (activeChannels.has(jid)) continue;
    if (activeTaskPromises.size >= config.maxConcurrency) break;

    const msg = claimNextMessage(jid);
    if (!msg) continue;

    const controller = new AbortController();
    activeChannels.add(jid);
    activeTaskControllers.set(msg.rowid, controller);
    activeChannelControllers.set(jid, controller);

    const taskPromise = processMessage(
      jid,
      msg.rowid,
      msg.sender_name,
      msg.content,
      controller.signal,
      msg.attachments,
    ).finally(() => {
      activeChannels.delete(jid);
      activeTaskControllers.delete(msg.rowid);
      activeChannelControllers.delete(jid);
      activeTaskPromises.delete(taskPromise);

      if (running) {
        schedulePoll(0);
      }
    });

    activeTaskPromises.add(taskPromise);
  }
}

async function drainActiveTasks(timeoutMs: number): Promise<void> {
  if (activeTaskPromises.size === 0) {
    return;
  }

  const initialDrain = Promise.allSettled([...activeTaskPromises]);
  const drainedGracefully = await waitForPromise(initialDrain, timeoutMs);
  if (drainedGracefully) {
    return;
  }

  logger.warn(
    { timeoutMs, activeTasks: activeTaskPromises.size },
    'Shutdown timeout reached; aborting in-flight message processing',
  );

  for (const controller of activeTaskControllers.values()) {
    controller.abort();
  }

  if (activeTaskPromises.size > 0) {
    await Promise.race([
      Promise.allSettled([...activeTaskPromises]),
      new Promise<void>((resolve) => setTimeout(resolve, 5_000)),
    ]);
  }
}

async function waitForPromise(promise: Promise<unknown>, timeoutMs: number): Promise<boolean> {
  if (timeoutMs === 0) {
    return false;
  }

  let timer: NodeJS.Timeout | undefined;

  try {
    await Promise.race([
      promise,
      new Promise((resolve) => {
        timer = setTimeout(resolve, timeoutMs);
      }),
    ]);
  } finally {
    if (timer) clearTimeout(timer);
  }

  return activeTaskPromises.size === 0;
}

async function processMessage(
  jid: string,
  rowid: number,
  senderName: string,
  content: string,
  signal: AbortSignal,
  attachments?: string | null,
): Promise<void> {
  const channel = getChannel(jid);
  if (!channel) {
    logger.warn({ jid }, 'Channel disappeared during processing');
    markMessageFailed(rowid);
    return;
  }

  logger.info({ jid, senderName, len: content.length }, 'Processing message');

  const typingLoop = createTypingLoop(jid);

  try {
    const prompt = `[Discord user: ${senderName}]\n${content}`;

    logMessage(jid, 'user', content);

    const effective = computeEffectiveChannelSettings(channel);

    // Stream pi's intermediate thinking/tool events into the channel live so
    // the user can watch what the agent is doing instead of staring at a
    // typing indicator. Final assistant text still falls through to the
    // outbox/marker path below.
    const onEvent = createEventStreamer(jid, {
      enabled: channel.thinkingToolStatusEnabled,
    });

    // Persistent RPC session path (steer-able). Falls back to the one-shot
    // print path for attachments and the until-done loop, which the RPC prompt
    // path doesn't carry. The session stays warm for in-flight steering.
    const useRpc =
      config.rpcSteer && !attachments && content.indexOf(UNTIL_DONE_MARKER) === -1;

    // agy models are not pi models: the whole turn is delegated to the
    // Antigravity CLI, which owns its own tools and conversation store. It has
    // no RPC/steer mode, so this branch precedes the RPC one.
    const useAgy = isAgyModelRef(effective.rawModelRef);
    // Claude Code models run in a persistent per-channel TUI under tmux, which
    // owns its own conversation; retire any warm pi process first.
    const useClaudeTmux = isClaudeTmuxModelRef(effective.rawModelRef);
    if (useClaudeTmux && config.claudeTmuxEnabled) closeRpcSession(channel.folder);

    // A pi turn on a model served from this machine waits while that server
    // restarts, instead of failing after pi's ~16 s of retries (model-wait.ts).
    const modelUrl = useClaudeTmux || useAgy ? null : localModelUrl(effective.rawModelRef);
    let toolRan = false;
    const onPiEvent = (event: any) => {
      if (event?.type === 'tool_execution_start') toolRan = true;
      return onEvent(event);
    };
    const runPi = (): Promise<AgentResult> =>
      useRpc
        ? getRpcSession(channel.folder, {
            model: effective.rawModelRef || undefined,
            thinking: effective.hasManagedThinking ? effective.effectiveThinking : undefined,
            cwd: effective.effectiveCwd,
          }).prompt(prompt, onPiEvent)
        : invokeAgent(channel.folder, prompt, {
            model: effective.rawModelRef || undefined,
            thinking: effective.hasManagedThinking ? effective.effectiveThinking : undefined,
            cwd: effective.effectiveCwd,
            signal,
            attachments,
            onEvent: onPiEvent,
          });
    const modelUp = modelUrl ? await waitForLocalModel(jid, modelUrl, signal) : true;

    let result: AgentResult = useClaudeTmux
      ? config.claudeTmuxEnabled
        ? await invokeClaudeTmux(channel.folder, prompt, {
            channelJid: jid,
            turnId: rowid,
            model: effective.rawModelRef,
            thinking: effective.hasManagedThinking ? effective.effectiveThinking : undefined,
            cwd: effective.effectiveCwd,
            signal,
            attachments,
            onEvent,
            onBackgroundReply: async (text) => {
              const { text: outText, files: outFiles } = parseOutboxMarkers(text, undefined, {
                keepImages: richImagesActive(),
              });
              const sent =
                outFiles.length > 0
                  ? await sendFilesResponse(jid, outText, outFiles)
                  : await sendResponse(jid, outText);
              if (!sent) throw new Error('Claude background reply could not be delivered');
            },
          })
        : {
            ok: false,
            text: '',
            error:
              'Claude Code is disabled on this gateway (CLAUDE_TMUX_ENABLED=false). ' +
              'Switch models with /pi model, or enable the Claude tmux bridge in config.env.',
          }
      : useAgy
      ? await invokeAgy(channel.folder, prompt, {
          model: effective.rawModelRef,
          thinking: effective.hasManagedThinking ? effective.effectiveThinking : undefined,
          cwd: effective.effectiveCwd,
          signal,
          attachments,
          onEvent,
        })
      : modelUp
      ? await runPi()
      : { ok: false, text: '', error: MODEL_GONE_ERROR };

    // The server went away during the turn. Once it is back, ask again — but
    // only if no tool ran, so nothing the turn did can happen twice. pi leaves
    // the failed turn out of the model's context, so the question is asked once.
    if (
      modelUrl &&
      modelUp &&
      !result.ok &&
      !result.aborted &&
      !signal.aborted &&
      !toolRan &&
      couldNotReachModel(result.error)
    ) {
      logger.warn({ jid, error: result.error }, 'pi could not reach the model; asking again once it is back');
      // Clear the failed turn's preview before the next one starts its own.
      await discardLiveResponse(jid);
      await discardThinkingMessage(jid);
      result = (await waitForLocalModel(jid, modelUrl, signal))
        ? await runPi()
        : { ok: false, text: '', error: MODEL_GONE_ERROR };
    }

    // Both abort paths return without sending a reply, so the partially
    // streamed message would otherwise stay in the channel as if it were the
    // answer.
    if (signal.aborted) {
      void discardLiveResponse(jid);
      void discardThinkingMessage(jid);
      markMessageFailed(rowid);
      logger.info({ jid, rowid }, 'Message abandoned: shutdown interrupted processing');
      return;
    }

    if (result.aborted) {
      void discardLiveResponse(jid);
      void discardThinkingMessage(jid);
      markMessageAborted(rowid);
      logger.info({ jid, rowid }, 'Message processing aborted with session preserved');
      return;
    }

    if (result.ok) {
      // Method C: extract [[image:/file:]] markers; attach those files, send the rest as text.
      // With rich replies, pictures stay in the text and go up where they stand.
      const { text: outText, files: outFiles } = parseOutboxMarkers(result.text, undefined, {
        keepImages: richImagesActive(),
      });
      const sent =
        outFiles.length > 0
          ? await sendFilesResponse(jid, outText, outFiles)
          : await sendResponse(jid, outText);
      if (!sent) {
        markMessageFailed(rowid);
        logger.warn({ jid }, 'Agent response generated but could not be delivered to Discord');
        return;
      }

      logMessage(jid, 'assistant', result.text);
      markMessageDone(rowid);
      logger.info({ jid, responseLen: result.text.length }, 'Message processed');
      return;
    }

    const errMsg = `⚠️ Agent error: ${result.error?.slice(0, 300) || 'unknown error'}`;
    await sendResponse(jid, errMsg);
    markMessageFailed(rowid);
    logger.warn({ jid, error: result.error }, 'Agent returned error');
  } catch (err: any) {
    if (signal.aborted) {
      markMessageFailed(rowid);
      logger.info({ jid, rowid }, 'Message abandoned: shutdown interrupted processing');
      return;
    }

    logger.error({ jid, err: err.message }, 'processMessage failed');
    markMessageFailed(rowid);
    try {
      await sendResponse(jid, `⚠️ Internal error: ${err.message?.slice(0, 200)}`);
    } catch {
      // Nothing else to do here.
    }
  } finally {
    await typingLoop.stop();
  }
}

/** Wait for the model's server, telling the channel when that takes a while. */
async function waitForLocalModel(jid: string, modelUrl: string, signal: AbortSignal): Promise<boolean> {
  let removeNotice: (() => Promise<void>) | undefined;
  try {
    const up = await waitForModel(modelUrl, {
      signal,
      onWaiting: async () => {
        logger.warn({ jid, modelUrl }, 'The model is not answering; waiting for it to come back');
        removeNotice = await postNotice(jid, MODEL_RESTARTING_NOTICE);
      },
    });
    if (removeNotice) logger.info({ jid, modelUrl, up }, 'Stopped waiting for the model');
    return up;
  } finally {
    await removeNotice?.();
  }
}

function createTypingLoop(jid: string): { stop: () => Promise<void> } {
  let typingAlive = true;
  let cancelTypingDelay = () => {};

  const loop = (async () => {
    while (typingAlive) {
      await setTyping(jid);
      if (!typingAlive) break;

      const delay = cancellableSleep(8000);
      cancelTypingDelay = delay.cancel;
      await delay.promise;
      cancelTypingDelay = () => {};
    }
  })();

  return {
    stop: async () => {
      typingAlive = false;
      cancelTypingDelay();
      await loop;
    },
  };
}

function cancellableSleep(ms: number): { promise: Promise<void>; cancel: () => void } {
  let finished = false;
  let timer: NodeJS.Timeout | undefined;
  let resolvePromise: () => void = () => {};

  const promise = new Promise<void>((resolve) => {
    resolvePromise = () => {
      if (finished) return;
      finished = true;
      if (timer) clearTimeout(timer);
      resolve();
    };

    timer = setTimeout(resolvePromise, ms);
  });

  return {
    promise,
    cancel: resolvePromise,
  };
}
