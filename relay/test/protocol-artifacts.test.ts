import test from "node:test";
import assert from "node:assert/strict";
import Database from "better-sqlite3";
import { ProtocolStore } from "../src/protocol-store.js";

const envelope = { epk: "a".repeat(43), sealed: "c2VhbGVk" };
const now = Date.UTC(2026, 11, 9);
const ARTIFACT = "a".repeat(22);

function pair() {
  const store = new ProtocolStore(new Database(":memory:"));
  const registered = store.registerAgent(now);
  const claim = store.claim(registered.code, envelope, "cGhvbmU", now);
  assert.equal(claim.ok, true);
  if (!claim.ok) throw new Error("claim failed");
  return { store, agentId: registered.agentId, pairId: claim.pairId };
}

test("agent artifacts are readable by the pair and overwrite in place", () => {
  const { store, agentId, pairId } = pair();
  const first = store.putArtifact({
    agentId,
    artifactId: ARTIFACT,
    uploader: "agent",
    bytes: Buffer.from("v1"),
    now,
  });
  assert.equal(first.ok, true);
  if (!first.ok) return;
  assert.equal(first.size, 2);

  const read = store.getArtifactForClient(pairId, agentId, ARTIFACT, now + 1000);
  assert.ok(read);
  assert.equal(read.bytes.toString(), "v1");
  assert.equal(read.uploader, "agent");
  assert.equal(
    store.getArtifactForClient(pairId, "agent_other", ARTIFACT, now + 1000),
    undefined,
  );

  const second = store.putArtifact({
    agentId,
    artifactId: ARTIFACT,
    uploader: "agent",
    bytes: Buffer.from("v2!"),
    now: now + 2000,
  });
  assert.equal(second.ok, true);
  assert.equal(
    store.getArtifactForClient(pairId, agentId, ARTIFACT, now + 3000)?.bytes.toString(),
    "v2!",
  );
});

test("the same id from another agent or pair conflicts", () => {
  const store = new ProtocolStore(new Database(":memory:"));
  const firstRegistration = store.registerAgent(now);
  const first = store.claim(firstRegistration.code, envelope, "cDE", now);
  const secondRegistration = store.registerAgent(now);
  const second = store.claim(secondRegistration.code, envelope, "cDI", now);
  assert.equal(first.ok, true);
  assert.equal(second.ok, true);
  if (!first.ok || !second.ok) return;
  assert.equal(
    store.putArtifact({
      agentId: firstRegistration.agentId,
      artifactId: ARTIFACT,
      uploader: "agent",
      bytes: Buffer.from("x"),
      now,
    }).ok,
    true,
  );
  assert.deepEqual(
    store.putArtifact({
      agentId: secondRegistration.agentId,
      artifactId: ARTIFACT,
      uploader: "agent",
      bytes: Buffer.from("y"),
      now,
    }),
    { ok: false, error: "conflict" },
  );
});

test("client uploads are visible to the agent and expire", () => {
  const previous = process.env.ARTIFACT_TTL_MS;
  process.env.ARTIFACT_TTL_MS = "100";
  try {
    const { store, agentId, pairId } = pair();
    const uploaded = store.putArtifact({
      pairId,
      agentId,
      artifactId: ARTIFACT,
      uploader: "client",
      bytes: Buffer.from("photo"),
      now,
    });
    assert.equal(uploaded.ok, true);
    assert.equal(
      store.getArtifactForAgent(agentId, ARTIFACT, now + 50)?.bytes.toString(),
      "photo",
    );
    assert.equal(store.getArtifactForAgent(agentId, ARTIFACT, now + 200), undefined);
    assert.equal(
      store.getArtifactForClient(pairId, agentId, ARTIFACT, now + 200),
      undefined,
    );
  } finally {
    if (previous === undefined) delete process.env.ARTIFACT_TTL_MS;
    else process.env.ARTIFACT_TTL_MS = previous;
  }
});
