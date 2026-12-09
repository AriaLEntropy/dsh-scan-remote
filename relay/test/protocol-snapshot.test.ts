import test from "node:test";
import assert from "node:assert/strict";
import Database from "better-sqlite3";
import { ProtocolStore } from "../src/protocol-store.js";

const envelope = { epk: "a".repeat(43), sealed: "c2VhbGVk" };
const now = Date.UTC(2026, 11, 9);

function claimed() {
  const store = new ProtocolStore(new Database(":memory:"));
  const registered = store.registerAgent(now);
  const claim = store.claim(registered.code, envelope, "cGhvbmU", now);
  assert.equal(claim.ok, true);
  if (!claim.ok) throw new Error("claim failed");
  return { store, agentId: registered.agentId, pairId: claim.pairId };
}

function snapshot(agentId: string, tasks: Array<{ id: string; updatedAt: string }> = []) {
  return {
    agents: [
      {
        agentId,
        online: true,
        lastSeenAt: new Date(now).toISOString(),
        sealed: "c2VhbGVk",
      },
    ],
    tasks: tasks.map((task) => ({
      id: task.id,
      agentId,
      updatedAt: task.updatedAt,
      sealed: "dGFzaw",
    })),
    projects: [],
    recentResults: [],
    recentMessages: [],
    seq: 0,
    generatedAt: new Date(now).toISOString(),
  };
}

test("snapshots merge per agent, bump seq and track online state", () => {
  const { store, agentId, pairId } = claimed();
  assert.equal(store.pairSeq(pairId), 0);

  const online = store.setAgentOnline(agentId, true, now + 1000);
  assert.equal(online?.seq, 1);

  store.recordEvent(
    agentId,
    { kind: "snapshot", snapshot: snapshot(agentId, [{ id: "t1", updatedAt: "2026-12-09T01:00:00Z" }]) },
    now + 2000,
  );
  const merged = store.mergedSnapshot(pairId, now + 3000);
  assert.ok(merged);
  assert.equal(merged.seq, 2);
  assert.equal(merged.tasks.length, 1);
  assert.equal(merged.agents[0]?.online, true);
  assert.equal(merged.agents[0]?.sealed, "c2VhbGVk");

  store.recordEvent(
    agentId,
    { kind: "taskUpdated", task: { id: "t1", agentId, updatedAt: "2026-12-09T02:00:00Z", sealed: "dGFzazI" } },
    now + 4000,
  );
  const updated = store.mergedSnapshot(pairId, now + 5000);
  assert.equal(updated?.tasks.length, 1);
  assert.equal(updated?.tasks[0]?.sealed, "dGFzazI");

  store.recordEvent(agentId, { kind: "taskRemoved", taskId: "t1" }, now + 6000);
  assert.equal(store.mergedSnapshot(pairId, now + 7000)?.tasks.length, 0);

  const offline = store.setAgentOnline(agentId, false, now + 8000);
  assert.equal(offline?.seq, 5);
  assert.equal(store.mergedSnapshot(pairId, now + 9000)?.agents[0]?.online, false);
});

test("merged snapshot caps tasks and results", () => {
  const { store, agentId, pairId } = claimed();
  const tasks = Array.from({ length: 405 }, (_, index) => ({
    id: `t${index}`,
    updatedAt: `2026-12-09T00:00:${String(index % 60).padStart(2, "0")}.${String(index).padStart(3, "0")}Z`,
  }));
  store.recordEvent(agentId, { kind: "snapshot", snapshot: snapshot(agentId, tasks) }, now);
  const merged = store.mergedSnapshot(pairId, now);
  assert.equal(merged?.tasks.length, 400);

  for (let index = 0; index < 25; index += 1) {
    store.recordEvent(
      agentId,
      {
        kind: "commandResult",
        commandResult: {
          commandId: `c${index}`,
          finishedAt: `2026-12-09T00:00:${String(index).padStart(2, "0")}Z`,
          sealed: "cmVz",
        },
      },
      now + index,
    );
  }
  const results = store.mergedSnapshot(pairId, now + 100);
  assert.equal(results?.recentResults.length, 20);
});
