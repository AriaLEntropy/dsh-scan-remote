import test from "node:test";
import assert from "node:assert/strict";
import { spawn } from "node:child_process";
import { mkdtemp } from "node:fs/promises";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { WebSocket } from "ws";

const port = 23000 + Math.floor(Math.random() * 1000);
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

function messages(ws: WebSocket): () => Promise<any> {
  const items: any[] = [];
  const waiters: Array<(value: any) => void> = [];
  ws.on("message", (data) => {
    const value = JSON.parse(data.toString());
    const waiter = waiters.shift();
    if (waiter) waiter(value);
    else items.push(value);
  });
  return () =>
    items.length
      ? Promise.resolve(items.shift())
      : new Promise((resolve) => waiters.push(resolve));
}

function openClient(
  pairId: string,
  token: string,
  since: number,
  protocol?: string,
): Promise<WebSocket> {
  return new Promise((resolve, reject) => {
    const ws = new WebSocket(`${wsBase}/client/ws?since=${since}`, {
      headers: {
        ...(protocol ? { "x-protocol-version": protocol } : {}),
        "x-pair-id": pairId,
        authorization: `Bearer ${token}`,
      },
    });
    ws.once("open", () => resolve(ws));
    ws.once("error", reject);
  });
}

function openAgent(agentId: string, token: string): Promise<WebSocket> {
  return new Promise((resolve, reject) => {
    const ws = new WebSocket(`${wsBase}/agent/ws`, {
      headers: {
        "x-protocol-version": "3.9",
        "x-agent-id": agentId,
        authorization: `Bearer ${token}`,
      },
    });
    ws.once("open", () => resolve(ws));
    ws.once("error", reject);
  });
}

function task(agentId: string, id: string, sealed = "dGFzaw") {
  return { id, agentId, updatedAt: "2026-12-09T00:00:00Z", sealed };
}

function snapshot(agentId: string, tasks: any[]) {
  return {
    agents: [
      {
        agentId,
        online: true,
        lastSeenAt: "2026-12-09T00:00:00Z",
        sealed: "c2VhbGVk",
      },
    ],
    tasks,
    projects: [],
    recentResults: [],
    recentMessages: [],
    seq: 0,
    generatedAt: "2026-12-09T00:00:00Z",
  };
}

test("client ws pushes snapshots, changed beyond 512KiB and enforces auth", async (t) => {
  const dir = await mkdtemp(join(tmpdir(), "dsh-relay-cws-"));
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
  const pairId = claimed.data.pairId as string;
  const clientToken = claimed.data.clientToken as string;
  const agentId = registered.data.agentId as string;

  await assert.rejects(
    openClient(pairId, "wrong", -1, "3.1"),
    /401/,
  );
  await assert.rejects(
    openClient(pairId, clientToken, -1),
    /412/,
  );

  const agent = await openAgent(agentId, registered.data.agentToken);
  t.after(() => agent.close());
  const agentMessages = messages(agent);
  agent.send(JSON.stringify({ type: "ready" }));
  await agentMessages();

  const client = await openClient(pairId, clientToken, -1, "3.1");
  t.after(() => client.close());
  const clientMessages = messages(client);
  const first = await clientMessages();
  assert.equal(first.type, "snapshot");
  assert.equal(first.snapshot.agents[0].online, true);

  agent.send(
    JSON.stringify({
      type: "event",
      event: { kind: "snapshot", snapshot: snapshot(agentId, [task(agentId, "t1")]) },
    }),
  );
  const updated = await clientMessages();
  assert.equal(updated.type, "snapshot");
  assert.equal(updated.snapshot.tasks[0].id, "t1");

  const bigTasks = Array.from({ length: 400 }, (_, index) =>
    task(agentId, `big${index}`, "A".repeat(1500)),
  );
  agent.send(
    JSON.stringify({
      type: "event",
      event: { kind: "snapshot", snapshot: snapshot(agentId, bigTasks) },
    }),
  );
  let changed: any;
  for (let index = 0; index < 20; index += 1) {
    const frame = await clientMessages();
    if (frame.type === "changed") {
      changed = frame;
      break;
    }
  }
  assert.ok(changed);
  assert.ok(changed.seq > updated.snapshot.seq);

  const stale = await openClient(pairId, clientToken, updated.snapshot.seq, "3.1");
  t.after(() => stale.close());
  const staleFirst = await messages(stale)();
  assert.equal(staleFirst.type, "changed");
  assert.ok(staleFirst.seq > updated.snapshot.seq);

  const full = await request("/client/snapshot?since=-1", {
    protocol: "3.1",
    pairId,
    token: clientToken,
  });
  assert.equal(full.data.tasks.length, 400);
  assert.equal(full.data.tasks[0].id, "big0");
});
