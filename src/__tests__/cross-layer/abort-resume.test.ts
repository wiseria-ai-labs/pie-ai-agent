import { describe, it, expect } from "vitest";
import "@/test/setup";
import { chromeMock } from "@/test/setup";
import {
  injectLastTaskSynth,
  planAbortResumeSeed,
  planRetryResumeSeed,
} from "@/lib/agent/abort-resume";
import {
  buildAbortTaskActiveClear,
  buildDoneSnapshot,
  mergeSessionAgentSnapshot,
} from "@/lib/agent/loop";
import type { SessionAgentState } from "@/lib/sessions/types";

const SID = "abort-resume-xlayer";

describe("abort-resume cross-layer", () => {
  it("abort (non-image) → buildDoneSnapshot null → stored history survives → planAbortResumeSeed resumes", () => {
    const history = [
      { role: "system", content: "s" },
      { role: "user", content: "<untrusted_user_message>X</untrusted_user_message>" },
      { role: "assistant", content: [{ type: "tool_use", id: "t1", name: "click", input: {} }] },
      { role: "user", content: [{ type: "tool_result", tool_use_id: "t1", content: "ok" }] },
    ];
    // simulate the last per-step snapshot already persisted to storage
    chromeMock.storage.local.__store[`session_${SID}_agent`] = {
      agentMessages: history,
      pendingInstructions: [],
      stepIndex: 2,
      hasImageContent: false,
    } as SessionAgentState;

    // emitDone(abort, non-image) would compute this and SKIP the write:
    expect(buildDoneSnapshot("abort", false, null, undefined)).toBeNull();

    // storage therefore still holds the history
    const saved = chromeMock.storage.local.__store[`session_${SID}_agent`] as SessionAgentState;
    expect(saved.agentMessages.length).toBe(4);
    expect(saved.stepIndex).toBe(2);

    // next chat-start resumes it
    const resume = planAbortResumeSeed(saved, [{ role: "user", content: "continue please" }]);
    expect(resume).not.toBeNull();
    expect(resume!.resumedFromStep).toBe(2);
    expect(resume!.resumedAgentMessages.length).toBe(5);
  });

  it("llm-error (non-image) → preserves snapshot + clears taskActive → retry resumes verbatim OR new message appends (#500)", () => {
    const history = [
      { role: "system", content: "s" },
      { role: "user", content: "<untrusted_user_message>X</untrusted_user_message>" },
      { role: "assistant", content: [{ type: "tool_use", id: "t1", name: "click", input: {} }] },
      { role: "user", content: [{ type: "tool_result", toolUseId: "t1", content: "ok" }] },
    ] as SessionAgentState["agentMessages"];

    const existing: SessionAgentState = {
      agentMessages: history,
      pendingInstructions: [],
      stepIndex: 2,
      hasImageContent: false,
      taskActive: true,
      activeToolGroups: ["core", "pdf"],
    };

    // emitDone("llm-error", non-image): skips tombstone and clears taskActive.
    expect(buildDoneSnapshot("llm-error", false, null, undefined)).toBeNull();
    const clear = buildAbortTaskActiveClear(existing)!;
    const saved = mergeSessionAgentSnapshot(existing, clear);
    expect(saved.taskActive).toBe(false);
    expect(saved.stepIndex).toBe(2);
    expect(saved.agentMessages).toEqual(history);

    // Path A: user clicks Retry → exact raw history without appending a new user bubble.
    const retrySeed = planRetryResumeSeed(saved);
    expect(retrySeed).not.toBeNull();
    expect(retrySeed!.resumedFromStep).toBe(2);
    expect(retrySeed!.resumedAgentMessages).toEqual(history);
    expect(retrySeed!.resumedActiveToolGroups).toEqual(["core", "pdf"]);

    // Path B: user sends a new message instead → existing abort-resume appends it.
    const followUpSeed = planAbortResumeSeed(saved, [{ role: "user", content: "try another site" }]);
    expect(followUpSeed).not.toBeNull();
    expect(followUpSeed!.resumedFromStep).toBe(2);
    expect(followUpSeed!.resumedAgentMessages.length).toBe(5);
  });

  it("llm-error (image) → R14 tombstone with lastTaskSynth → retry falls back cleanly (#500)", () => {
    const synth = "<untrusted_prior_task_summary>[任务失败] 503</untrusted_prior_task_summary>";
    const tombstone = buildDoneSnapshot("llm-error", true, synth, undefined);
    expect(tombstone).not.toBeNull();
    expect(planRetryResumeSeed(tombstone)).toBeNull();

    const replayed = injectLastTaskSynth([{ role: "user", content: "describe image" }], tombstone!.lastTaskSynth!);
    expect(replayed.map((m) => m.role)).toEqual(["user", "assistant", "user"]);
  });
});
