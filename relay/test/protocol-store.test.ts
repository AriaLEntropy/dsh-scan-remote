import test from "node:test";
import assert from "node:assert/strict";
import Database from "better-sqlite3";
import {
  CODE_TTL_MS,
  MAX_PHONES_PER_PAIR,
  ProtocolStore,
} from "../src/protocol-store.js";

const envelope = { epk: "a".repeat(43), sealed: "c2VhbGVk" };

function newStore() {
  const db = new Database(":memory:");
  return { db, store: new ProtocolStore(db) };
}

test("register returns a six digit code and claim creates a pair", () => {
  const { store } = newStore();
  const now = Date.UTC(2026, 11, 9);
  const registered = store.registerAgent(now);
  assert.match(registered.code, /^\d{6}$/);
  assert.equal(registered.expiresAt, now + CODE_TTL_MS);

  const claimed = store.claim(registered.code, envelope, "c2VhbGVk", now + 1000);
  assert.equal(claimed.ok, true);
  if (!claimed.ok) return;
  assert.match(claimed.clientToken, /^[A-Za-z0-9_-]{43}$/);
  assert.equal(claimed.agents.length, 1);
  assert.equal(claimed.agents[0]?.agentId, registered.agentId);

  assert.deepEqual(store.verifyAgent(registered.agentId, registered.agentToken), {
    pairId: claimed.pairId,
  });
  const client = store.verifyClient(claimed.pairId, claimed.clientToken);
  assert.ok(client);
  assert.match(client.clientId, /^client_/);
  assert.equal(store.verifyClient(claimed.pairId, "wrong"), undefined);
  assert.equal(store.verifyAgent(registered.agentId, "wrong"), undefined);
});

test("codes are single use and expire after five minutes", () => {
  const { store } = newStore();
  const now = Date.UTC(2026, 11, 9);
  const first = store.registerAgent(now);
  const claimed = store.claim(first.code, envelope, undefined, now);
  assert.equal(claimed.ok, true);
  const replay = store.claim(first.code, envelope, undefined, now);
  assert.deepEqual(replay, { ok: false, error: "consumed" });

  const second = store.registerAgent(now);
  const expired = store.claim(second.code, envelope, undefined, now + CODE_TTL_MS + 1);
  assert.deepEqual(expired, { ok: false, error: "expired" });

  const third = store.registerAgent(now);
  const missingEnvelope = store.claim(third.code, undefined, undefined, now);
  assert.deepEqual(missingEnvelope, { ok: false, error: "invalid" });
  // 缺信封不消费码
  assert.equal(store.claim(third.code, envelope, undefined, now).ok, true);
});

test("invite codes add phones to an existing pair and stop at ten", () => {
  const { store } = newStore();
  const now = Date.UTC(2026, 11, 9);
  const registered = store.registerAgent(now);
  const claimed = store.claim(registered.code, envelope, "phone-0", now);
  assert.equal(claimed.ok, true);
  if (!claimed.ok) return;

  for (let index = 1; index < MAX_PHONES_PER_PAIR; index += 1) {
    const invite = store.inviteAgent(registered.agentId, now);
    assert.equal(invite.ok, true);
    if (!invite.ok) return;
    const joined = store.claim(invite.code, undefined, `phone-${index}`, now);
    assert.equal(joined.ok, true);
    if (joined.ok) assert.equal(joined.pairId, claimed.pairId);
  }

  const full = store.inviteAgent(registered.agentId, now);
  assert.equal(full.ok, true);
  if (!full.ok) return;
  assert.deepEqual(store.claim(full.code, undefined, "phone-11", now), {
    ok: false,
    error: "phone_limit",
  });
});

test("a second registered computer joins through its register code", () => {
  const { store } = newStore();
  const now = Date.UTC(2026, 11, 9);
  const first = store.registerAgent(now);
  const claimed = store.claim(first.code, envelope, "phone", now);
  assert.equal(claimed.ok, true);
  if (!claimed.ok) return;

  const second = store.registerAgent(now);
  const added = store.addAgent(claimed.pairId, second.code, envelope, now + 1000);
  assert.equal(added.ok, true);
  if (!added.ok) return;
  assert.equal(added.agent.agentId, second.agentId);
  assert.deepEqual(store.verifyAgent(second.agentId, second.agentToken), {
    pairId: claimed.pairId,
  });

  const again = store.addAgent(claimed.pairId, second.code, envelope, now + 2000);
  assert.deepEqual(again, { ok: false, error: "consumed" });
});

test("invite requires a claimed computer", () => {
  const { store } = newStore();
  const now = Date.UTC(2026, 11, 9);
  const registered = store.registerAgent(now);
  assert.deepEqual(store.inviteAgent(registered.agentId, now), {
    ok: false,
    error: "not_claimed",
  });
  assert.deepEqual(store.inviteAgent("agent_missing", now), {
    ok: false,
    error: "not_found",
  });
});
