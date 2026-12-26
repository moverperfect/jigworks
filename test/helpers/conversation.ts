import { env, exports } from "cloudflare:workers";
import type { UIMessage } from "ai";
import { expect, vi } from "vitest";
import type { ConversationState, LastTurn, MessageMetadata } from "../../src/shared/conversation";
import { accessToken, testAccess } from "./access";
import { call, waitFor } from "./api";

// The Conversation as the Workspace page sees it: a socket that's sent every
// frame of every Turn, and the HTTP calls that start Turns.

export interface Frame {
  type: string;
  state?: ConversationState;
  messages?: UIMessage<MessageMetadata>[];
  /** Set on the Conversation a socket is sent when it connects. */
  connect?: boolean;
}

export interface Conversation {
  frames: Frame[];
  /** The first frame at or after index `from` that matches. */
  next(match: (frame: Frame) => boolean, from?: number): Promise<Frame>;
  send(frame: object): void;
  close(): void;
}

/** Opens the Workspace's Conversation socket, as the page does. */
export async function connect(id: string, headers: Record<string, string> = {}): Promise<Conversation> {
  const response = await upgrade(id, headers);
  expect(response.status).toBe(101);
  const socket = response.webSocket!;
  socket.accept();
  const frames: Frame[] = [];
  const listeners = new Set<() => void>();
  socket.addEventListener("message", (event) => {
    frames.push(JSON.parse(event.data as string) as Frame);
    for (const listener of listeners) listener();
  });
  return {
    frames,
    next(match, from = 0) {
      return new Promise((resolve, reject) => {
        const look = () => {
          const found = frames.slice(from).find(match);
          if (!found) return;
          listeners.delete(look);
          clearTimeout(timer);
          resolve(found);
        };
        const timer = setTimeout(() => {
          listeners.delete(look);
          reject(new Error(`No matching frame in: ${frames.map((frame) => frame.type).join(", ")}`));
        }, 60_000);
        listeners.add(look);
        look();
      });
    },
    send: (frame) => socket.send(JSON.stringify(frame)),
    close: () => socket.close(),
  };
}

/** The upgrade request the page sends, with any headers overridden. */
export async function upgrade(id: string, headers: Record<string, string> = {}): Promise<Response> {
  return exports.default.fetch(
    new Request(`${testAccess.origin}/api/workspaces/${id}/conversation`, {
      headers: {
        Upgrade: "websocket",
        "Cf-Access-Jwt-Assertion": await accessToken({ email: testAccess.developer }),
        Origin: testAccess.origin,
        "Sec-Fetch-Site": "same-origin",
        ...headers,
      },
    }),
  );
}

/** Starts a Turn with the Developer's message. */
export function startTurn(id: string, message: string): Promise<Response> {
  return call(`/api/workspaces/${id}/turns`, { method: "POST", body: { message } });
}

/** Runs a Turn and waits for it to end, Check and retries included. */
export async function runTurn(id: string, conversation: Conversation, message: string): Promise<LastTurn> {
  const from = conversation.frames.length;
  const response = await startTurn(id, message);
  expect(response.status).toBe(202);
  return turnEnd(conversation, from);
}

/** How the first Turn to start at or after frame `from` ended. */
export async function turnEnd(conversation: Conversation, from: number): Promise<LastTurn> {
  const started = await turnStart(conversation, from);
  const ended = await conversation.next(
    (frame) => frame.type === "cf_agent_state" && frame.state?.turn === null,
    conversation.frames.indexOf(started),
  );
  return ended.state!.lastTurn!;
}

/**
 * How the Turn that a Workspace created from a message started ended. That
 * Turn may end before a socket connects, so the state the socket is first
 * sent may already have it.
 */
export async function firstTurnEnd(id: string): Promise<LastTurn> {
  const conversation = await connect(id);
  const { state } = await conversation.next((frame) => frame.type === "cf_agent_state");
  const ended = state!.turn ? await turnEnd(conversation, 0) : state!.lastTurn!;
  conversation.close();
  return ended;
}

/** The state frame saying a Turn started, at or after frame `from`. */
export function turnStart(conversation: Conversation, from: number): Promise<Frame> {
  return conversation.next((frame) => frame.type === "cf_agent_state" && Boolean(frame.state?.turn), from);
}

/** The Conversation as a new visit sees it: the history sent when a socket connects. */
export async function history(id: string): Promise<UIMessage<MessageMetadata>[]> {
  const conversation = await connect(id);
  const frame = await conversation.next((frame) => frame.type === "cf_agent_chat_messages");
  conversation.close();
  return frame.messages!;
}

/** The `turn` log lines written while `act` ran. */
export async function turnLines(act: () => Promise<unknown>): Promise<Record<string, unknown>[]> {
  const logged = vi.spyOn(console, "log");
  try {
    await act();
    return logged.mock.calls
      .map(([line]) => (typeof line === "string" && line.startsWith("{") ? JSON.parse(line) : null))
      .filter((line) => line?.event === "turn");
  } finally {
    logged.mockRestore();
  }
}

/**
 * Runs `act`, in which the Workspace's Preview logs `line`. When the platform
 * waits for the Preview's logs, its wait lasts until the line has arrived: a
 * slow machine can take longer to deliver it than the tests' half a second
 * (PREVIEW_LOGS_WAIT_MS). Only that wait is made longer, so if the platform
 * doesn't wait, it still reads the logs too soon.
 */
export async function whileLogging<T>(id: string, line: string, act: () => Promise<T>): Promise<T> {
  const wait = scheduler.wait.bind(scheduler);
  const waits = vi.spyOn(scheduler, "wait").mockImplementation(async (ms, options) => {
    await wait(ms, options);
    if (ms !== env.PREVIEW_LOGS_WAIT_MS) return;
    await waitFor(
      async () => env.WORKSPACES.getByName(id).previewLogs(),
      (logs) => logs.some(({ message }) => message.includes(line)),
    );
  });
  try {
    return await act();
  } finally {
    waits.mockRestore();
  }
}

/** What each tool call in the Agent's messages returned, or the error it failed with, in order. */
export async function toolResults(id: string): Promise<{ tool: string; result: unknown }[]> {
  return (await history(id))
    .flatMap((message: UIMessage) => message.parts)
    .filter((part) => part.type.startsWith("tool-"))
    .map((part) => {
      const tool = part as { type: string; output?: unknown; errorText?: string };
      return { tool: tool.type.slice("tool-".length), result: tool.errorText ?? tool.output };
    });
}

/** All the text an assistant message streamed. */
export function textOf(message: UIMessage): string {
  return message.parts.map((part) => (part.type === "text" ? part.text : "")).join("");
}
