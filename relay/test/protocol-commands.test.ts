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

function command(id: string, agentId: string) {
  return {
    id,
    agentId,
    createdAt: new Date(now).toISOString(),
    sealed: "Y21k",
  };
}

test("offline commands queue, replay and disappear after ack", () => {
  const { store, agentId, pairId } = claimed();
  assert.deepEqual(store.enqueueCommand(pairId, agentId, command("c1", agentId), now), {
    ok: true,
  });
  assert.deepEqual(store.enqueueCommand(pairId, "agent_other", command("c2", "agent_other"), now), {
    ok: false,
    error: "not_found",
  });

  const pending = store.pendingCommands(agentId, now + 1000);
  assert.equal(pending.length, 1);
  assert.equal(pending[0]?.id, "c1");
  assert.equal(store.pendingCommands(agentId, now + 2000).length, 1);

  store.ackCommands(agentId, ["c1"]);
  assert.equal(store.pendingCommands(agentId, now + 3000).length, 0);
});

test("queue stops at the configured limit", () => {
  const previous = process.env.COMMAND_QUEUE_MAX;
  process.env.COMMAND_QUEUE_MAX = "2";
  try {
    const { store, agentId, pairId } = claimed();
    assert.deepEqual(store.enqueueCommand(pairId, agentId, command("c1", agentId), now), { ok: true });
    assert.deepEqual(store.enqueueCommand(pairId, agentId, command("c2", agentId), now), { ok: true });
    assert.deepEqual(store.enqueueCommand(pairId, agentId, command("c3", agentId), now), {
      ok: false,
      error: "queue_full",
    });
  } finally {
    if (previous === undefined) delete process.env.COMMAND_QUEUE_MAX;
    else process.env.COMMAND_QUEUE_MAX = previous;
  }
});

test("expired commands become an expired result in the snapshot", () => {
  const previous = process.env.COMMAND_TTL_MS;
  process.env.COMMAND_TTL_MS = "100";
  try {
    const { store, agentId, pairId } = claimed();
    store.enqueueCommand(pairId, agentId, command("c1", agentId), now);
    const seqBefore = store.pairSeq(pairId) ?? 0;
    const changed = store.expireCommands(now + 200);
    assert.deepEqual(changed, [pairId]);
    assert.equal(store.pendingCommands(agentId, now + 200).length, 0);
    const snapshot = store.mergedSnapshot(pairId, now + 200);
    assert.equal(snapshot?.recentResults[0]?.commandId, "c1");
    assert.equal(snapshot?.recentResults[0]?.error, "expired");
    assert.ok((store.pairSeq(pairId) ?? 0) > seqBefore);
  } finally {
    if (previous === undefined) delete process.env.COMMAND_TTL_MS;
    else process.env.COMMAND_TTL_MS = previous;
  }
});
