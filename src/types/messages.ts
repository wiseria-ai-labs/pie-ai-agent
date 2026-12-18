import type { ChatMessage } from "@/lib/model-router";
import type { ErrorKind } from "@/lib/model-router/types";
import type { Attachment } from "@/lib/images";
import type { FileAttachment } from "@/lib/files/types";
import type { CapturedActionPayload, RecordedAction } from "@/lib/recording/types";
import type { Quote, QuoteAddedMessage, PickerStartMessage, PickerStopMessage } from "./quotes";
import type { MemoryEntry } from "@/lib/memory/types";
import type { OverlayTask } from "@/lib/overlay/protocol";

// --- Page Content ---

export interface ExtractedFrameContent {
  frameId: number;
  frameUrl: string;
  origin: string | null;
  crossOrigin: boolean;
  parentFrameId: number | null;
  content: string;
  truncated?: true;
  unreachable?: true;
  reason?: "sandbox" | "extension-child" | "about-blank" | "frame-error" | "not-responding";
}

export interface PageContent {
  title: string;
  url: string;
  description: string;
  content: string;
  frames: ExtractedFrameContent[];
}

// --- Side Panel → Service Worker (via Port) ---

export interface ChatStartMessage {
  type: "chat-start";
  messages: ChatMessage[];
  /**
   * M1-U3 — session this stream is bound to. The SW writes step-boundary
   * snapshots to `session_${sessionId}_agent` (D2). Required: a chat-start
   * without a sessionId is rejected; this prevents a misconfigured panel
   * from silently writing nothing instead of writing to the wrong session.
   *
   * Trust face: the panel and SW are within the same BYOK extension
   * boundary; sessionId here carries the same trust as `messages` —
   * Chrome's port API does not let a content script forge port name +
   * payload.
   */
  sessionId: string;
  /**
   * Issue #353 — fallback title (deriveTitleFromMessages of the first user
   * message) computed by the panel from the SAME `updated` message array it
   * persists. Carried here so the SW's M2-U3 title-generation race-guard no
   * longer has to read the sentinel back from disk — the panel's fire-and-forget
   * persistMessages IDB write is not guaranteed to land before the SW receives
   * chat-start, which silently skipped title generation (~30-50% miss under
   * load). Optional / additive: absent from older panel builds, in which case
   * the SW falls back to the disk sentinel read. Only meaningful on the first
   * user message (the only case the SW triggers title generation).
   */
  fallbackTitle?: string;
  /**
   * Issue #473 — the panel's OWN window's active tab, captured when the user
   * pressed send. The service worker has no window of its own, so any
   * `chrome.tabs.query({active:true})` it issues resolves against whatever
   * window was last focused — a user who switches windows right after sending
   * would have the task bound to the wrong tab. When present, the SW pins this
   * tab id and never falls back to an active-tab query.
   *
   * Optional / additive: older panels omit it and the SW keeps the legacy
   * active-tab capture.
   */
  anchorTabId?: number;
  /**
   * Issue #500 — manual retry triggered from a retryable error banner.
   * When true:
   *   - if the SW still holds a preserved in-flight checkpoint (`stepIndex > 0`,
   *     non-image, no `lastTaskSynth`), it resumes `runAgentLoop` directly from
   *     that raw `agentMessages` snapshot without appending a new user turn;
   *   - otherwise (step-1 failure or R14 image tombstone), it replays `messages`
   *     using the session's current instance/model selection;
   *   - async title generation is skipped so retrying never fires an extra
   *     concurrent LLM call or overwrites an existing title.
   */
  retry?: true;
  /**
   * 2.0 overlay — the tab whose overlay document owns this task's port.
   * The port dies when that page navigates, so the SW must NOT treat the
   * disconnect as "user closed the panel" for these runs: it keeps the loop
   * alive, drives the in-page capsule, and persists the messages the dead
   * document would have persisted.
   */
  overlayTabId?: number;
  /**
   * 2.0 overlay — this turn carries an EDITABLE selection, so the run may
   * offer `propose_rewrite` (write-back is only possible there). Absent for
   * read-only selections and for the side panel.
   */
  editableSelection?: boolean;
  /**
   * Pie 2.0 memory — entries the overlay prefetched while the user was typing
   * (spec §5.5). The SW turns them into ONE untrusted `<user_memory>` block on
   * the live task turn (outside the trusted `<user_task>`) and emits the
   * `memory-used` chip; the loop then skips its own pick for this task.
   *
   * Optional / additive: absent from the side panel (the loop picks on its
   * own) and from older overlay builds.
   */
  memoryPick?: MemoryEntry[];
  /** When the pick ran (the block's `as_of` timestamp). */
  memoryPickAsOf?: number;
  /**
   * 2.0 overlay — structured selection task (explain / translate / rewrite).
   * The overlay sends the DISPLAY text as the user message; the SW turns this
   * into the English model-facing instruction and the wire content. Absent
   * for plain chat.
   */
  overlayTask?: OverlayTask;
}

export interface ChatAbortMessage {
  type: "chat-abort";
}

/**
 * Issue #34 — panel → SW: enqueue a mid-task instruction.
 * Sent during streaming when user submits new input. SW writes a
 * PendingInstruction with the same chatMessageId.
 */
export interface ChatInstructionAddMessage {
  type: "chat-instruction-add";
  sessionId: string;
  /** ulid generated by panel; same value used on DisplayMessage.id. */
  chatMessageId: string;
  content: string;
  expandedForLLM?: string;
  attachments?: Attachment[];
  quotes?: Quote[];
}

/**
 * Issue #34 — panel → SW: remove a pending instruction by chatMessageId.
 * Idempotent: if SW already drained it, returns current state via broadcast.
 */
export interface ChatInstructionCancelMessage {
  type: "chat-instruction-cancel";
  sessionId: string;
  chatMessageId: string;
}

/**
 * output_file — panel → SW: request the SW to download a cached artifact to
 * disk. SW replies with FileOutputResultMessage. Routed over the per-session
 * swPort channel (transparent reconnect on SW idle-out).
 */
export interface DownloadOutputMessage {
  type: "download-output";
  artifactId: string;
}


/**
 * HITL — panel → SW: answer a `panel-request`. The body is the union from
 * usePanelRequest's PanelResponseBody (ok+data | reason). Routed over the
 * per-session swPort channel.
 */
export interface PanelResponseMessage {
  type: "panel-response";
  sessionId: string;
  requestId: string;
  ok: boolean;
  data?: unknown;
  reason?: string;
}

/**
 * HITL — panel → SW: "re-post every panel-request still pending for this
 * session". Sent when usePanelRequest mounts, when the user switches back to a
 * session, and on port reconnect; the SW re-sends with the same requestId so
 * the panel's single-active-slot state never duplicates a card.
 */
export interface PanelRequestSyncMessage {
  type: "panel-request-sync";
  sessionId: string;
}

/**
 * Issue #34 — SW → panel: broadcast current pending queue state.
 * Sent after every queue mutation (add / cancel / drain) and on panel
 * reconnect. Panel cross-references chatMessageId to slot.messages.id to
 * decide which bubbles get the pending badge.
 */
export interface ChatInstructionStateMessage {
  type: "chat-instruction-state";
  sessionId: string;
  pending: PendingInstructionStatePayload[];
}

export interface PendingInstructionStatePayload {
  chatMessageId: string;
  createdAt: number;
}

/** SW → panel: these instructions were drained into the next LLM request. */
export interface ChatInstructionsConsumedMessage {
  type: "chat-instructions-consumed";
  sessionId: string;
  chatMessageIds: string[];
}

/**
 * Issue #34 — SW → panel: instruction-add arrived after loop ended.
 * Panel reaction: fall back to normal chat-start with the same content.
 */
export interface ChatInstructionRejectedMessage {
  type: "chat-instruction-rejected";
  sessionId: string;
  chatMessageId: string;
  reason: "not-streaming";
}

// --- Service Worker → Side Panel (via Port) ---

export interface ChatChunkMessage {
  type: "chat-chunk";
  text: string;
  /** M2-U2 — session routing: every SW→panel message carries the sessionId
   *  so the panel can drop messages destined for a session that is no longer
   *  active (e.g. user opened a new session mid-stream). P1-11 / root fix
   *  for P0-1 cross-session contamination. */
  sessionId: string;
}

/** SW → Panel：思考过程增量（与 chat-chunk 并行；面板累积到 streamingThinking）。 #93 */
export interface ThinkingChunkMessage {
  type: "thinking-chunk";
  text: string;
  sessionId: string;
}

export interface ChatDoneMessage {
  type: "chat-done";
  usage?: { inputTokens: number; outputTokens: number };
  /** M2-U2 — session routing. See ChatChunkMessage.sessionId. */
  sessionId: string;
}

export interface ChatErrorMessage {
  type: "chat-error";
  error: string;
  /** 错误分类，用于 UI 分流（额度耗尽弹订阅 CTA 等）。仅 LLM-stream 错误带，本地错误省略。 */
  kind?: ErrorKind;
  /** Issue #500 — 标记本错误来自 agent loop 的模型 API 流失败，侧栏横幅据此渲染「重试」按钮。
   *  SW 本地错误（未选配置、配置已删除、resume 拒绝等）一律不设此字段。 */
  retryable?: true;
  /** M2-U2 — session routing. See ChatChunkMessage.sessionId. */
  sessionId: string;
}

/** SW → Panel：streamChat 撞到用户自设 RPM 上限，正在排队等待。panel 显示
 *  黄铜色倒计时（WorkingIndicator 等待变体），收到任一真实进展消息即清除。 */
export interface ChatRatelimitWaitMessage {
  type: "chat-ratelimit-wait";
  /** 预计恢复时刻（epoch ms）。waiter 竞争下实际可能更晚，panel 钳 ≥0 显示。 */
  resumeAt: number;
  sessionId: string;
}

/**
 * 2.0 overlay — SW → the overlay DOCUMENT only: the run needs the side panel
 * for something the in-page surface cannot do (a HITL card). The panel is
 * being opened with the same session attached; the overlay shows a one-line
 * explanation instead of a dead card.
 */
export interface OverlayNoticeMessage {
  type: "overlay-notice";
  sessionId: string;
  notice: "panel-request";
}

/**
 * 2.0 overlay — SW → Panel: this port was just attached to a task that is
 * already running (started by the overlay document, or by the panel before a
 * reconnect). Sent BEFORE the replay of the run's emits, so the slot enters
 * streaming mode before chunks arrive. The panel does not own this task's
 * persistence while attached; the SW does when the port goes away.
 */
export interface ChatAttachMessage {
  type: "chat-attach";
  sessionId: string;
}

/**
 * Issue #59 — SW → Panel: emitted after each agent step whose stream produced
 * a real `done.usage`. Panel mirrors into `slot.usage` for ring rendering.
 * SW is the sole accumulator (`totalInputTokens`/`totalOutputTokens` are
 * pre-summed); panel replaces slot value, never `+=`, to avoid double-counting.
 *
 * Not emitted when:
 *   - provider doesn't surface `done.usage` (no fallback estimate)
 *   - `done.usage.inputTokens <= 0`
 *   - stream aborted before `done`
 */
export interface AgentUsageMessage {
  type: "agent-usage";
  /** M2-U2 — session routing. See ChatChunkMessage.sessionId. */
  sessionId: string;
  /** Most recent step's real input usage (provider `done.usage.inputTokens`). */
  lastInputTokens: number;
  /** Most recent step's real output usage. */
  lastOutputTokens: number;
  /** SW-cumulative running total of input tokens for this session. */
  totalInputTokens: number;
  /** SW-cumulative running total of output tokens for this session. */
  totalOutputTokens: number;
  /** Most recent step's cached prompt tokens (provider prompt/KV cache read).
   *  Absent when the provider reports no cache info — panel hides cache UI. */
  lastCachedTokens?: number;
  /** Most recent step's total prompt tokens — cache-hit ratio denominator.
   *  Present iff lastCachedTokens is. */
  lastPromptTotalTokens?: number;
  /** Session-cumulative cached / total prompt tokens — the panel's hit ratio is
   *  session-wide, not per-step. Present together or not at all. */
  totalCachedTokens?: number;
  totalPromptTokens?: number;
}

// --- Side Panel → Service Worker (via sendMessage) ---

export interface ExtractPageMessage {
  type: "extract-page";
}

export interface ExtractPageResponse {
  type: "page-content";
  data: PageContent | null;
  error?: string;
}

// --- Panel-rendered chat history ---

/**
 * DisplayMessage — the panel-rendered chat history item type. Lives in
 * `src/types/messages.ts` so SessionMeta (`src/lib/sessions/types.ts`) and
 * the Chat view can share a single source of truth.
 *
 * This is a *display* type — it is what the user sees, not what the LLM
 * sees. The LLM-facing IR is `AgentMessage` from `@/lib/model-router`,
 * carried separately on `SessionAgentState.agentMessages`. The split keeps
 * agent IR (with raw tool args, redactable for panel display) out of the
 * panel-message store while still letting the panel render the agent's
 * step-by-step trace via the `agent-step` / `agent-confirm` / `agent-summary`
 * variants below.
 */
export type DisplayMessage =
  | {
      role: "user";
      content: string;
      expandedForLLM?: string;
      /** Phase 5 — image attachments for display. `image` kind renders a
       *  thumbnail; `image_placeholder` kind renders a '[图已释放]' badge
       *  (bytes stripped by R10 scrub at storage boundary). */
      attachments?: Attachment[];
      /** Issue #38 — quote chips that were staged at send time. content already
       *  has the wire-shape `<untrusted_page_*>` wrappers for LLM consumption;
       *  this field is the structured copy so the panel can render the bubble's
       *  quote block without re-parsing XML. Bytes-bearing (element imageDataUrl)
       *  follow the same R10 scrub rules as attachments at storage boundary. */
      quotes?: Quote[];
      /** FIX-B — file attachments staged at send time. Carried on the display
       *  message so MessageBubble can echo the filename(s) in the chat bubble.
       *  The actual text content lives in expandedForLLM; this is display-only. */
      fileAttachments?: FileAttachment[];
      /** Issue #34 — ulid set by panel when added via addPendingInstruction
       *  during streaming. Cross-references SW pendingInstructions[]. Absent
       *  on normal sendMessage user messages. */
      id?: string;
    }
  | { role: "assistant"; content: string; thinking?: string }
  | {
      role: "agent-step";
      stepIndex: number;
      tool: string;
      args: unknown;
      resolvedElement?: ResolvedElement;
      status: "pending" | "ok" | "error";
      observation?: string;
      /** Peer-executed (router/gateway) step; render as a read-only remote row. */
      remote?: true;
      /** Phase 5 follow-up — for screenshot tool steps (capture_visible_tab /
       *  capture_fullpage_tab). Carries the post-resize JPEG bytes that were
       *  fed to the LLM so the panel can render the same image alongside the
       *  text observation in the details block. #438 — `data` is stripped at
       *  the storage boundary (scrubMessageBytes), so a message read back from
       *  IDB keeps only the dimensions and renders a "released" badge. */
      image?: AgentStepImageExtras;
      /** Long-running skill script: live poll snapshot (queued/running + stdout tail). */
      progress?: AgentStepProgress;
    }
  | {
      role: "agent-summary";
      success: boolean;
      summary: string;
      /** #354 — optional i18n dict key for system-generated abort summaries.
       *  When set, the panel renders `t(summaryKey)` (language-follows) instead
       *  of the raw `summary`; absent for LLM-produced completion summaries and
       *  for pre-#354 persisted rows (which fall back to `summary`). */
      summaryKey?: string;
      stepCount: number;
    }
  | {
      /** M1-U5 — session-level confirm card (R11 drift, future paused-resume).
       *  Driven by `SessionConfirmRequestMessage`. */
      role: "session-confirm";
      confirmationId: string;
      kind: "pinned-tab-drift" | "paused-resume";
      payload: unknown;
      /** Set after the user clicks Discard — UI uses this to disable
       *  the button and dim the card so a duplicate click doesn't
       *  send another discard message. */
      resolved?: "discarded";
    }
  | {
      /** output_file — download card. Full content lives in the persistent
       *  output-store; this carries only display fields + the artifactId the
       *  panel sends back via download-output. */
      role: "file-output";
      artifactId: string;
      filename: string;
      mime: string;
      size: number;
      /** 头部内容预览（前几行，已截断） */
      preview?: string;
      totalLines?: number;
    }
  | {
      /** Pie 2.0 — inline undo row for an applied bookmark change (F7). The
       *  record itself lives in IDB (`bookmark_snapshots`); the panel re-reads
       *  it so restore state survives reloads. */
      role: "browser-change";
      recordId: string;
    }
  | {
      /** Pie 2.0 记忆层 — 「用到 N 条记忆」chip（F4 / F13）。回答下方一行小字，
       *  默认折叠；点开显示标题列表。`items` 是持久化快照（加密条目标题在
       *  SW 侧已替换成占位文案）。 */
      role: "memory-used";
      items: Array<{ id: string; title: string; encrypted?: boolean }>;
    }
  | {
      /** Pie 2.0 记忆层 — remember / forget 的事件行（F13）。用户点「撤销」
       *  清掉记忆库里那一次写入；`undone` 只在当前面板会话内标记。 */
      role: "memory-event";
      eventId: string;
      kind: "updated" | "deleted";
      /** 条目标题；加密条目为空串（面板按语言渲染占位文案）。 */
      label: string;
      /** 事件涉及「地址与联系方式」类加密条目。 */
      encrypted?: boolean;
      count: number;
      undone?: boolean;
    };

// --- Agent: resolved element info (from snapshot, not LLM) ---

export interface ResolvedElement {
  text: string;
  ariaLabel?: string;
  tag: string;
  type?: string;
  href?: string;
}

// --- Agent: Service Worker → Side Panel ---

/**
 * Phase 5 follow-up — bytes that travel with the agent-step for screenshot
 * tools. Same shape as the post-resize image fed to the LLM, minus the
 * confirm-card-only `capturedAt` (no stale-window semantics here — by the
 * time the agent-step lands, the capture is already history).
 */
export interface AgentStepProgress {
  state: "queued" | "running" | "done";
  elapsedMs: number;
  stdoutTail?: string;
}

export interface AgentStepImageExtras {
  /** Post-resize MIME, currently always image/jpeg. */
  mediaType: string;
  /** base64-encoded post-resize JPEG bytes. Same bytes that went to the LLM.
   *  #438 — absent on a row read back from storage: the persist boundary
   *  (scrubMessageBytes) drops it so screenshots don't pile up in IDB and in
   *  the panel's per-session slots. Only `mediaType`/`width`/`height` survive. */
  data?: string;
  width: number;
  height: number;
}

export interface AgentStepMessage {
  type: "agent-step";
  stepIndex: number;
  tool: string;
  args: unknown;
  resolvedElement?: ResolvedElement;
  status: "pending" | "ok" | "error";
  observation?: string;
  /** Peer (router/gateway) already executed this step; not a local tool. */
  remote?: true;
  /** Set when `tool` resolves to a skill (built-in or user-stored). Allows
   *  Chat UI to badge agent-authored skill calls and audit logs to filter
   *  by origin. Absent for non-skill tools (built-in BUILT_IN_TOOLS, keyboard,
   *  meta tools). Phase 2.6 — see plan R17. */
  skillAuthor?: "user" | "agent" | "builtIn";
  /**
   * Phase 5 follow-up — screenshot tools attach the captured image bytes
   *  here so the panel can render the same image in the step's details
   *  block (alongside the text observation). Absent for non-screenshot
   *  tools and for screenshot steps that ended in error. #438 — the persist
   *  boundary strips `image.data` (see AgentStepImageExtras); in-panel slots
   *  drop it too once the session is switched away from. */
  image?: AgentStepImageExtras;
  /** Long-running skill script poll snapshot. Wire-only; same as DisplayMessage.progress. */
  progress?: AgentStepProgress;
  /** 2.0 overlay — the tab the loop is currently focused on (pinnedTabId at
   *  emit time). The in-page capsule follows it across tab switches. */
  focusTabId?: number;
  /** M2-U2 — session routing. See ChatChunkMessage.sessionId. */
  sessionId: string;
}

export interface AgentDoneTaskMessage {
  type: "agent-done-task";
  success: boolean;
  summary: string;
  /** #354 — optional i18n dict key (`agentSummary.abort.*`) set only on
   *  system-generated abort summaries. When present the panel renders it via
   *  `t()` at display time so the text follows later UI-language switches;
   *  `summary` stays as an English fallback. LLM-produced completion summaries
   *  omit it (they are already in the user's language). */
  summaryKey?: string;
  stepCount: number;
  /** M2-U2 — session routing. See ChatChunkMessage.sessionId. */
  sessionId: string;
}

// --- Agent: Side Panel → Service Worker ---

/**
 * M1-U5 — panel → SW: user clicked the "Resume task" button on a
 * paused session. SW checks pinned-tab drift; if OK, restarts the
 * agent loop with the persisted history; if drifted, sends back a
 * `session-confirm-request` (kind='pinned-tab-drift').
 */
export interface ResumeTaskMessage {
  type: "resume-task";
  sessionId: string;
}

/**
 * M1-U5 — panel → SW: user clicked "Discard task" on the R11 drift
 * card. SW marks the session as `failed`, scrubs any leftover
 * pendingConfirm, and prepends a system message recap so the user
 * has context when they type a new prompt.
 */
export interface DiscardTaskMessage {
  type: "discard-task";
  sessionId: string;
  /** confirmationId from the SessionConfirmRequestMessage that
   *  surfaced this drift card. SW uses it to clear the matching
   *  resolver in `pendingConfirmations`. */
  confirmationId: string;
}

/**
 * M1-U4 — fired by the panel right after `chrome.runtime.connect` so
 * the SW knows which session this new port belongs to AND whether
 * there's any state to recover (e.g. a pending agent-confirm card the
 * user hasn't responded to yet).
 *
 * Two roles:
 *   1. Identity: tells the SW the sessionId for this port (M3-U1 will
 *      replace this by encoding sessionId into port.name; until then
 *      this message is the wire-level identity carrier).
 *   2. R4 trigger: signals "panel re-mounted, please re-emit any
 *      live confirm-request for this session". The SW checks
 *      `pendingConfirmations.has(confirmationId)` against the
 *      `SessionAgentState.pendingConfirm` record in storage; if both
 *      sides agree the confirm is still live, the SW re-pushes the
 *      `agent-confirm-request` (or `session-confirm-request`) to the
 *      newly-mounted panel.
 */
export interface PanelMountedMessage {
  type: "panel-mounted";
  sessionId: string;
}

/**
 * M1-U5 — concrete payload for `kind='pinned-tab-drift'`. The drift
 * card needs to render the original task summary, the last step
 * the agent reached, and which kind of drift triggered the gate
 * (so the user can act with full context: did the tab close, or
 * just navigate to a different origin?).
 *
 * `originalTask` and `lastPinnedTabTitle` are user-controlled /
 * page-controlled strings; the SW must run them through
 * `escapeUntrustedWrappers` before persisting + sending so panel
 * rendering can't be hijacked (P3-G / R29 family).
 */
export interface PinnedTabDriftPayload {
  reason: "tab-closed" | "origin-changed";
  /** First user message of the task — what the user originally
   *  asked the agent to do. Sanitized. */
  originalTask: string;
  /** Title of the pinned tab at task start. May be empty if the
   *  agent never observed a title. Sanitized. */
  lastPinnedTabTitle: string;
  /** Origin captured at task start (e.g. "https://docs.google.com").
   *  For 'origin-changed', also the current origin. */
  pinnedOrigin: string;
  currentOrigin?: string;
  /** stepIndex reached before SW death. For UI context only. */
  lastStepIndex: number;
}

/**
 * M1-U4 — non-tool session confirm request. `kind` discriminates between
 * scenarios:
 *
 *   - `"pinned-tab-drift"` — fired by M1-U5's resume flow when the
 *      user clicks 'Resume task' but the pinned tab is gone or the
 *      origin has changed. Single 'Discard task' button (R11).
 *   - `"paused-resume"` — currently unused; reserved for the case
 *      where M1-U5 wants to surface a paused task with a non-trivial
 *      drift summary. Default-deferred for now.
 *
 * `payload` is intentionally `unknown` here — each kind defines its
 * own concrete shape, validated at the consumer (SessionConfirmCard).
 * Keeping the wire type discriminated rather than typed-by-kind lets
 * future kinds land without re-shaping every consumer.
 *
 * NOTE: M1-U4 ships the protocol slot ONLY — no SW emitter writes
 * this message yet. M1-U5 introduces the `pinned-tab-drift` emitter.
 * See plan D5.
 */
export interface SessionConfirmRequestMessage {
  type: "session-confirm-request";
  confirmationId: string;
  kind: "pinned-tab-drift" | "paused-resume";
  payload: unknown;
  /** M2-U2 — session routing. See ChatChunkMessage.sessionId. */
  sessionId: string;
}

/**
 * SEC-PLAN-009 — emitted by the SW when a new confirm request is rejected
 * because the pending-confirm flood limit (>5 concurrent) is exceeded. The
 * panel renders this as a transient warning banner. Unlike `chat-error`, this
 * does NOT terminate the stream — it is advisory only.
 */
export interface SessionToastMessage {
  type: "session-toast";
  level: "warn" | "error" | "info";
  text: string;
  /** M2-U2 — session routing. See ChatChunkMessage.sessionId. */
  sessionId: string;
}

// --- Recording v1 — Side Panel → Service Worker ---

/** 用户点 Start recording。SW 创建 RecordingSession，注入 capture listener。 */
export interface RecordingStartMessage {
  type: "recording-start";
  sessionId: string;
}

/** capture inject 函数 → SW（**通过 sendMessage**，不走 port）。 */
export interface RecordingActionMessage {
  type: "recording-action";
  payload: CapturedActionPayload;
}

/** 用户点 Finish。SW 序列化 trace 后通过 RecordingFinishedBroadcast 推回 panel；
 *  panel 在 chat 输入框显示 chip + Send 时 prefix /create_skill_from_recording。
 *
 *  Reframe (2026-05-05)：SW 不再直接 saveSkill。改由 LLM 看到 trace 后调用
 *  built-in skill `create_skill_from_recording` → 该 skill 调 create_skill
 *  meta tool → 走 R10 first-run confirm 卡片作为 capability review surface
 *  （替代原 SaveSkillDialog 心智）。 */
export interface RecordingFinishMessage {
  type: "recording-finish";
  sessionId: string;
}

/** 用户在 chat 输入框 chip × 掉，或 RecordingMode discard。 */
export interface RecordingDiscardMessage {
  type: "recording-discard";
  sessionId: string;
}

// --- Recording v1 — Service Worker → Side Panel ---

export interface RecordingStartedBroadcast {
  type: "recording-started";
  sessionId: string;
  tabId: number;
  origin: string;
  startedAt: number;
}

export interface RecordingActionBroadcast {
  type: "recording-action-broadcast";
  sessionId: string;
  action: RecordedAction;
}

/** SW → panel：录制结束。serializedTrace 是中文步骤序列（已经过 serialize.ts 处理，
 *  含 wrapper-escape + 8KB 上限校验）；stepCount 给 chip 文案用。
 *
 *  Reframe (2026-05-05)：废弃 skillId 字段。新流程下 skill 由 LLM 在 chat 收到
 *  trace + user prompt 后调 create_skill 创建（走 R10 confirm 卡片）。 */
export interface RecordingFinishedBroadcast {
  type: "recording-finished";
  sessionId: string;
  serializedTrace: string;
  stepCount: number;
}

export interface RecordingAbortedBroadcast {
  type: "recording-aborted";
  sessionId: string;
  reason: "sw-restart" | "session-switched" | "panel-disconnect" | "tab-closed" | "csp-blocked" | "user-discard";
}

// --- PDF permission ---

export interface NeedsFileAccessMessage {
  type: "needs-file-access";
  tabId?: number;
}

/** output_file — SW tells the panel to render a download card. */
export interface FileOutputMessage {
  type: "file-output";
  artifactId: string;
  filename: string;
  mime: string;
  size: number;
  /** 卡片头部内容预览（前几行，已截断）+ 总行数，用于「⋯ 共 N 行」 */
  preview?: string;
  totalLines?: number;
  /** M2-U2 — session routing. */
  sessionId: string;
}

/** Pie 2.0 — SW tells the panel an applied bookmark change is undoable (F7).
 *  Only the record id travels; the panel reads the row from IDB. */
export interface BrowserChangeMessage {
  type: "browser-change";
  recordId: string;
  sessionId: string;
}

/** output_file — SW replies to a panel download-output request so the panel
 *  can resolve its pending promise (ok = chrome.downloads started; expired =
 *  artifact evicted from cache; error = chrome.downloads threw). */
export interface FileOutputResultMessage {
  type: "file-output-result";
  artifactId: string;
  status: "ok" | "expired" | "error";
  sessionId: string;
}

/**
 * Pie 2.0 记忆层 — 挑选层在 step 2 之前注入了一次记忆（>F4/F13 的
 * 「用到 N 条记忆」chip）。`items` 只带标题（加密条目已被 SW 侧替换成
 * 占位文案），点开 chip 就能看到用了哪几条。
 */
export interface MemoryUsedMessage {
  type: "memory-used";
  items: Array<{ id: string; title: string; encrypted?: boolean }>;
  sessionId: string;
}

/** 记忆层 — remember / forget 的立即生效事件行（F13「已更新 / 已删除 · 撤销」）。
 *  eventId 指向 memory store 里的一条 undo 记录；面板点「撤销」直接回调。
 *  label 为空串表示条目标题不可外露（加密条目 / 批量删除），面板按字典渲染。 */
export interface MemoryEventMessage {
  type: "memory-event";
  eventId: string;
  kind: "updated" | "deleted";
  label: string;
  encrypted?: boolean;
  count: number;
  sessionId: string;
}

// --- Discriminated Unions ---

export type PortMessageToWorker =
  | ChatStartMessage
  | ChatAbortMessage
  | PanelMountedMessage
  | ResumeTaskMessage
  | DiscardTaskMessage
  | RecordingStartMessage          // NEW
  | RecordingFinishMessage         // NEW
  | RecordingDiscardMessage        // NEW
  | ChatInstructionAddMessage      // Issue #34
  | ChatInstructionCancelMessage   // Issue #34
  | DownloadOutputMessage          // output_file
  | PanelResponseMessage           // HITL panel-request
  | PanelRequestSyncMessage        // HITL panel-request re-delivery
  | PickerStartMessage             // issue #38 element picker
  | PickerStopMessage;             // issue #38 element picker

export type PortMessageToPanel =
  | ChatChunkMessage
  | ThinkingChunkMessage
  | ChatDoneMessage
  | ChatErrorMessage
  | AgentUsageMessage
  | AgentStepMessage
  | AgentDoneTaskMessage
  | SessionConfirmRequestMessage
  | SessionToastMessage
  | RecordingStartedBroadcast          // NEW
  | RecordingActionBroadcast           // NEW
  | RecordingFinishedBroadcast         // NEW
  | RecordingAbortedBroadcast          // NEW
  | QuoteAddedMessage                  // issue #38
  | ChatInstructionStateMessage        // Issue #34
  | ChatInstructionsConsumedMessage    // Issue #470
  | ChatInstructionRejectedMessage    // Issue #34
  | NeedsFileAccessMessage            // local file access card
  | FileOutputMessage                 // output_file download card
  | BrowserChangeMessage              // Pie 2.0 inline undo row (F7)
  | FileOutputResultMessage           // output_file download result
  | MemoryUsedMessage                 // Pie 2.0 — 用到 N 条记忆 chip
  | MemoryEventMessage                // Pie 2.0 — 记忆事件行（可撤销）
  | ChatRatelimitWaitMessage         // Provider RPM 限流排队等待
  | ChatAttachMessage                // 2.0 overlay — live-run handoff attach
  | OverlayNoticeMessage;            // 2.0 overlay — overlay document only
