import type { DisplayMessage, Quote } from "@/types";
import type { SessionAgentState } from "@/lib/sessions/types";
import { stripImageBytes } from "@/lib/sessions/storage";

/**
 * Per-session task runtime state. One Map<sessionId, SessionRuntimeSlot>
 * holds the slots for every session the panel has connected during this
 * mount lifetime. The active session's slot is what the public
 * `UseSession` interface exposes (via `deriveActiveView`); background
 * sessions accumulate streaming text / messages / etc. into their own
 * slot and surface them when the user switches back to that session.
 */
export type SessionRuntimeSlot = {
  streaming: boolean;
  streamingText: string;
  error: string | null;
  /** 最近一次 chat-error 的分类（见 ErrorKind）。null = 无/未分类。 */
  errorKind: import("@/lib/model-router/types").ErrorKind | null;
  /** Issue #500 — 当前报错是否来自模型 API 流（允许横幅渲染「重试」按钮）。 */
  errorRetryable: boolean;
  toast: { level: "warn" | "error" | "info"; text: string } | null;
  messages: DisplayMessage[];
  /** Mid-stream text accumulator. Equivalent to the legacy
   *  `accumulatedRef.current` (single-tenant). Consumed by chat-chunk /
   *  chat-done / chat-error / agent-step flush paths. */
  accumulated: string;
  /** #93 — 思考过程增量累积器（与 accumulated 并行）。flush 时落到 assistant 消息的 thinking 字段。 */
  streamingThinking: string;
  /** Equivalent to the legacy `streamFinishedRef.current`. */
  streamFinished: boolean;
  /** Issue #38 v1 — per-session page content references (not persisted). */
  quotes: Quote[];
  /** Issue #59 — most recent contextUsage snapshot, sourced from
   *  agent-usage wire events (mid-task) or getSessionAgent on session
   *  switch (mount/setActive). undefined when no LLM call has returned
   *  yet for this session — the composer hides the ring in that state. */
  usage?: SessionAgentState["contextUsage"];
  /** Issue #34 — broadcast snapshot of SW pendingInstructions for this session.
   *  Keyed by chatMessageId for O(1) lookup in chat-bubble render. */
  pendingByChatMessageId: Map<string, { createdAt: number }>;
  /** Locally queued IDs awaiting consumption or fallback, including cancelled
   *  IDs until the task settles so a late rejection can still resend siblings.
   *  Unlike the SW snapshot, this is updated synchronously on submission. */
  unconsumedInstructionIds: Set<string>;
  /** Optimistically removed messages, restored only if SW already drained them. */
  cancelledInstructionMessages: Map<string, Extract<DisplayMessage, { role: "user" }>>;
  /** Ignore delayed queue snapshots for consumed, cancelled, or resent IDs. */
  settledInstructionIds: Set<string>;
  /** Provider RPM 限流：streamChat 正在排队等待时的预计恢复时刻（epoch ms）。
   *  null = 未在限流等待。收到任一真实进展消息即清除。 */
  ratelimitResumeAt: number | null;
  /** 2.0 overlay — this slot is a live client of a run the SW started
   *  elsewhere (overlay handoff). The SW owns persistence while true, and
   *  instruction queuing is disabled (the drain lives on the origin port). */
  attachedRun: boolean;
};

export const EMPTY_SLOT: SessionRuntimeSlot = {
  streaming: false,
  streamingText: "",
  error: null,
  errorKind: null,
  errorRetryable: false,
  toast: null,
  messages: [],
  accumulated: "",
  streamingThinking: "",
  streamFinished: true,
  quotes: [],
  pendingByChatMessageId: new Map(),
  unconsumedInstructionIds: new Set(),
  cancelledInstructionMessages: new Map(),
  settledInstructionIds: new Set(),
  ratelimitResumeAt: null,
  attachedRun: false,
};

/**
 * Immutable patch helper. Returns a new Map with the slot for `id`
 * merged with `patch`. Compresses every `setMap(new Map(prev).set(...))`
 * boilerplate at call sites. Patch can be a partial object or a function
 * `(prev) => partial` for read-then-write updates.
 */
export function withSlot(
  prev: Map<string, SessionRuntimeSlot>,
  id: string,
  patch:
    | Partial<SessionRuntimeSlot>
    | ((s: SessionRuntimeSlot) => Partial<SessionRuntimeSlot>),
): Map<string, SessionRuntimeSlot> {
  const next = new Map(prev);
  const current = next.get(id) ?? EMPTY_SLOT;
  const resolved = typeof patch === "function" ? patch(current) : patch;
  next.set(id, { ...current, ...resolved });
  return next;
}

/**
 * #438 — drop screenshot base64 from a slot's messages. Only the active
 * session is rendered, so holding every visited session's screenshots in
 * `slots` is pure retention (a screenshot-heavy task can hold tens of MB).
 * Uses the same per-message strip as the storage boundary (`stripImageBytes`),
 * so panel-side release and at-rest shape can't drift apart.
 * Returns the SAME array when there was nothing to release, so callers can
 * skip the state update / React re-render.
 */
export function releaseImageBytes(messages: DisplayMessage[]): DisplayMessage[] {
  let changed = false;
  const next = messages.map((m) => {
    const stripped = stripImageBytes(m);
    if (stripped !== m) changed = true;
    return stripped;
  });
  return changed ? next : messages;
}

/**
 * Derive the active session's view. Returns EMPTY_SLOT when activeId is
 * null (bootstrap) or unknown (slot not yet initialized). The returned
 * object is the slot itself (referential identity preserved) when known,
 * which lets React's referential-equality optimizations short-circuit
 * unchanged renders.
 */
export function deriveActiveView(
  slots: Map<string, SessionRuntimeSlot>,
  activeId: string | null,
): SessionRuntimeSlot {
  if (!activeId) return EMPTY_SLOT;
  return slots.get(activeId) ?? EMPTY_SLOT;
}
