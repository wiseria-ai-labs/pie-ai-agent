import type { ChatMessage } from "@/lib/model-router";
import type { DisplayMessage } from "@/types";

/**
 * Issue #500 — Build the fallback `ChatMessage[]` payload for manual retry
 * from a session's panel display messages without adding a new user bubble.
 *
 * - Excludes queued/unconsumed mid-task instructions (the SW drains them
 *   separately via `drainPending` so including them here would duplicate them).
 * - Truncates after the last non-queued `user` message so any partial
 *   `assistant` bubble flushed from an interrupted stream before the error
 *   is dropped rather than left as an illegal trailing assistant turn.
 * - Preserves `expandedForLLM` (slash/quote/file expansions) and carries any
 *   in-memory `attachments` on that final user turn (R10/R14 image replay).
 */
export function buildRetryChatMessages(
  messages: DisplayMessage[],
  unconsumedInstructionIds?: ReadonlySet<string>,
): ChatMessage[] {
  const isQueued = (m: DisplayMessage): boolean =>
    m.role === "user" &&
    m.id !== undefined &&
    !!unconsumedInstructionIds?.has(m.id);

  let lastUserIdx = -1;
  for (let i = messages.length - 1; i >= 0; i--) {
    const m = messages[i]!;
    if (m.role === "user" && !isQueued(m)) {
      lastUserIdx = i;
      break;
    }
  }

  const prefix = lastUserIdx >= 0 ? messages.slice(0, lastUserIdx + 1) : messages;
  const flat = prefix.filter(
    (m): m is Extract<DisplayMessage, { role: "user" | "assistant" }> =>
      (m.role === "user" && !isQueued(m)) || m.role === "assistant",
  );

  return flat.map((m, idx): ChatMessage => {
    const isLastUserTurn = idx === flat.length - 1 && m.role === "user";
    if (m.role === "user") {
      return {
        role: "user",
        content: m.expandedForLLM ?? m.content,
        ...(isLastUserTurn && m.attachments?.length
          ? { attachments: m.attachments }
          : {}),
      };
    }
    return {
      role: "assistant",
      content: m.content,
    };
  });
}

/**
 * Issue #500 — the failed `agent-summary` row of the error being retried is
 * superseded by the retry, so drop it (otherwise every failed attempt stacks a
 * "FAILED" row above the eventual answer). Only the latest summary is a
 * candidate, and only if no real user turn follows it (queued mid-task
 * instructions may sit after it — `insertBeforeInstructions`).
 */
export function dropRetriedFailure(
  messages: DisplayMessage[],
  unconsumedInstructionIds?: ReadonlySet<string>,
): DisplayMessage[] {
  for (let i = messages.length - 1; i >= 0; i--) {
    const m = messages[i]!;
    if (m.role === "agent-summary") {
      return m.success ? messages : [...messages.slice(0, i), ...messages.slice(i + 1)];
    }
    if (m.role === "user" && !(m.id !== undefined && unconsumedInstructionIds?.has(m.id))) {
      return messages;
    }
  }
  return messages;
}
