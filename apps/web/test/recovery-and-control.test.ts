import { beforeEach, describe, expect, it, vi } from "vitest";
import {
  createAsyncSingleFlightGuard,
  createCoalescedReconciler,
  evaluatePendingChatHydration,
  inspectTargetedTurnStatus,
  resolveRetryClientRequestId,
} from "../src/lib/chat-recovery.ts";
import { finishActiveTurn, startActiveTurn } from "../src/lib/turn-store.ts";

// Mock session-service and prisma so we can exercise GET /api/candidate/chat?replay=1
// directly against controlled DB states without touching the local SQLite database.
type MockMsgRow = {
  id: string;
  sessionId: string;
  seq: number;
  role: "USER" | "ASSISTANT";
  clientRequestId: string | null;
  content: string;
  planMode: boolean;
  contextMetaJson: string | null;
  appliedCount: number;
  hunksKept: number;
  hunksUndone: number;
  createdAt: Date;
};

type MockSessionRow = {
  id: string;
  activeChatTurnToken: string | null;
  activeChatTurnExpiresAt: Date | null;
  aiPolicySnapshotJson: string;
  aiTurnsUsed: number;
  aiTokensUsed: number;
};

const { mockState, mockTx, claimChatTurnLeaseMock } = vi.hoisted(() => {
  const state = {
    sessionId: "sess-replay-test",
    session: null as MockSessionRow | null,
    messages: [] as MockMsgRow[],
    onSnapshotTick: null as (() => void) | null,
  };

  const tx = {
    interviewSession: {
      findUnique: vi.fn(async () => state.session),
    },
    aiMessage: {
      findFirst: vi.fn(async (args?: {
        where?: {
          sessionId?: string;
          role?: string;
          clientRequestId?: string | null;
          seq?: { gt?: number; lt?: number };
        };
        orderBy?: { seq?: "asc" | "desc" };
      }) => {
        let rows = [...state.messages];
        if (args?.where?.sessionId) {
          rows = rows.filter((r) => r.sessionId === args.where!.sessionId);
        }
        if (args?.where?.role) {
          rows = rows.filter((r) => r.role === args.where!.role);
        }
        if (args?.where && "clientRequestId" in args.where) {
          rows = rows.filter((r) => r.clientRequestId === args.where!.clientRequestId);
        }
        if (typeof args?.where?.seq?.gt === "number") {
          rows = rows.filter((r) => r.seq > args.where!.seq!.gt!);
        }
        if (typeof args?.where?.seq?.lt === "number") {
          rows = rows.filter((r) => r.seq < args.where!.seq!.lt!);
        }
        rows.sort((a, b) =>
          args?.orderBy?.seq === "asc" ? a.seq - b.seq : b.seq - a.seq
        );
        return rows[0] ?? null;
      }),
      findMany: vi.fn(async (args?: {
        where?: { sessionId?: string; role?: string; clientRequestId?: string | null };
        orderBy?: { seq?: "asc" | "desc" };
        take?: number;
      }) => {
        let rows = [...state.messages];
        if (args?.where?.sessionId) {
          rows = rows.filter((r) => r.sessionId === args.where!.sessionId);
        }
        if (args?.where?.role) {
          rows = rows.filter((r) => r.role === args.where!.role);
        }
        if (args?.where && "clientRequestId" in args.where) {
          rows = rows.filter((r) => r.clientRequestId === args.where!.clientRequestId);
        }
        rows.sort((a, b) =>
          args?.orderBy?.seq === "asc" ? a.seq - b.seq : b.seq - a.seq
        );
        return typeof args?.take === "number" ? rows.slice(0, args.take) : rows;
      }),
    },
  };

  const claimChatTurnLeaseMock = vi.fn(async () => true);
  return { mockState: state, mockTx: tx, claimChatTurnLeaseMock };
});

vi.mock("@/lib/prisma", () => ({
  ensureDbReady: vi.fn(async () => undefined),
  prisma: {
    $transaction: vi.fn(async (fn: (tx: typeof mockTx) => Promise<unknown>) => {
      mockState.onSnapshotTick?.();
      return fn(mockTx);
    }),
    aiMessage: mockTx.aiMessage,
  },
}));

vi.mock("@/lib/session-service", () => ({
  requireCandidateSession: vi.fn(async () => ({
    session: { id: mockState.sessionId },
  })),
  checkAndEnforceTimeout: vi.fn(async () => ({
    ...mockState.session,
    status: "ACTIVE",
    problemSnapshotJson: JSON.stringify({
      title: "Sample",
      slug: "sample",
      descriptionMd: "# Sample Task\nSolve it.",
      language: "python",
      difficulty: "MEDIUM",
      version: 1,
      starterFiles: [{ path: "app.py", content: "pass", readOnly: false }],
      visibleTests: [{ path: "tests/test_vis.py", content: "pass", readOnly: true }],
      hiddenTests: [],
      hiddenPhases: [],
    }),
  })),
  claimChatTurnLease: claimChatTurnLeaseMock,
  releaseChatTurnLease: vi.fn(async () => undefined),
  renewChatTurnLease: vi.fn(async () => undefined),
  toRuntimeModelConfig: vi.fn(),
}));

import { GET as chatReplayGET, POST as chatPOST } from "../src/app/api/candidate/chat/route.ts";

function makeAiPolicyJson() {
  return JSON.stringify({
    systemPrompt: "Help candidate.",
    maxTurns: 10,
    maxTokens: 20_000,
    allowFileContext: true,
  });
}

function makeMsg(
  seq: number,
  role: "USER" | "ASSISTANT",
  content: string,
  clientRequestId?: string
): MockMsgRow {
  return {
    id: `msg-${seq}`,
    sessionId: mockState.sessionId,
    seq,
    role,
    clientRequestId: clientRequestId ?? null,
    content,
    planMode: false,
    contextMetaJson: clientRequestId ? JSON.stringify({ clientRequestId }) : null,
    appliedCount: 0,
    hunksKept: 0,
    hunksUndone: 0,
    createdAt: new Date("2026-01-01T00:00:00Z"),
  };
}

async function readSseEvents(res: Response): Promise<Array<{ event: string; data: Record<string, unknown> }>> {
  const text = await res.text();
  const events: Array<{ event: string; data: Record<string, unknown> }> = [];
  for (const frame of text.split("\n\n")) {
    if (!frame.trim() || frame.trim().startsWith(":")) continue;
    let event = "message";
    let dataStr = "";
    for (const line of frame.split("\n")) {
      if (line.startsWith("event:")) event = line.slice(6).trim();
      else if (line.startsWith("data:")) dataStr += line.slice(5).trim();
    }
    if (dataStr) events.push({ event, data: JSON.parse(dataStr) });
  }
  return events;
}

describe("apps/web — targeted turn pairing and coalesced reconciliation", () => {
  it("never attributes a later turn's ASSISTANT response to an earlier failed USER prompt", () => {
    const msgs = [
      { id: "m10", seq: 10, role: "USER", clientRequestId: "req-A" },
      { id: "m12", seq: 12, role: "USER", clientRequestId: "req-B" },
      { id: "m13", seq: 13, role: "ASSISTANT" },
    ];

    const statusA = inspectTargetedTurnStatus(msgs, "req-A");
    expect(statusA.status).toBe("SUPERSEDED_FAILED");

    const statusB = inspectTargetedTurnStatus(msgs, "req-B");
    expect(statusB.status).toBe("COMPLETED");
    if (statusB.status === "COMPLETED") {
      expect(statusB.assistantMessage.seq).toBe(13);
    }

    expect(inspectTargetedTurnStatus([{ id: "m10", seq: 10, role: "USER", clientRequestId: "req-A" }], "req-A").status).toBe(
      "PENDING"
    );
    expect(inspectTargetedTurnStatus(msgs, "req-missing").status).toBe("NOT_FOUND");
  });

  it("coalesces concurrent reconciliation triggers without invalidating an in-flight slow refresh", async () => {
    let appliedCount = 0;
    const resolvers: Array<() => void> = [];

    const reconciler = createCoalescedReconciler(
      () =>
        new Promise((resolve) => {
          resolvers.push(() => {
            appliedCount += 1;
            resolve("ok");
          });
        }),
      { sleep: async () => undefined }
    );

    // Start slow refresh #1 (simulating 11s latency)
    const p1 = reconciler.trigger();
    expect(reconciler.isRunning()).toBe(true);
    expect(resolvers).toHaveLength(1);

    // Simulate multiple heartbeats / CLOSED reconnects arriving while #1 is still in flight
    const p2 = reconciler.trigger();
    const p3 = reconciler.trigger();
    expect(p2).toBe(p1);
    expect(p3).toBe(p1);
    expect(resolvers).toHaveLength(1);

    // Slow refresh #1 finishes — its result is applied (NOT discarded!)
    resolvers[0]();
    await Promise.resolve();
    await Promise.resolve();
    expect(appliedCount).toBe(1);

    // Exactly ONE coalesced follow-up pass runs because triggers arrived during #1
    expect(resolvers).toHaveLength(2);
    resolvers[1]();
    await p1;
    expect(appliedCount).toBe(2);
    expect(reconciler.hasPending()).toBe(false);
    expect(reconciler.isRunning()).toBe(false);
  });

  it("retains hasPending() after retry burst exhaustion so a later heartbeat recovers", async () => {
    let calls = 0;
    const reconciler = createCoalescedReconciler(
      async () => {
        calls += 1;
        return calls <= 5 ? "retryable_error" : "ok";
      },
      { backoffsMs: [1, 1, 1, 1], sleep: async () => undefined }
    );

    await reconciler.trigger();
    expect(calls).toBe(5);
    expect(reconciler.hasPending()).toBe(true);
    expect(reconciler.isRunning()).toBe(false);

    // Subsequent heartbeat triggers recovery
    await reconciler.trigger();
    expect(calls).toBe(6);
    expect(reconciler.hasPending()).toBe(false);
  });

  it("resolves generic reload hydration against immutable baselineSeq without missing committed replies", () => {
    const pending = {
      baselineSeq: 10,
      cursorSeq: 10,
      userAdmitted: true,
    };
    const msgs = [
      { id: "m10", seq: 10, role: "USER" },
      { id: "m11", seq: 11, role: "ASSISTANT" },
    ];
    // Even as cursorSeq advances to 11, comparing against baselineSeq (10) detects seq 11 reply!
    const decision = evaluatePendingChatHydration(pending, msgs, false, 0);
    expect(decision).toEqual({
      action: "RESOLVED_COMPLETED",
      nextCursorSeq: 11,
      userAdmitted: true,
    });

    // On idle reload (2 consecutive 204s, no newer reply), exits cleanly as RESOLVED_IDLE
    const idleDecision = evaluatePendingChatHydration(
      pending,
      [{ id: "m10", seq: 10, role: "USER" }],
      true,
      2
    );
    expect(idleDecision.action).toBe("RESOLVED_IDLE");
  });

  it("keeps ambiguous outage sends pending until authoritative admission or double-204 non-admission", () => {
    const ambiguous = {
      clientRequestId: "req-outage-1",
      baselineSeq: 5,
      cursorSeq: 5,
      userAdmitted: false,
    };

    // Single 204 without USER row -> still wait (do not prematurely restore draft)
    const afterOne204 = evaluatePendingChatHydration(ambiguous, [], true, 1);
    expect(afterOne204.action).toBe("KEEP_WAITING");

    // Two consecutive 204s without USER row -> definitively NOT_ADMITTED (safe to restore draft)
    const afterTwo204 = evaluatePendingChatHydration(ambiguous, [], true, 2);
    expect(afterTwo204.action).toBe("RESOLVED_NOT_ADMITTED");

    // If the server actually admitted and committed the reply while client was offline -> RESOLVED_COMPLETED
    const committedWhileOffline = evaluatePendingChatHydration(
      ambiguous,
      [
        { id: "m6", seq: 6, role: "USER", clientRequestId: "req-outage-1" },
        { id: "m7", seq: 7, role: "ASSISTANT" },
      ],
      false,
      0
    );
    expect(committedWhileOffline).toEqual({
      action: "RESOLVED_COMPLETED",
      nextCursorSeq: 7,
      userAdmitted: true,
    });

    // Delayed admission arriving AFTER two prior 204s: newly observed PENDING USER must
    // invalidate the stale 204s and KEEP_WAITING — EVEN if independent SSE reconciliation
    // already flipped userAdmitted = true before the recovery loop's hydration ran!
    const delayedAdmissionAfterTwo204s = evaluatePendingChatHydration(
      ambiguous,
      [{ id: "m6", seq: 6, role: "USER", clientRequestId: "req-outage-1" }],
      true,
      2
    );
    expect(delayedAdmissionAfterTwo204s).toEqual({
      action: "KEEP_WAITING",
      nextCursorSeq: 6,
      userAdmitted: true,
      resetConsecutive204: true,
    });

    // Interleaving where independent SSE refresh already set userAdmitted = true while
    // recovery loop still holds two pre-admission 204s: MUST still KEEP_WAITING!
    const sseInterleavedPending = evaluatePendingChatHydration(
      { ...ambiguous, userAdmitted: true },
      [{ id: "m6", seq: 6, role: "USER", clientRequestId: "req-outage-1" }],
      true,
      2
    );
    expect(sseInterleavedPending).toEqual({
      action: "KEEP_WAITING",
      nextCursorSeq: 6,
      userAdmitted: true,
      resetConsecutive204: true,
    });
  });

  it("blocks duplicate chat submissions synchronously while dirty-file flushing is awaiting", async () => {
    const guard = createAsyncSingleFlightGuard();
    let flushResolve!: () => void;
    let postCount = 0;

    const sendAction = () =>
      guard.run(async () => {
        await new Promise<void>((resolve) => {
          flushResolve = resolve;
        });
        postCount += 1;
      });

    // Trigger two rapid submissions before the delayed dirty-file flush finishes
    const first = sendAction();
    expect(guard.isActive()).toBe(true);
    const second = await sendAction();
    expect(second.ran).toBe(false);

    flushResolve();
    const firstRes = await first;
    expect(firstRes.ran).toBe(true);
    expect(postCount).toBe(1);
    expect(guard.isActive()).toBe(false);

    // Guard also releases cleanly if an error is thrown
    await expect(
      guard.run(async () => {
        throw new Error("flush failed");
      })
    ).rejects.toThrow("flush failed");
    expect(guard.isActive()).toBe(false);
  });

  it("reuses the original clientRequestId when retrying an unchanged restored draft after delayed admission", () => {
    const restored = { text: "Explain the deadlock", clientRequestId: "req-orig-42" };
    // Unchanged retry reuses req-orig-42 so delayed pre-lease admission + retry hits server idempotency
    expect(
      resolveRetryClientRequestId(restored, "Explain the deadlock", () => "req-fresh-99")
    ).toBe("req-orig-42");
    // Edited prompt gets a brand new clientRequestId
    expect(
      resolveRetryClientRequestId(restored, "Explain the race condition", () => "req-fresh-99")
    ).toBe("req-fresh-99");
  });
});

describe("apps/web — GET /api/candidate/chat?replay=1 route behavior", () => {
  beforeEach(() => {
    mockState.sessionId = `sess-${Math.random().toString(36).slice(2, 10)}`;
    mockState.onSnapshotTick = null;
    mockState.messages = [];
    mockState.session = {
      id: mockState.sessionId,
      activeChatTurnToken: null,
      activeChatTurnExpiresAt: null,
      aiPolicySnapshotJson: makeAiPolicyJson(),
      aiTurnsUsed: 1,
      aiTokensUsed: 250,
    };
  });

  it("rejects cross-turn attribution when targeted USER A failed before USER B + ASSISTANT B", async () => {
    mockState.messages = [
      makeMsg(10, "USER", "Prompt A", "req-A"),
      makeMsg(12, "USER", "Prompt B", "req-B"),
      makeMsg(13, "ASSISTANT", "Reply to B"),
    ];

    const res = await chatReplayGET(
      new Request("http://localhost/api/candidate/chat?replay=1&afterSeq=9&clientRequestId=req-A")
    );
    expect(res.status).toBe(200);
    const events = await readSseEvents(res);
    expect(events).toHaveLength(1);
    expect(events[0].event).toBe("error");
    expect(events[0].data.clientRequestId).toBe("req-A");
    expect(JSON.stringify(events)).not.toContain("Reply to B");
  });

  it("waits on an active pre-admission lease instead of prematurely returning 204", async () => {
    mockState.session = {
      id: mockState.sessionId,
      activeChatTurnToken: "lease-token-1",
      activeChatTurnExpiresAt: new Date(Date.now() + 60_000),
      aiPolicySnapshotJson: makeAiPolicyJson(),
      aiTurnsUsed: 0,
      aiTokensUsed: 0,
    };
    let tick = 0;
    mockState.onSnapshotTick = () => {
      tick += 1;
      if (tick === 2) {
        // POST commits USER A while replay is waiting on the active lease
        mockState.messages.push(makeMsg(10, "USER", "Prompt A", "req-A"));
      } else if (tick === 3) {
        // POST commits ASSISTANT A and clears lease
        mockState.messages.push(makeMsg(11, "ASSISTANT", "Reply A"));
        mockState.session!.activeChatTurnToken = null;
        mockState.session!.activeChatTurnExpiresAt = null;
        mockState.session!.aiTurnsUsed = 1;
      }
    };

    const res = await chatReplayGET(
      new Request("http://localhost/api/candidate/chat?replay=1&afterSeq=0&clientRequestId=req-A")
    );
    expect(res.status).toBe(200);
    const events = await readSseEvents(res);
    expect(events.some((e) => e.event === "user" && (e.data.userMessage as { clientRequestId?: string }).clientRequestId === "req-A")).toBe(true);
    const done = events.find((e) => e.event === "done");
    expect(done).toBeTruthy();
    expect((done!.data.assistantMessage as { content: string }).content).toBe("Reply A");
    expect((done!.data.userMessage as { clientRequestId?: string }).clientRequestId).toBe("req-A");
  });

  it("emits definitive not_found when an active pre-admission lease ends without admitting the targeted request", async () => {
    mockState.session = {
      id: mockState.sessionId,
      activeChatTurnToken: "lease-token-other",
      activeChatTurnExpiresAt: new Date(Date.now() + 60_000),
      aiPolicySnapshotJson: makeAiPolicyJson(),
      aiTurnsUsed: 0,
      aiTokensUsed: 0,
    };
    let tick = 0;
    mockState.onSnapshotTick = () => {
      tick += 1;
      if (tick === 2) {
        // Lease finishes without ever inserting req-missing
        mockState.session!.activeChatTurnToken = null;
        mockState.session!.activeChatTurnExpiresAt = null;
      }
    };

    const res = await chatReplayGET(
      new Request("http://localhost/api/candidate/chat?replay=1&afterSeq=0&clientRequestId=req-missing")
    );
    expect(res.status).toBe(200);
    const events = await readSseEvents(res);
    expect(events).toEqual([{ event: "not_found", data: { clientRequestId: "req-missing" } }]);
  });

  it("returns cached local failed turn error for matching clientRequestId even when afterSeq reached user seq", async () => {
    const userRow = makeMsg(10, "USER", "Prompt A", "req-failed-A");
    mockState.messages = [userRow];
    startActiveTurn(mockState.sessionId, userRow.id, "tok-failed", {
      id: userRow.id,
      seq: 10,
      role: "USER",
      content: userRow.content,
      planMode: false,
      clientRequestId: "req-failed-A",
      appliedCount: 0,
      hunksKept: 0,
      hunksUndone: 0,
      createdAt: userRow.createdAt.toISOString(),
    });
    finishActiveTurn(mockState.sessionId, {
      error: "Provider rate limited; please retry.",
    });

    const res = await chatReplayGET(
      new Request(
        "http://localhost/api/candidate/chat?replay=1&afterSeq=10&clientRequestId=req-failed-A"
      )
    );
    expect(res.status).toBe(200);
    const events = await readSseEvents(res);
    const errEvt = events.find((e) => e.event === "error");
    expect(errEvt).toBeTruthy();
    expect(errEvt!.data.clientRequestId).toBe("req-failed-A");
    expect(errEvt!.data.message).toBe("Provider rate limited; please retry.");
  });

  it("returns the already-committed reply idempotently when POST retries an admitted clientRequestId even at maxTurns", async () => {
    mockState.session!.aiTurnsUsed = 10; // At maxTurns=10 to prove idempotency runs before 429 budget gate
    mockState.messages = [
      makeMsg(20, "USER", "Original prompt", "req-idem-1"),
      makeMsg(21, "ASSISTANT", "Already committed answer"),
    ];

    const res = await chatPOST(
      new Request("http://localhost/api/candidate/chat?stream=1", {
        method: "POST",
        headers: { "Content-Type": "application/json", Accept: "text/event-stream" },
        body: JSON.stringify({
          message: "Original prompt",
          clientRequestId: "req-idem-1",
        }),
      })
    );
    expect(res.status).toBe(200);
    const events = await readSseEvents(res);
    expect(events).toHaveLength(1);
    expect(events[0].event).toBe("done");
    expect((events[0].data.assistantMessage as { content: string }).content).toBe(
      "Already committed answer"
    );
    expect((events[0].data.userMessage as { clientRequestId?: string }).clientRequestId).toBe(
      "req-idem-1"
    );
  });

  it("resolves clientRequestId across the entire session (> 30 turns) for both GET replay and POST idempotency", async () => {
    mockState.session!.aiTurnsUsed = 35;
    mockState.session!.aiPolicySnapshotJson = JSON.stringify({
      systemPrompt: "Help candidate.",
      maxTurns: 40,
      maxTokens: 200_000,
      allowFileContext: true,
    });
    mockState.messages = [];
    for (let i = 1; i <= 35; i += 1) {
      mockState.messages.push(makeMsg(i * 2 - 1, "USER", `Prompt #${i}`, `req-turn-${i}`));
      mockState.messages.push(makeMsg(i * 2, "ASSISTANT", `Answer #${i}`));
    }

    // Turn #1 is older than the last 30 USER rows; both GET replay and POST must still resolve it
    const replayRes = await chatReplayGET(
      new Request("http://localhost/api/candidate/chat?replay=1&afterSeq=0&clientRequestId=req-turn-1")
    );
    expect(replayRes.status).toBe(200);
    const replayEvents = await readSseEvents(replayRes);
    expect(replayEvents).toHaveLength(1);
    expect(replayEvents[0].event).toBe("done");
    expect((replayEvents[0].data.assistantMessage as { content: string }).content).toBe("Answer #1");

    const postRes = await chatPOST(
      new Request("http://localhost/api/candidate/chat?stream=1", {
        method: "POST",
        headers: { "Content-Type": "application/json", Accept: "text/event-stream" },
        body: JSON.stringify({
          message: "Prompt #1",
          clientRequestId: "req-turn-1",
        }),
      })
    );
    expect(postRes.status).toBe(200);
    const postEvents = await readSseEvents(postRes);
    expect(postEvents).toHaveLength(1);
    expect(postEvents[0].event).toBe("done");
    expect((postEvents[0].data.assistantMessage as { content: string }).content).toBe("Answer #1");
  });

  it("handles NOT_ADMITTED -> unchanged retry -> 409 active-turn conflict -> replay with single turn charge", async () => {
    // Step 1: Original send gets 504 + two 204s; draft restored preserving req-orig-409
    let restored: { text: string; clientRequestId: string } | null = {
      text: "Fix the race",
      clientRequestId: "req-orig-409",
    };

    // Step 2: Delayed original POST acquires lease and admits USER req-orig-409
    mockState.session = {
      id: mockState.sessionId,
      activeChatTurnToken: "lease-delayed-orig",
      activeChatTurnExpiresAt: new Date(Date.now() + 60_000),
      aiPolicySnapshotJson: makeAiPolicyJson(),
      aiTurnsUsed: 0,
      aiTokensUsed: 0,
    };
    mockState.messages = [makeMsg(10, "USER", "Fix the race", "req-orig-409")];

    // Step 3: Candidate clicks Send on unchanged restored draft -> reuses req-orig-409
    const retryId = resolveRetryClientRequestId(restored, "Fix the race", () => "req-unexpected");
    expect(retryId).toBe("req-orig-409");

    // Step 4: Actual POST returns HTTP 409 because the delayed original holds the active DB lease
    claimChatTurnLeaseMock.mockResolvedValueOnce(false);
    const conflictRes = await chatPOST(
      new Request("http://localhost/api/candidate/chat?stream=1", {
        method: "POST",
        headers: { "Content-Type": "application/json", Accept: "text/event-stream" },
        body: JSON.stringify({ message: "Fix the race", clientRequestId: retryId }),
      })
    );
    expect(conflictRes.status).toBe(409);

    // Step 5: On 409, client routes through GET ?replay=1&clientRequestId=req-orig-409 and attaches
    let tick = 0;
    mockState.onSnapshotTick = () => {
      tick += 1;
      if (tick === 2) {
        // Delayed original completes and commits single turn
        mockState.messages.push(makeMsg(11, "ASSISTANT", "Single charged answer"));
        mockState.session!.activeChatTurnToken = null;
        mockState.session!.activeChatTurnExpiresAt = null;
        mockState.session!.aiTurnsUsed = 1;
      }
    };

    const replayRes = await chatReplayGET(
      new Request(
        `http://localhost/api/candidate/chat?replay=1&afterSeq=0&clientRequestId=${retryId}`
      )
    );
    expect(replayRes.status).toBe(200);
    const replayEvents = await readSseEvents(replayRes);
    const doneEvt = replayEvents.find((e) => e.event === "done");
    expect(doneEvt).toBeTruthy();
    expect((doneEvt!.data.assistantMessage as { content: string }).content).toBe(
      "Single charged answer"
    );
    expect((doneEvt!.data.budget as { turnsUsed: number }).turnsUsed).toBe(1);

    // Step 5: Even if another non-5xx restore happened before retry, keeping restoredRetryRef
    // preserves req-orig-409 and subsequent POST hits server idempotency (still 1 turn charged)
    restored = { text: "Fix the race", clientRequestId: retryId };
    const secondRetryId = resolveRetryClientRequestId(restored, "Fix the race", () => "req-new-2");
    expect(secondRetryId).toBe("req-orig-409");

    const postRes = await chatPOST(
      new Request("http://localhost/api/candidate/chat?stream=1", {
        method: "POST",
        headers: { "Content-Type": "application/json", Accept: "text/event-stream" },
        body: JSON.stringify({ message: "Fix the race", clientRequestId: secondRetryId }),
      })
    );
    expect(postRes.status).toBe(200);
    const postEvents = await readSseEvents(postRes);
    expect(postEvents).toHaveLength(1);
    expect(postEvents[0].event).toBe("done");
    expect((postEvents[0].data.budget as { turnsUsed: number }).turnsUsed).toBe(1);
  });

  it("continues polling through a lease handoff during the final cross-replica snapshot instead of falsely erroring", async () => {
    // Snapshot 1 (initial): Lease A active, target B absent -> enter remote wait loop
    // Snapshot 2 (loop tick 1): Lease A released, target B still absent -> enter finalSnap
    // Snapshot 3 (finalSnap): Lease B active, USER B newly persisted -> emit user & CONTINUE polling!
    // Snapshot 4 (loop tick 2): ASSISTANT B committed, Lease B cleared -> emit done!
    mockState.session = {
      id: mockState.sessionId,
      activeChatTurnToken: "lease-A",
      activeChatTurnExpiresAt: new Date(Date.now() + 60_000),
      aiPolicySnapshotJson: makeAiPolicyJson(),
      aiTurnsUsed: 0,
      aiTokensUsed: 0,
    };
    let tick = 0;
    mockState.onSnapshotTick = () => {
      tick += 1;
      if (tick === 2) {
        mockState.session!.activeChatTurnToken = null;
        mockState.session!.activeChatTurnExpiresAt = null;
      } else if (tick === 3) {
        mockState.session!.activeChatTurnToken = "lease-B";
        mockState.session!.activeChatTurnExpiresAt = new Date(Date.now() + 60_000);
        mockState.messages.push(makeMsg(20, "USER", "Delayed B", "req-handoff-B"));
      } else if (tick === 4) {
        mockState.messages.push(makeMsg(21, "ASSISTANT", "Completed B after handoff"));
        mockState.session!.activeChatTurnToken = null;
        mockState.session!.activeChatTurnExpiresAt = null;
        mockState.session!.aiTurnsUsed = 1;
      }
    };

    const res = await chatReplayGET(
      new Request(
        "http://localhost/api/candidate/chat?replay=1&afterSeq=0&clientRequestId=req-handoff-B"
      )
    );
    expect(res.status).toBe(200);
    const events = await readSseEvents(res);
    expect(events.some((e) => e.event === "error")).toBe(false);
    expect(
      events.some(
        (e) =>
          e.event === "user" &&
          (e.data.userMessage as { clientRequestId?: string }).clientRequestId === "req-handoff-B"
      )
    ).toBe(true);
    const doneEvt = events.find((e) => e.event === "done");
    expect(doneEvt).toBeTruthy();
    expect((doneEvt!.data.assistantMessage as { content: string }).content).toBe(
      "Completed B after handoff"
    );
  });

  it("continues polling through a lease handoff during generic page-reload replay (no clientRequestId)", async () => {
    mockState.session = {
      id: mockState.sessionId,
      activeChatTurnToken: "lease-A",
      activeChatTurnExpiresAt: new Date(Date.now() + 60_000),
      aiPolicySnapshotJson: makeAiPolicyJson(),
      aiTurnsUsed: 0,
      aiTokensUsed: 0,
    };
    let tick = 0;
    mockState.onSnapshotTick = () => {
      tick += 1;
      if (tick === 2) {
        mockState.session!.activeChatTurnToken = null;
        mockState.session!.activeChatTurnExpiresAt = null;
      } else if (tick === 3) {
        // Lease B takes over right before generic finalSnap
        mockState.session!.activeChatTurnToken = "lease-B";
        mockState.session!.activeChatTurnExpiresAt = new Date(Date.now() + 60_000);
        mockState.messages.push(makeMsg(20, "USER", "Reload B", "req-reload-B"));
      } else if (tick === 4) {
        mockState.messages.push(makeMsg(21, "ASSISTANT", "Generic reload done after handoff"));
        mockState.session!.activeChatTurnToken = null;
        mockState.session!.activeChatTurnExpiresAt = null;
        mockState.session!.aiTurnsUsed = 1;
      }
    };

    const res = await chatReplayGET(
      new Request("http://localhost/api/candidate/chat?replay=1&afterSeq=0")
    );
    expect(res.status).toBe(200);
    const events = await readSseEvents(res);
    expect(events.some((e) => e.event === "error")).toBe(false);
    const doneEvt = events.find((e) => e.event === "done");
    expect(doneEvt).toBeTruthy();
    expect((doneEvt!.data.assistantMessage as { content: string }).content).toBe(
      "Generic reload done after handoff"
    );
  });

  it("replays a completed legacy turn whose clientRequestId exists only in contextMetaJson (column NULL)", async () => {
    mockState.session = {
      id: mockState.sessionId,
      activeChatTurnToken: null,
      activeChatTurnExpiresAt: null,
      aiPolicySnapshotJson: makeAiPolicyJson(),
      aiTurnsUsed: 1,
      aiTokensUsed: 100,
    };
    const legacyUser: MockMsgRow = {
      ...makeMsg(1, "USER", "Legacy prompt", "req-legacy-get-1"),
      clientRequestId: null,
    };
    mockState.messages = [legacyUser, makeMsg(2, "ASSISTANT", "Legacy completed reply")];

    const res = await chatReplayGET(
      new Request(
        "http://localhost/api/candidate/chat?replay=1&afterSeq=0&clientRequestId=req-legacy-get-1"
      )
    );
    expect(res.status).toBe(200);
    const events = await readSseEvents(res);
    const doneEvt = events.find((e) => e.event === "done");
    expect(doneEvt).toBeTruthy();
    expect((doneEvt!.data.assistantMessage as { content: string }).content).toBe(
      "Legacy completed reply"
    );
  });

  it("replays duplicate POST idempotently at maxTurns when legacy USER row has NULL clientRequestId column", async () => {
    mockState.session = {
      id: mockState.sessionId,
      activeChatTurnToken: null,
      activeChatTurnExpiresAt: null,
      aiPolicySnapshotJson: JSON.stringify({
        systemPrompt: "Help candidate.",
        maxTurns: 1,
        maxTokens: 20_000,
        allowFileContext: true,
      }),
      aiTurnsUsed: 1,
      aiTokensUsed: 120,
    };
    const legacyUser: MockMsgRow = {
      ...makeMsg(1, "USER", "Legacy prompt at maxTurns", "req-legacy-post-1"),
      clientRequestId: null,
    };
    mockState.messages = [legacyUser, makeMsg(2, "ASSISTANT", "Original legacy reply")];

    const res = await chatPOST(
      new Request("http://localhost/api/candidate/chat?stream=1", {
        method: "POST",
        headers: { "Content-Type": "application/json", Accept: "text/event-stream" },
        body: JSON.stringify({
          message: "Legacy prompt at maxTurns",
          clientRequestId: "req-legacy-post-1",
        }),
      })
    );
    expect(res.status).toBe(200);
    const events = await readSseEvents(res);
    const doneEvt = events.find((e) => e.event === "done");
    expect(doneEvt).toBeTruthy();
    expect((doneEvt!.data.assistantMessage as { content: string }).content).toBe(
      "Original legacy reply"
    );
  });
});
