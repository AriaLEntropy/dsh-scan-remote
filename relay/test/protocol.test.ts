import test from "node:test";
import assert from "node:assert/strict";
import {
  agentFrameSchema,
  compareProtocol,
  keyEnvelopeSchema,
  pairClaimRequestSchema,
  protocolVersionFromHeader,
  rejectOutdatedProtocol,
  sealedEventSchema,
  sealedNotifySchema,
  sealedResultSchema,
  sealedSnapshotSchema,
} from "../src/protocol.js";

test("protocol versions compare numerically per segment", () => {
  assert.equal(compareProtocol("2.10", "2.9"), 1);
  assert.equal(compareProtocol("3.0", "3"), 0);
  assert.equal(compareProtocol("3.9", "3.10"), -1);
  assert.equal(protocolVersionFromHeader(undefined), "2.7");
  assert.equal(protocolVersionFromHeader("3.9"), "3.9");
  assert.equal(protocolVersionFromHeader("latest"), "2.7");
  assert.equal(protocolVersionFromHeader(["3.9"]), "3.9");
});

test("outdated roles get 412 with the minimum version", () => {
  const agent = rejectOutdatedProtocol("agent", "2.7");
  assert.ok(agent);
  assert.equal(agent.status, 412);
  assert.equal(agent.body.minProtocol, "3.0");
  assert.equal(agent.headers["x-min-protocol-version"], "3.0");
  assert.equal(rejectOutdatedProtocol("agent", "3.0"), undefined);

  const client = rejectOutdatedProtocol("client", "3.0");
  assert.ok(client);
  assert.equal(client.body.minProtocol, "3.1");
  assert.equal(rejectOutdatedProtocol("client", "3.1"), undefined);
});

test("key envelopes and claim requests validate shape", () => {
  const envelope = { epk: "a".repeat(43), sealed: "c2VhbGVk" };
  assert.equal(keyEnvelopeSchema.safeParse(envelope).success, true);
  assert.equal(keyEnvelopeSchema.safeParse({ ...envelope, epk: "short" }).success, false);
  assert.equal(pairClaimRequestSchema.safeParse({ code: "123456" }).success, true);
  assert.equal(pairClaimRequestSchema.safeParse({ code: "12345" }).success, false);
  assert.equal(
    pairClaimRequestSchema.safeParse({ code: "123456", keyEnvelope: envelope }).success,
    true,
  );
});

test("sealed snapshots reject malformed nested shapes", () => {
  const snapshot = {
    agents: [{ agentId: "agent_1", online: false, lastSeenAt: "2026-12-09T00:00:00Z", sealed: null }],
    tasks: [],
    projects: [],
    recentResults: [],
    recentMessages: [],
    seq: 0,
    generatedAt: "2026-12-09T00:00:00Z",
  };
  assert.equal(sealedSnapshotSchema.safeParse(snapshot).success, true);
  assert.equal(
    sealedSnapshotSchema.safeParse({ ...snapshot, seq: -1 }).success,
    false,
  );
  assert.equal(
    sealedSnapshotSchema.safeParse({ ...snapshot, agents: [{ agentId: "" }] }).success,
    false,
  );
});

test("sealed results carry exactly one of sealed or error", () => {
  assert.equal(
    sealedResultSchema.safeParse({ commandId: "c1", finishedAt: "t", sealed: "abc" }).success,
    true,
  );
  assert.equal(
    sealedResultSchema.safeParse({ commandId: "c1", finishedAt: "t", error: "expired" }).success,
    true,
  );
  assert.equal(
    sealedResultSchema.safeParse({ commandId: "c1", finishedAt: "t" }).success,
    false,
  );
  assert.equal(
    sealedResultSchema.safeParse({ commandId: "c1", finishedAt: "t", sealed: "abc", error: "x" }).success,
    false,
  );
});

test("approval notifications require requestId", () => {
  const base = {
    taskId: "t1",
    agentId: "a1",
    category: "TASK_APPROVAL",
    sealed: "abc",
  };
  assert.equal(sealedNotifySchema.safeParse(base).success, false);
  assert.equal(sealedNotifySchema.safeParse({ ...base, requestId: "r1" }).success, true);
  assert.equal(
    sealedNotifySchema.safeParse({ ...base, category: "TASK_DONE" }).success,
    true,
  );
});

test("events must carry the payload matching their kind", () => {
  assert.equal(sealedEventSchema.safeParse({ kind: "taskRemoved" }).success, false);
  assert.equal(
    sealedEventSchema.safeParse({ kind: "taskRemoved", taskId: "t1" }).success,
    true,
  );
  assert.equal(
    sealedEventSchema.safeParse({ kind: "taskRemoved", task: {} }).success,
    false,
  );
});

test("agent frames discriminate by type", () => {
  assert.equal(agentFrameSchema.safeParse({ type: "ready" }).success, true);
  assert.equal(
    agentFrameSchema.safeParse({ type: "ready", minClientProtocol: "3.5" }).success,
    true,
  );
  assert.equal(
    agentFrameSchema.safeParse({ type: "ready", minClientProtocol: "v3" }).success,
    false,
  );
  assert.equal(agentFrameSchema.safeParse({ type: "ack", commandIds: [] }).success, false);
  assert.equal(
    agentFrameSchema.safeParse({ type: "ack", commandIds: ["c1"] }).success,
    true,
  );
});
