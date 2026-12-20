import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";
import { openDb, type BridgeDb } from "../src/db.js";

let db: BridgeDb;

beforeEach(() => {
  db = openDb(":memory:");
});

afterEach(() => {
  delete process.env.BRIDGE_CONTEXT_RECENT_TURN_LIMIT;
  vi.unstubAllEnvs();
  db.close();
});

describe("conversation turns", () => {
  it("returns empty array when no turns exist", () => {
    expect(db.getRecentConvTurns("chat:1", 10)).toEqual([]);
  });

  it("stores and retrieves turns in chronological order", () => {
    db.addConvTurn("chat:1", "user", "hello");
    db.addConvTurn("chat:1", "assistant", "world");
    const turns = db.getRecentConvTurns("chat:1", 10);
    expect(turns.map((turn) => [turn.role, turn.text])).toEqual([
      ["user", "hello"],
      ["assistant", "world"],
    ]);
  });

  it("isolates turns by chat key", () => {
    db.addConvTurn("chat:1", "user", "in chat 1");
    db.addConvTurn("chat:2", "user", "in chat 2");
    expect(db.getRecentConvTurns("chat:1", 10).map((turn) => turn.text)).toEqual(["in chat 1"]);
    expect(db.getRecentConvTurns("chat:2", 10).map((turn) => turn.text)).toEqual(["in chat 2"]);
  });

  it("returns the newest N turns while preserving chronological order", () => {
    for (let i = 0; i < 8; i++) db.addConvTurn("chat:1", "user", `msg ${i}`);
    expect(db.getRecentConvTurns("chat:1", 3).map((turn) => turn.text)).toEqual(["msg 5", "msg 6", "msg 7"]);
  });

  it("supports exact turns after a known turn id", () => {
    db.addConvTurn("chat:1", "user", "before");
    const marker = db.getRecentConvTurns("chat:1", 1)[0];
    db.addConvTurn("chat:1", "assistant", "after one");
    db.addConvTurn("chat:1", "user", "after two");
    expect(db.getRecentConvTurns("chat:1", 10, marker.id).map((turn) => turn.text)).toEqual([
      "after one",
      "after two",
    ]);
  });

  it("stores the provider that produced a turn", () => {
    db.addConvTurn("chat:1", "assistant", "answer", "codex");
    expect(db.getRecentConvTurns("chat:1", 1)[0].cli).toBe("codex");
  });
});

describe("buildConvContext", () => {
  it("returns empty string when no retained turns exist", () => {
    expect(db.buildConvContext("chat:1")).toBe("");
  });

  it("builds handoff context from exact retained turns", () => {
    db.addConvTurn("chat:1", "user", "hello");
    db.addConvTurn("chat:1", "assistant", "world");
    const context = db.buildConvContext("chat:1");
    expect(context).toContain("[Context from previous conversation]");
    expect(context).toContain("User: hello");
    expect(context).toContain("Assistant: world");
    expect(context).toContain("[End context — continue naturally]");
  });

  it("ignores historical generated summaries", () => {
    db.addConvTurn("chat:1", "user", "exact retained evidence");
    const turn = db.getRecentConvTurns("chat:1", 1)[0];
    db.raw.prepare(
      `INSERT INTO conversation_summaries (chat_key, range_start_turn_id, range_end_turn_id, summary_md)
       VALUES (?, ?, ?, ?)`,
    ).run("chat:1", turn.id, turn.id, "LEGACY GENERATED SUMMARY MUST NOT BE USED");

    const context = db.buildConvContext("chat:1");
    expect(context).toContain("exact retained evidence");
    expect(context).not.toContain("LEGACY GENERATED SUMMARY MUST NOT BE USED");
  });

  it("keeps user decisions and the two newest assistant turns, clipping older reports only in the seed", () => {
    const oldReport = "report head " + "a".repeat(800) + " reportbodyneedle";
    const recent = "b".repeat(800) + " first recent ending";
    const newest = "c".repeat(800) + " last recent ending";
    const decision = "User decision, including punctuation: " + "d".repeat(1_000);
    db.addConvTurn("chat:1", "assistant", oldReport);
    db.addConvTurn("chat:1", "user", decision);
    db.addConvTurn("chat:1", "assistant", recent);
    db.addConvTurn("chat:1", "assistant", newest);

    const seed = db.buildConvContext("chat:1");
    expect(seed).toContain("Assistant: " + oldReport.slice(0, 600));
    expect(seed).not.toContain("reportbodyneedle");
    expect(seed).toContain("User: " + decision);
    expect(seed).toContain("Assistant: " + recent);
    expect(seed).toContain("Assistant: " + newest);
    expect(seed).toContain("--search");
    expect(seed.indexOf("report head")).toBeLessThan(seed.indexOf(decision));
    expect(seed.indexOf(decision)).toBeLessThan(seed.indexOf(recent));
    expect(db.searchConvTurns("chat:1", "reportbodyneedle", 1).some(row => row.text.includes("reportbodyneedle"))).toBe(true);
    expect(db.getRecentConvTurns("chat:1", 4)[0].text).toBe(oldReport);
  });

  it("preserves seed invariants across generated histories and budgets", () => {
    const user = (text: string) => ({ role: "user" as const, text });
    const assistant = (text: string) => ({ role: "assistant" as const, text });
    let state = 0x1455;
    const next = () => (state = (Math.imul(state, 1664525) + 1013904223) >>> 0);
    const token = (id: number) => `<turn-${id}>`;
    const framing = "[Context from previous conversation]\n".length + "[End context — continue naturally]\n\n".length;
    const histories = [
      [],
      [user("a".repeat(4_000) + " objective ends")],
      [user("😀".repeat(12_000) + " oversized objective ends")],
      [assistant("😀".repeat(16_000))],
      [user("preserve exact objective"), assistant("😀".repeat(16_000))],
      [user("a".repeat(20_000 - framing - "User: \n".length - token(0).length))],
      [assistant("a".repeat(599 - token(0).length) + "😀 tail"), assistant("two"), assistant("three")],
      [user("survives the candidate window"), ...Array.from({ length: 205 }, () => assistant("small report"))],
      [user("a".repeat(1_900)), assistant("😀".repeat(16_000))],
      ...Array.from({ length: 24 }, () =>
        Array.from({ length: 1 + next() % 12 }, () => {
          const role = (next() >>> 16) % 3 === 0 ? user : assistant;
          const size = [2, 598, 599, 600, 1_999, 2_999, 3_001, 27_000][(next() >>> 16) % 8];
          return role("a" + "😀".repeat(Math.floor(size / 2)) + " tail");
        })),
    ];
    for (const [scenario, history] of histories.entries()) {
      const key = `generated:${scenario}`;
      const turns = history.map(({ role, text }, index) => ({ role, text: token(index) + text }));
      for (const turn of turns) db.addConvTurn(key, turn.role, turn.text);
      for (const maxChars of [2_000, 2_001, 20_000]) {
        const seed = maxChars === 20_000 ? db.buildConvContext(key) : db.buildConvContext(key, maxChars);
        const check = `history ${scenario}, budget ${maxChars}`;
        expect(seed.length, check).toBeLessThanOrEqual(maxChars);
        expect(seed, check).not.toMatch(/[\uD800-\uDFFF]/u);
        const ids = [...seed.matchAll(/<turn-(\d+)>/g)].map(match => Number(match[1]));
        expect(ids, check).toEqual([...new Set(ids)].sort((a, b) => a - b));
        const latest = turns.findLastIndex(turn => turn.role === "user");
        if (latest >= 0) {
          expect(ids, check).toContain(latest);
          const lines = seed.split("\n");
          const line = lines.find(text => text.startsWith(`User: ${token(latest)}`));
          // The complete seed budget includes its framing and the required
          // recovery note. No room is reserved for another turn ahead of this one.
          const noteLength = lines[1]?.startsWith("[truncated]") ? lines[1].length + 1 : 0;
          const available = maxChars - framing - noteLength - "User: \n".length;
          const latestText = turns[latest].text;
          if (latestText.length <= available) {
            expect(line, check).toBe(`User: ${latestText}`);
          } else {
            expect(line, check).toMatch(/ … \[truncated\]$/);
            const prefix = line!.slice("User: ".length, -" … [truncated]".length);
            expect(latestText.startsWith(prefix), check).toBe(true);
            expect(available - line!.slice("User: ".length).length, check).toBeLessThanOrEqual(1);
          }
        }
        if (turns.some(({ role, text }) => !seed.includes(`${role === "user" ? "User" : "Assistant"}: ${text}\n`))) {
          expect(seed, check).toContain('--search "<terms>"');
          expect(seed, check).toContain("[truncated]");
        }
        if (turns.length === 0) expect(seed, check).toBe("");
        if (scenario === 5 && maxChars === 20_000) {
          expect(seed.length, check).toBe(maxChars);
          expect(seed, check).not.toContain("[truncated]");
        }
      }
    }
  });

  it("recovers the newest scoped user turn even when assistant replies fill the candidate window", () => {
    process.env.BRIDGE_CONTEXT_RECENT_TURN_LIMIT = "2";
    const own = { surfaceIdentity: "telegram:interactive" };
    db.addConvTurn("chat:1", "user", "own objective", "codex", own);
    db.addConvTurn("chat:1", "user", "foreign objective", "codex", { surfaceIdentity: "discord:interactive" });
    for (const text of ["one", "two", "three"]) db.addConvTurn("chat:1", "assistant", text, "codex", own);

    const seed = db.buildConvContext("chat:1", 2_000, own.surfaceIdentity);
    expect(seed).toContain("User: own objective");
    expect(seed).not.toContain("foreign objective");
    expect(seed).toContain('[truncated] Some retained history is omitted');
  });

  it("restores the pre-#1460 soft target and whole-turn seed only in legacy mode", () => {
    const user = "objective😀".repeat(600);
    const report = "r".repeat(46_000);
    db.addConvTurn("chat:1", "assistant", "older than the soft target");
    db.addConvTurn("chat:1", "user", user);
    db.addConvTurn("chat:1", "assistant", report);

    const oldSeed = `[Context from previous conversation]\nUser: ${user}\nAssistant: ${report}\n[End context — continue naturally]\n\n`;
    vi.stubEnv("BRIDGE_CONTEXT_LEGACY", undefined);
    expect(db.buildConvContext("chat:1").length).toBeLessThanOrEqual(20_000);
    vi.stubEnv("BRIDGE_CONTEXT_LEGACY", "1");
    expect(db.buildConvContext("chat:1")).toBe(oldSeed);
    expect(db.buildConvContext("chat:1", 2_000)).toBe(
      `[Context from previous conversation]\nAssistant: ${report}\n[End context — continue naturally]\n\n`,
    );
    expect(db.buildConvContext("empty")).toBe("");
  });

  it("hard-bounds the default seed including framing, even with a huge recent answer", () => {
    db.addConvTurn("chat:1", "user", "Earlier decision");
    db.addConvTurn("chat:1", "user", "Use the latest objective verbatim.");
    db.addConvTurn("chat:1", "assistant", "Recent report begins. " + "r".repeat(25_000) + " newest report tail");
    const seed = db.buildConvContext("chat:1");

    expect(seed.length).toBeLessThanOrEqual(20_000);
    expect(seed).toContain("User: Use the latest objective verbatim.");
    expect(seed).toContain("Assistant: Recent report begins.");
    expect(seed).not.toContain("newest report tail");
    expect(seed).toContain("--search");
    expect(seed).toMatch(/\[End context — continue naturally\]\n\n$/);
  });

  it("uses the smaller caller budget and does not leak another surface's turns", () => {
    db.addConvTurn("chat:1", "assistant", "outward secret marker", "codex", { surfaceIdentity: "acp:outward" });
    db.addConvTurn("chat:1", "user", "native objective", "codex", { surfaceIdentity: "telegram:interactive" });
    db.addConvTurn("chat:1", "assistant", "native report " + "a".repeat(2_000), "codex", { surfaceIdentity: "telegram:interactive" });
    const seed = db.buildConvContext("chat:1", 500, "telegram:interactive");

    expect(seed.length).toBeLessThanOrEqual(500);
    expect(seed).toContain("User: native objective");
    expect(seed).toContain("Assistant: native report");
    expect(seed).not.toContain("outward secret marker");
  });

  it("omits an older instruction rather than cutting it at the whole-seed boundary", () => {
    const older = "older decision begins " + "a".repeat(350) + " older decision ends";
    db.addConvTurn("chat:1", "user", older);
    db.addConvTurn("chat:1", "user", "current objective");
    db.addConvTurn("chat:1", "assistant", "a recent result " + "r".repeat(150));

    const seed = db.buildConvContext("chat:1", 500);
    expect(seed.length).toBeLessThanOrEqual(500);
    expect(seed).toContain("User: current objective");
    expect(seed).toContain("Assistant: a recent result");
    expect(seed).not.toContain("older decision begins");
    expect(db.getRecentConvTurns("chat:1", 3)[0].text).toBe(older);
  });

  it("keeps the newest candidate window when history exceeds the default turn limit", () => {
    for (let i = 0; i < 250; i++) db.addConvTurn("chat:1", "user", `turn-${i}`);
    const context = db.buildConvContext("chat:1", 50_000);
    expect(context).toContain("turn-249");
    expect(context).not.toContain("User: turn-0\n");
  });

  it("honours BRIDGE_CONTEXT_RECENT_TURN_LIMIT", () => {
    for (let i = 0; i < 10; i++) db.addConvTurn("chat:1", "user", `turn-${i}`);
    process.env.BRIDGE_CONTEXT_RECENT_TURN_LIMIT = "3";
    const context = db.buildConvContext("chat:1", 50_000);
    expect(context).toContain("turn-9");
    expect(context).not.toContain("turn-6\n");
  });
});

describe("scoped conversation search", () => {
  it("returns matching older turns with adjacent context in chronological order", () => {
    db.addConvTurn("chat:1", "user", "before marker");
    db.addConvTurn("chat:1", "assistant", "decision alpha marker");
    db.addConvTurn("chat:1", "user", "after marker");
    db.addConvTurn("chat:2", "user", "decision alpha other chat");

    const rows = db.searchConvTurns("chat:1", "decision alpha");
    expect(rows.map((row) => row.text)).toEqual(["before marker", "decision alpha marker", "after marker"]);
    expect(rows.filter((row: any) => row.is_match).map((row) => row.text)).toEqual(["decision alpha marker"]);
  });

  it("shows the matching region when a hit occurs beyond the beginning of a long turn", () => {
    const retained = `${"a".repeat(500)} needle ${"b".repeat(500)}`;
    db.addConvTurn("chat:1", "user", retained);

    const match = db.searchConvTurns("chat:1", "needle", 1).find((row) => row.is_match);
    expect(match?.text).toContain("needle");
    expect(match?.text.startsWith("…")).toBe(true);
    expect(match?.text.endsWith("…")).toBe(true);
  });

  it("shows a match near the end instead of returning the beginning of the turn", () => {
    const retained = `${"a".repeat(900)} terminal-needle`;
    db.addConvTurn("chat:1", "user", retained);

    const match = db.searchConvTurns("chat:1", "terminal-needle", 1).find((row) => row.is_match);
    expect(match?.text).toContain("terminal-needle");
    expect(match?.text.startsWith("…")).toBe(true);
    expect(match?.text.endsWith("…")).toBe(false);
  });

  it("recovers a marker stored beyond the former 1,200-character truncation boundary", () => {
    const retained = `${"a".repeat(1_300)} beyond-1200-marker ${"b".repeat(200)}`;
    db.addConvTurn("chat:1", "user", retained);

    const stored = db.getRecentConvTurns("chat:1", 1)[0];
    expect(stored.text).toContain("beyond-1200-marker");

    const match = db.searchConvTurns("chat:1", "beyond-1200-marker", 1).find((row) => row.is_match);
    expect(match?.text).toContain("beyond-1200-marker");
  });

  it("ranks distinctive multi-term evidence ahead of newer common-term matches", () => {
    db.addConvTurn("chat:1", "user", "deployment window is Friday at 15:00");
    for (let i = 0; i < 5; i++) {
      db.addConvTurn("chat:1", "assistant", `what was the status update ${i}`);
    }

    const rows = db.searchConvTurns("chat:1", "what was the deployment window", 1);
    expect(rows.filter((row: any) => row.is_match).map((row) => row.text)).toEqual([
      "deployment window is Friday at 15:00",
    ]);
  });

  it("ignores natural query scaffolding that would otherwise outrank the distinctive term", () => {
    db.addConvTurn("chat:1", "user", "deployment moved to Friday at 15:00");
    for (let i = 0; i < 5; i++) {
      db.addConvTurn("chat:1", "assistant", `we did a note about status ${i}`);
    }

    const rows = db.searchConvTurns("chat:1", "what did we ask about deployment", 1);
    expect(rows.filter((row: any) => row.is_match).map((row) => row.text)).toEqual([
      "deployment moved to Friday at 15:00",
    ]);
  });

  it("ranks broader distinctive term coverage ahead of newer competing partial matches", () => {
    db.addConvTurn("chat:1", "user", "deployment window is Friday at 15:00");
    for (let i = 0; i < 6; i++) {
      const term = i % 2 === 0 ? "deployment" : "window";
      db.addConvTurn("chat:1", "assistant", `${term} status update ${i}`);
    }

    const rows = db.searchConvTurns("chat:1", "deployment window", 1);
    expect(rows.filter((row: any) => row.is_match).map((row) => row.text)).toEqual([
      "deployment window is Friday at 15:00",
    ]);
  });
});


describe("authorized conversation search", () => {
  it("finds another conversation only through the same mechanically authorized owner scope", () => {
    const ownerA = "owner-a";
    db.addConvTurn("chat:1", "user", "current local note", "codex", { surfaceIdentity: "telegram:interactive", ownerKey: ownerA });
    db.addConvTurn("chat:2", "user", "authorized remote evidence", "codex", { surfaceIdentity: "telegram:interactive", ownerKey: ownerA });
    db.addConvTurn("chat:3", "user", "unauthorized remote evidence", "codex", { surfaceIdentity: "telegram:interactive", ownerKey: "owner-b" });
    const rows = db.searchAuthorizedConvTurns({ scope: "owner", ownerKey: ownerA }, "remote evidence");
    expect(rows.filter((row) => row.is_match).map((row) => row.text)).toEqual(["authorized remote evidence"]);
  });

  it("keeps adjacency inside each originating canonical conversation", () => {
    db.addConvTurn("same-native-id", "assistant", "telegram before", "codex", { surfaceIdentity: "telegram:interactive", ownerKey: "owner-a" });
    db.addConvTurn("same-native-id", "user", "decision marker telegram", "codex", { surfaceIdentity: "telegram:interactive", ownerKey: "owner-a" });
    db.addConvTurn("same-native-id", "assistant", "telegram after", "codex", { surfaceIdentity: "telegram:interactive", ownerKey: "owner-a" });
    db.addConvTurn("same-native-id", "assistant", "discord neighbor must not leak", "codex", { surfaceIdentity: "discord:interactive", ownerKey: "owner-b" });
    const rows = db.searchAuthorizedConvTurns({ scope: "conversation", surfaceIdentity: "telegram:interactive", chatKey: "same-native-id" }, "decision marker");
    expect(rows.map((row) => row.text)).toEqual(["telegram before", "decision marker telegram", "telegram after"]);
  });

  it("keeps legacy rows searchable only from conversation scope after migration", () => {
    db.addConvTurn("legacy-chat", "user", "legacy retained evidence", "codex");
    expect(db.searchAuthorizedConvTurns({ scope: "conversation", surfaceIdentity: "telegram:interactive", chatKey: "legacy-chat" }, "legacy retained").some((row) => row.text === "legacy retained evidence")).toBe(true);
    expect(db.searchAuthorizedConvTurns({ scope: "owner", ownerKey: "owner-a" }, "legacy retained")).toEqual([]);
  });
});

describe("pending messages", () => {
  it("enqueues and dequeues within the owning surface and chat", () => {
    db.enqueueMsg("telegram:codex", "chat:1", { prompt: "do work", chatId: 123, chatType: "private" });
    db.enqueueMsg("telegram:claude", "chat:1", { prompt: "other work", chatId: 123, chatType: "private" });

    expect(db.pendingMsgCount("telegram:codex", "chat:1")).toBe(1);
    expect(db.pendingMsgCount("telegram:claude", "chat:1")).toBe(1);
    expect(db.dequeueMsgs("telegram:codex", "chat:1").map((msg) => msg.prompt)).toEqual(["do work"]);
    expect(db.dequeueMsgs("telegram:claude", "chat:1").map((msg) => msg.prompt)).toEqual(["other work"]);
  });
});
