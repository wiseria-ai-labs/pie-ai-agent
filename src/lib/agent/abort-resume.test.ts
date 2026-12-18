import { describe, it, expect } from "vitest";
import {
  injectLastTaskSynth,
  planAbortResumeSeed,
  planRetryResumeSeed,
} from "./abort-resume";
import type { SessionAgentState } from "@/lib/sessions/types";
import type { ChatMessage } from "@/lib/model-router";

function agent(overrides: Partial<SessionAgentState> = {}): SessionAgentState {
  return {
    agentMessages: [
      { role: "system", content: "sys" },
      { role: "user", content: "<untrusted_user_message>do X</untrusted_user_message>" },
      { role: "assistant", content: [{ type: "tool_use", id: "t1", name: "click", input: {} }] },
      { role: "user", content: [{ type: "tool_result", tool_use_id: "t1", content: "ok" }] },
    ],
    pendingInstructions: [],
    stepIndex: 2,
    hasImageContent: false,
    ...overrides,
  } as SessionAgentState;
}

const newMsg: ChatMessage[] = [
  { role: "user", content: "actually, also do Y" },
];

describe("planAbortResumeSeed", () => {
  it("returns resume seed when agent has in-flight history (stepIndex>0, non-empty)", () => {
    const seed = planAbortResumeSeed(agent(), newMsg);
    expect(seed).not.toBeNull();
    expect(seed!.resumedFromStep).toBe(2);
    expect(seed!.resumedHasImageContent).toBe(false);
    const last = seed!.resumedAgentMessages.at(-1)!;
    expect(last.role).toBe("user");
    expect(typeof last.content === "string" && last.content).toContain("also do Y");
    expect(seed!.resumedAgentMessages.length).toBe(agent().agentMessages.length + 1);
  });

  it("returns null when agentMessages is empty (no in-flight history)", () => {
    expect(planAbortResumeSeed(agent({ agentMessages: [] }), newMsg)).toBeNull();
  });

  it("returns null when stepIndex is 0 (tombstone / fresh)", () => {
    expect(planAbortResumeSeed(agent({ stepIndex: 0 }), newMsg)).toBeNull();
  });

  it("returns null when savedAgent is null", () => {
    expect(planAbortResumeSeed(null, newMsg)).toBeNull();
  });

  it("returns null when hasImageContent (image not resumable — R14)", () => {
    expect(planAbortResumeSeed(agent({ hasImageContent: true }), newMsg)).toBeNull();
  });

  it("returns null when last message is not a user string", () => {
    expect(planAbortResumeSeed(agent(), [{ role: "assistant", content: "x" }])).toBeNull();
  });

  it("returns null when savedAgent still carries lastTaskSynth (compress-on-done path)", () => {
    expect(planAbortResumeSeed(agent({ lastTaskSynth: "<untrusted_prior_task_summary>x</untrusted_prior_task_summary>" }), newMsg)).toBeNull();
  });
});

describe("planRetryResumeSeed (#500)", () => {
  it("resumes raw agentMessages verbatim without appending any new user turn", () => {
    const saved = agent({ activeToolGroups: ["core", "pdf"], currentFocusTabId: 42 });
    const seed = planRetryResumeSeed(saved);
    expect(seed).not.toBeNull();
    expect(seed!.resumedAgentMessages).toEqual(saved.agentMessages);
    expect(seed!.resumedAgentMessages.length).toBe(saved.agentMessages.length);
    expect(seed!.resumedFromStep).toBe(2);
    expect(seed!.resumedHasImageContent).toBe(false);
    expect(seed!.resumedActiveToolGroups).toEqual(["core", "pdf"]);
    expect(seed!.initialFocusTabId).toBe(42);
  });

  it("returns null when checkpoint is absent, empty, step 0, image-bearing, or has lastTaskSynth", () => {
    expect(planRetryResumeSeed(null)).toBeNull();
    expect(planRetryResumeSeed(agent({ agentMessages: [] }))).toBeNull();
    expect(planRetryResumeSeed(agent({ stepIndex: 0 }))).toBeNull();
    expect(planRetryResumeSeed(agent({ hasImageContent: true }))).toBeNull();
    expect(
      planRetryResumeSeed(agent({ lastTaskSynth: "<untrusted_prior_task_summary>x</untrusted_prior_task_summary>" })),
    ).toBeNull();
  });
});

describe("injectLastTaskSynth (#500)", () => {
  const synth = "<untrusted_prior_task_summary>[任务失败] 503</untrusted_prior_task_summary>";

  it("multi-turn messages: inserts assistant synth before the last user turn", () => {
    const msgs: ChatMessage[] = [
      { role: "user", content: "first" },
      { role: "user", content: "second" },
    ];
    expect(injectLastTaskSynth(msgs, synth)).toEqual([
      { role: "user", content: "first" },
      { role: "assistant", content: synth },
      { role: "user", content: "second" },
    ]);
  });

  it("single Turn-1 message (image retry): starts with user role and preserves attachments on final turn", () => {
    const att = {
      kind: "image" as const,
      id: "i1",
      mediaType: "image/jpeg" as const,
      data: "AAAA",
      width: 10,
      height: 10,
      byteLength: 3,
    };
    const msgs: ChatMessage[] = [{ role: "user", content: "what is this?", attachments: [att] }];
    const out = injectLastTaskSynth(msgs, synth);
    expect(out).toEqual([
      { role: "user", content: "what is this?" },
      { role: "assistant", content: synth },
      { role: "user", content: "what is this?", attachments: [att] },
    ]);
    expect(out[0]!.role).toBe("user");
  });

  it("single image-only Turn-1 message (empty text): uses non-empty anchor so dropEmptyMessages keeps it", () => {
    const msgs: ChatMessage[] = [{ role: "user", content: "" }];
    const out = injectLastTaskSynth(msgs, synth);
    expect(out[0]).toEqual({ role: "user", content: "(image)" });
    expect(out[1]).toEqual({ role: "assistant", content: synth });
    expect(out[2]).toEqual({ role: "user", content: "" });
  });
});
