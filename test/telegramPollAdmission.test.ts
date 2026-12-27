import { mkdtempSync, rmSync } from "node:fs";
import { join } from "node:path";
import { tmpdir } from "node:os";
import { describe, expect, it, vi } from "vitest";
import { openDb } from "../src/db.js";
import { admitInteractivePolledUpdate, INTERACTIVE_POLL_RECEIPT_SOURCE } from "../src/telegramPollAdmission.js";
import type { TelegramUpdate } from "../src/types.js";

const pollKind = "codex";
const makeUpdate = (id: number): TelegramUpdate => ({
  update_id: id,
  message: {
    message_id: id,
    chat: { id: 100, type: "private" },
    from: { id: 42, first_name: "User" },
    date: 1_700_000_000 + id,
    text: `instruction-${id}`,
  },
} as TelegramUpdate);

describe("interactive Telegram poll receipt boundary (#1221)", () => {
  it("commits received payload and polling checkpoint together, without dispatching a provider", () => {
    const db = openDb(":memory:");
    const update = makeUpdate(31);
    const admitted = admitInteractivePolledUpdate(db, pollKind, update);

    expect(admitted.created).toBe(true);
    expect(admitted.receipt.status).toBe("received");
    expect(admitted.receipt.source).toBe(INTERACTIVE_POLL_RECEIPT_SOURCE);
    expect(JSON.parse(admitted.receipt.payload_json)).toEqual(update);
    expect(db.getLastUpdateId(pollKind)).toBe(31);
    expect(db.listEventReceipts(INTERACTIVE_POLL_RECEIPT_SOURCE, ["received"])).toHaveLength(1);
    db.close();
  });

  it("deduplicates Telegram redelivery and preserves chronological acceptance order", () => {
    const db = openDb(":memory:");
    const first = admitInteractivePolledUpdate(db, pollKind, makeUpdate(40));
    const second = admitInteractivePolledUpdate(db, pollKind, makeUpdate(41));
    const duplicate = admitInteractivePolledUpdate(db, pollKind, makeUpdate(40));

    expect(duplicate.created).toBe(false);
    expect(duplicate.receipt.id).toBe(first.receipt.id);
    expect(db.getLastUpdateId(pollKind)).toBe(41);
    expect(db.listEventReceipts(INTERACTIVE_POLL_RECEIPT_SOURCE, ["received"]).map((row) => row.id))
      .toEqual([first.receipt.id, second.receipt.id]);
    expect(db.claimEventReceiptDispatch(first.receipt.id)).toBe(true);
    expect(db.claimEventReceiptDispatch(first.receipt.id)).toBe(false);
    db.finishEventReceipt(first.receipt.id, { status: "completed" });
    expect(admitInteractivePolledUpdate(db, pollKind, makeUpdate(40)).created).toBe(false);
    db.close();
  });

  it("rolls back both receipt and checkpoint on failed durable acceptance", () => {
    const db = openDb(":memory:");
    vi.spyOn(db, "setLastUpdateId").mockImplementationOnce(() => {
      throw new Error("simulated SQLite checkpoint failure");
    });
    expect(() => admitInteractivePolledUpdate(db, pollKind, makeUpdate(50))).toThrow("simulated SQLite checkpoint failure");
    expect(db.getLastUpdateId(pollKind)).toBe(0);
    expect(db.listEventReceipts(INTERACTIVE_POLL_RECEIPT_SOURCE, ["received"])).toHaveLength(0);
    db.close();
  });

  it("recovers unclaimed updates after restart, but refuses redispatch of claimed/linked receipts", () => {
    const dir = mkdtempSync(join(tmpdir(), "ab-telegram-admission-"));
    const path = join(dir, "bridge.sqlite");
    try {
      const initial = openDb(path);
      const neverStarted = admitInteractivePolledUpdate(initial, pollKind, makeUpdate(61));
      const interrupted = admitInteractivePolledUpdate(initial, pollKind, makeUpdate(62));
      expect(initial.claimEventReceiptDispatch(interrupted.receipt.id)).toBe(true);
      initial.close();

      const restarted = openDb(path);
      expect(restarted.getLastUpdateId(pollKind)).toBe(62);
      expect(restarted.listEventReceipts(INTERACTIVE_POLL_RECEIPT_SOURCE, ["received"]).map((row) => row.id))
        .toEqual([neverStarted.receipt.id]);
      expect(restarted.listEventReceipts(INTERACTIVE_POLL_RECEIPT_SOURCE, ["dispatching"]).map((row) => row.id))
        .toEqual([interrupted.receipt.id]);
      expect(admitInteractivePolledUpdate(restarted, pollKind, makeUpdate(62)).created).toBe(false);
      restarted.close();
    } finally {
      rmSync(dir, { recursive: true, force: true });
    }
  });
});

import { BridgeEngine } from "../src/engine.js";
import { TELEGRAM_SURFACE_CAPABILITIES } from "../src/platform.js";
import { adaptTelegramUpdate, EVENT_RECEIPT_CORRELATION_PREFIX } from "../src/interactiveIngress.js";
import { dispatchInteractivePollReceipt } from "../src/telegramPollAdmission.js";
import { RolloutAdmissionError } from "../src/rolloutAdmissionGate.js";

it.each([0, 1])("retains an accepted update before Run admission (%i earlier lane writes) and permits one later same-process admission", async (allowBeforeClose) => {
  const db = openDb(":memory:");
  const invocation = vi.fn(async () => ({ text: "answer", sessionId: "fixture-session", stopReason: "end_turn" }));
  const client = {
    capabilities: TELEGRAM_SURFACE_CAPABILITIES,
    sendMessage: vi.fn(async () => ({ message_id: 1 })), sendChatAction: vi.fn(async () => ({})),
    editMessageText: vi.fn(async () => ({})),
  } as any;
  const engine = new BridgeEngine({
    surfaceIdentity: "telegram:interactive", kind: "codex",
    botConfig: { command: "codex", modelPreference: [] }, allowedUserIds: new Set(["42"]),
    executionMode: "safe", pollIntervalMs: 1000, workingDir: process.cwd(),
  }, db, client, { runProviderInvocation: invocation });
  try {
    let remaining = Infinity;
    db.raw.function("bridge_admit", { directOnly: true }, value => {
      if (remaining-- <= 0) throw new RolloutAdmissionError();
      return value;
    });
    const update = makeUpdate(71);
    const { receipt } = admitInteractivePolledUpdate(db, pollKind, update);
    let work: Promise<unknown> | undefined;
    const dispatch = async (closeAfterClaim: boolean) => {
      work = undefined;
      await dispatchInteractivePollReceipt(db, db.getEventReceipt(receipt.id)!, async (stored, defer, id) => {
        remaining = closeAfterClaim ? allowBeforeClose : Infinity;
        const turn = adaptTelegramUpdate(stored, "telegram:interactive", "100")!;
        turn.scheduledOccurrenceKey = EVENT_RECEIPT_CORRELATION_PREFIX + id;
        work = engine.handleInteractiveTurn(turn);
        defer(work);
      });
      await work;
    };
    await dispatch(true);
    expect(invocation).not.toHaveBeenCalled();
    expect(db.getEventReceipt(receipt.id)).toMatchObject({
      status: "received", run_id: null, payload_json: JSON.stringify(update),
      error_class: "workspace_rollout_in_progress",
    });
    expect(db.getLastUpdateId(pollKind)).toBe(71);
    expect(db.hasChatLock("100")).toBe(false);
    remaining = Infinity;
    await dispatch(false);
    await dispatch(false);
    expect(invocation).toHaveBeenCalledTimes(1);
    expect(db.getEventReceipt(receipt.id)?.status).toBe("completed");
  } finally { db.close(); }
});

it("never releases dispatch ownership that already belongs to a grouped queue or a linked Run", () => {
  const db = openDb(":memory:");
  try {
    const first = admitInteractivePolledUpdate(db, pollKind, makeUpdate(81)).receipt;
    const second = admitInteractivePolledUpdate(db, pollKind, makeUpdate(82)).receipt;
    for (const row of [first, second]) expect(db.claimEventReceiptDispatch(row.id)).toBe(true);
    db.enqueueMsg("telegram:interactive", "100", {
      prompt: "album", chatId: 100, chatType: "private",
      scheduledOccurrenceKey: EVENT_RECEIPT_CORRELATION_PREFIX + [first.id, second.id].join(","),
    });
    expect(db.releaseUnadmittedNativeDispatch("telegram:interactive", [first.id, second.id])).toBe(false);
    expect(db.getEventReceipt(first.id)?.status).toBe("dispatching");
    expect(db.getEventReceipt(second.id)?.status).toBe("dispatching");
    const third = admitInteractivePolledUpdate(db, pollKind, makeUpdate(83)).receipt;
    db.claimEventReceiptDispatch(third.id);
    db.insertRun("already-started", { surfaceIdentity: "telegram:interactive", chatKey: "100" }, "codex");
    db.linkEventReceiptRun(third.id, "already-started");
    expect(db.releaseUnadmittedNativeDispatch("telegram:interactive", [third.id])).toBe(false);
    expect(db.getEventReceipt(third.id)?.run_id).toBe("already-started");
  } finally { db.close(); }
});
