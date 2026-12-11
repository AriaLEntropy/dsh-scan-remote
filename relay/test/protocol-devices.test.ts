import test from "node:test";
import assert from "node:assert/strict";
import Database from "better-sqlite3";
import { ProtocolStore } from "../src/protocol-store.js";

const envelope = { epk: "a".repeat(43), sealed: "c2VhbGVk" };
const now = Date.UTC(2026, 11, 9);

function claimed() {
  const db = new Database(":memory:");
  const store = new ProtocolStore(db);
  const registered = store.registerAgent(now);
  const claim = store.claim(registered.code, envelope, "cGhvbmU", now);
  assert.equal(claim.ok, true);
  if (!claim.ok) throw new Error("claim failed");
  return { db, store, agentId: registered.agentId, pairId: claim.pairId, clientToken: claim.clientToken };
}

test("device registration, name sync, limit and removal", () => {
  const { db, store, pairId, clientToken } = claimed();
  const clientId = store.verifyClient(pairId, clientToken)?.clientId ?? "";
  const device = (token: string, platform: "ios" | "watchos" | "android" | "harmony" = "android") => ({
    token,
    platform,
    environment: "production" as const,
    sealedName: "cGhvbmU",
  });

  assert.deepEqual(store.registerDevice(pairId, clientId, device("tok1")), { ok: true });
  const devices = store.devicesForPair(pairId);
  assert.equal(devices.length, 1);
  assert.equal(devices[0]?.token, "tok1");

  const name = db
    .prepare(`SELECT sealed_name FROM protocol_clients WHERE id = ?`)
    .get(clientId) as { sealed_name: string };
  assert.equal(name.sealed_name, "cGhvbmU");

  // 手表不覆盖手机名
  store.registerDevice(pairId, clientId, { ...device("watch1", "watchos"), sealedName: "d2F0Y2g" });
  const after = db
    .prepare(`SELECT sealed_name FROM protocol_clients WHERE id = ?`)
    .get(clientId) as { sealed_name: string };
  assert.equal(after.sealed_name, "cGhvbmU");

  for (let index = 2; index <= 9; index += 1) {
    assert.deepEqual(store.registerDevice(pairId, clientId, device(`tok${index}`)), { ok: true });
  }
  assert.deepEqual(store.registerDevice(pairId, clientId, device("tok11")), {
    ok: false,
    error: "device_limit",
  });
  // 已存在的 token 更新不受上限影响
  assert.deepEqual(store.registerDevice(pairId, clientId, device("tok1")), { ok: true });

  assert.equal(store.removeDevice(pairId, "tok1"), true);
  assert.equal(store.removeDevice(pairId, "tok1"), false);
  assert.equal(store.devicesForPair(pairId).length, 9);
});
