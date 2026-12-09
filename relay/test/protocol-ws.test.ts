import test from "node:test";
import assert from "node:assert/strict";
import { spawn } from "node:child_process";
import { randomBytes } from "node:crypto";
import { mkdtemp } from "node:fs/promises";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { WebSocket } from "ws";

const port = 21000 + Math.floor(Math.random() * 1000);
const base = `http://127.0.0.1:${port}`;
const wsBase = `ws://127.0.0.1:${port}`;
const envelope = { epk: "a".repeat(43), sealed: "c2VhbGVk" };

async function request(
  path: string,
  options: {
    method?: string;
    body?: unknown;
    token?: string;
    pairId?: string;
    agentId?: string;
    protocol?: string;
  } = {},
) {
  const response = await fetch(`${base}${path}`, {
    method: options.method ?? "GET",
    headers: {
      ...(options.body ? { "content-type": "application/json" } : {}),
      ...(options.token ? { authorization: `Bearer ${options.token}` } : {}),
      ...(options.pairId ? { "x-pair-id": options.pairId } : {}),
      ...(options.agentId ? { "x-agent-id": options.agentId } : {}),
      ...(options.protocol ? { "x-protocol-version": options.protocol } : {}),
    },
    body: options.body ? JSON.stringify(options.body) : undefined,
  });
  const text = await response.text();
  return { response, data: (text ? JSON.parse(text) : {}) as any };
}

async function waitForRelay() {
  for (let index = 0; index < 50; index += 1) {
    try {
      if ((await fetch(`${base}/health`)).ok) return;
    } catch {}
    await new Promise((resolve) => setTimeout(resolve, 100));
  }
  throw new Error("relay did not start");
}

function openAgent(agentId: string, token: string, protocol?: string): Promise<WebSocket> {
  return new Promise((resolve, reject) => {
    const ws = new WebSocket(`${wsBase}/agent/ws`, {
      headers: {
        ...(protocol ? { "x-protocol-version": protocol } : {}),
        "x-agent-id": agentId,
        authorization: `Bearer ${token}`,
      },
    });
    ws.once("open", () => resolve(ws));
    ws.once("error", reject);
  });
}

function next(ws: WebSocket): Promise<any> {
  return new Promise((resolve) => ws.once("message", (data) => resolve(JSON.parse(data.toString()))));
}

function closed(ws: WebSocket): Promise<number> {
  return new Promise((resolve) => ws.once("close", (code) => resolve(code)));
}

test("agent ws sends hello, stores snapshots and wakes client long-poll", async (t) => {
  const dir = await mkdtemp(join(tmpdir(), "dsh-relay-ws-"));
  const child = spawn(process.execPath, ["dist/server.js"], {
    cwd: process.cwd(),
    env: {
      ...process.env,
      NODE_ENV: "test",
      PORT: String(port),
      HOST: "127.0.0.1",
      DATABASE_PATH: join(dir, "relay.sqlite"),
      JWT_SECRET: "test-secret-value-at-least-32-bytes",
      ALLOW_LEGACY_WEB_PROXY: "0",
      SNAPSHOT_WAIT_MS: "800",
    },
    stdio: ["ignore", "pipe", "pipe"],
  });
  t.after(() => child.kill("SIGTERM"));
  await waitForRelay();

  const registered = await request("/agent/register", { method: "POST", protocol: "3.9" });
  const claimed = await request("/pair/claim", {
    method: "POST",
    protocol: "3.9",
    body: { code: registered.data.code, keyEnvelope: envelope, sealedName: "cGhvbmU" },
  });
  assert.equal(claimed.response.status, 201);

  const outdatedClient = await request("/client/snapshot?since=-1", {
    pairId: claimed.data.pairId,
    token: claimed.data.clientToken,
  });
  assert.equal(outdatedClient.response.status, 412);

  const empty = await request("/client/snapshot?since=-1", {
    protocol: "3.1",
    pairId: claimed.data.pairId,
    token: claimed.data.clientToken,
  });
  assert.equal(empty.response.status, 200);
  assert.equal(empty.data.seq, 0);
  assert.equal(empty.data.agents[0].online, false);

  const agent = await openAgent(registered.data.agentId, registered.data.agentToken, "3.9");
  t.after(() => agent.close());
  agent.send(JSON.stringify({ type: "ready" }));
  const hello = await next(agent);
  assert.equal(hello.type, "hello");
  assert.equal(hello.pairId, claimed.data.pairId);
  assert.deepEqual(hello.keyEnvelope, envelope);

  const online = await request("/client/snapshot?since=-1", {
    protocol: "3.1",
    pairId: claimed.data.pairId,
    token: claimed.data.clientToken,
  });
  assert.equal(online.data.agents[0].online, true);
  const seq = online.data.seq;

  const snapshot = {
    agents: [
      {
        agentId: registered.data.agentId,
        online: true,
        lastSeenAt: "2026-12-09T00:00:00Z",
        sealed: "c2VhbGVk",
      },
    ],
    tasks: [
      {
        id: "t1",
        agentId: registered.data.agentId,
        updatedAt: "2026-12-09T00:00:00Z",
        sealed: "dGFzaw",
      },
    ],
    projects: [],
    recentResults: [],
    recentMessages: [],
    seq: 0,
    generatedAt: "2026-12-09T00:00:00Z",
  };
  agent.send(JSON.stringify({ type: "event", event: { kind: "snapshot", snapshot } }));

  let baseSeq = seq;
  for (let index = 0; index < 20; index += 1) {
    const current = await request("/client/snapshot?since=-1", {
      protocol: "3.1",
      pairId: claimed.data.pairId,
      token: claimed.data.clientToken,
    });
    if (current.data.tasks.length > 0) {
      baseSeq = current.data.seq;
      break;
    }
    await new Promise((resolve) => setTimeout(resolve, 50));
  }
  assert.ok(baseSeq > seq);

  const poll = request(`/client/snapshot?since=${baseSeq}`, {
    protocol: "3.1",
    pairId: claimed.data.pairId,
    token: claimed.data.clientToken,
  });
  await new Promise((resolve) => setTimeout(resolve, 100));
  agent.send(
    JSON.stringify({
      type: "event",
      event: {
        kind: "taskUpdated",
        task: {
          id: "t1",
          agentId: registered.data.agentId,
          updatedAt: "2026-12-09T01:00:00Z",
          sealed: "dGFzazI",
        },
      },
    }),
  );
  const polled = await poll;
  assert.equal(polled.response.status, 200);
  assert.ok(polled.data.seq > seq);
  assert.equal(polled.data.tasks[0].sealed, "dGFzazI");

  const stale = await request(`/client/snapshot?since=${polled.data.seq}`, {
    protocol: "3.1",
    pairId: claimed.data.pairId,
    token: claimed.data.clientToken,
  });
  assert.equal(stale.response.status, 304);

  const second = await openAgent(registered.data.agentId, registered.data.agentToken, "3.9");
  t.after(() => second.close());
  assert.equal(await closed(agent), 4000);

  const unclaimed = await request("/agent/register", { method: "POST", protocol: "3.9" });
  await assert.rejects(
    openAgent(unclaimed.data.agentId, unclaimed.data.agentToken, "3.9"),
    /409/,
  );
  await assert.rejects(
    openAgent(unclaimed.data.agentId, randomBytes(16).toString("base64url"), "3.9"),
    /401|409/,
  );
});
