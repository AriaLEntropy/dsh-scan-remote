import test from "node:test";
import assert from "node:assert/strict";
import Database from "better-sqlite3";
import { ProtocolStore } from "../src/protocol-store.js";

const envelope = { epk: "a".repeat(43), sealed: "c2VhbGVk" };
const now = Date.UTC(2026, 11, 9);

function setup() {
  const db = new Database(":memory:");
  const store = new ProtocolStore(db);
  const first = store.registerAgent(now);
  const claim = store.claim(first.code, envelope, "cDE", now);
  assert.equal(claim.ok, true);
  if (!claim.ok) throw new Error("claim failed");
  return { db, store, agentId: first.agentId, agentToken: first.agentToken, pairId: claim.pairId, clientToken: claim.clientToken };
}

test("clients and agents list, remove and revoke", () => {
  const { store, agentId, agentToken, pairId, clientToken } = setup();
  const invite = store.inviteAgent(agentId, now);
  assert.equal(invite.ok, true);
  if (!invite.ok) return;
  const second = store.claim(invite.code, undefined, "cDI", now + 1000);
  assert.equal(second.ok, true);
  if (!second.ok) return;

  const clients = store.clientsForPair(pairId);
  assert.equal(clients.length, 2);
  const firstClient = store.verifyClient(pairId, clientToken);
  assert.ok(firstClient);

  const removed = store.removeClient(pairId, clients[1]!.id);
  assert.deepEqual(removed, { ok: true });
  assert.equal(store.verifyClient(pairId, second.clientToken), undefined);
  assert.deepEqual(store.removeClient(pairId, firstClient.clientId), {
    ok: false,
    error: "last_client",
  });

  const secondAgent = store.registerAgent(now + 2000);
  const added = store.addAgent(pairId, secondAgent.code, envelope, now + 3000);
  assert.equal(added.ok, true);
  assert.equal(store.agentsForPair(pairId).length, 2);
  assert.deepEqual(store.removeAgent(pairId, secondAgent.agentId), { ok: true });
  assert.equal(store.verifyAgent(secondAgent.agentId, secondAgent.agentToken), undefined);
  assert.equal(store.agentsForPair(pairId).length, 1);

  assert.equal(store.revokePair(pairId), true);
  assert.equal(store.verifyAgent(agentId, agentToken), undefined);
  assert.equal(store.verifyClient(pairId, clientToken), undefined);
});

test("group minimum client protocol is the highest agent requirement", () => {
  const { store, agentId, pairId } = setup();
  assert.equal(store.pairMinClientProtocol(pairId), undefined);
  store.setMinClientProtocol(agentId, "3.5", now);
  assert.equal(store.pairMinClientProtocol(pairId), "3.5");
  const second = store.registerAgent(now + 1000);
  store.addAgent(pairId, second.code, envelope, now + 2000);
  store.setMinClientProtocol(second.agentId, "3.6", now + 3000);
  assert.equal(store.pairMinClientProtocol(pairId), "3.6");
  store.removeAgent(pairId, second.agentId);
  assert.equal(store.pairMinClientProtocol(pairId), "3.5");
});

test("idle pairs clear content but keep credentials", () => {
  const { db, store, agentId, pairId } = setup();
  store.recordEvent(
    agentId,
    {
      kind: "snapshot",
      snapshot: {
        agents: [],
        tasks: [],
        projects: [],
        recentResults: [],
        recentMessages: [],
        seq: 0,
        generatedAt: new Date(now).toISOString(),
      },
    },
    now,
  );
  const idleAt = now - 31 * 24 * 60 * 60 * 1000;
  db.prepare(`UPDATE protocol_pairs SET last_active_at = ? WHERE id = ?`).run(idleAt, pairId);
  assert.deepEqual(store.cleanupIdlePairs(now), [pairId]);
  assert.equal(store.mergedSnapshot(pairId, now)?.tasks.length, 0);
});
