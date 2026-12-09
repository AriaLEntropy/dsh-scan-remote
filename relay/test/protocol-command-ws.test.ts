import test from "node:test";
import assert from "node:assert/strict";
import { spawn } from "node:child_process";
import { mkdtemp } from "node:fs/promises";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { WebSocket } from "ws";

const port = 22000 + Math.floor(Math.random() * 1000);
const base = `http://127.0.0.1:${port}`;
const wsBase = `ws://127.0.0.1:${port}`;
const envelope = { epk: "a".repeat(43), sealed: "c2VhbGVk" };
const agentIdPlaceholder = "agent_other";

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

function closed(ws: WebSocket): Promise<number> {
  return new Promise((resolve) => ws.once("close", (code) => resolve(code)));
}

test("commands queue offline, deliver after ready, ack, and expire", async (t) => {
  const dir = await mkdtemp(join(tmpdir(), "dsh-relay-cmd-"));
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
      COMMAND_QUEUE_MAX: "1",
      COMMAND_TTL_MS: "400",
      COMMAND_EXPIRY_INTERVAL_MS: "100",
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
  const client = {
    protocol: "3.1",
    pairId: claimed.data.pairId,
    token: claimed.data.clientToken,
  };
  const command = (id: string, agentId = registered.data.agentId) => ({
    id,
    agentId,
    createdAt: "2026-12-09T00:00:00Z",
    sealed: "Y21k",
  });

  const offline = await request("/client/commands", {
    method: "POST",
    ...client,
    body: command("c1"),
  });
  assert.equal(offline.response.status, 202);
  assert.equal(offline.data.delivered, false);

  const full = await request("/client/commands", {
    method: "POST",
    ...client,
    body: command("c2"),
  });
  assert.equal(full.response.status, 503);
  assert.equal(full.data.error, "queue_full");

  const agent = await openAgent(registered.data.agentId, registered.data.agentToken);
  t.after(() => agent.close());
  const take = messages(agent);
  agent.send(JSON.stringify({ type: "ready" }));
  const hello = await take();
  assert.equal(hello.type, "hello");
  const queued = await take();
  assert.equal(queued.type, "command");
  assert.equal(queued.command.id, "c1");
  agent.send(JSON.stringify({ type: "ack", commandIds: ["c1"] }));

  const online = await request("/client/commands", {
    method: "POST",
    ...client,
    body: command("c3"),
  });
  assert.equal(online.response.status, 202);
  assert.equal(online.data.delivered, true);
  const live = await take();
  assert.equal(live.command.id, "c3");
  agent.send(JSON.stringify({ type: "ack", commandIds: ["c3"] }));

  const wrongAgent = await request("/client/commands", {
    method: "POST",
    ...client,
    body: command("c4", agentIdPlaceholder),
  });
  assert.equal(wrongAgent.response.status, 404);

  const oversize = await request("/client/commands", {
    method: "POST",
    ...client,
    body: { ...command("c5"), sealed: "x".repeat(20_000) },
  });
  assert.equal(oversize.response.status, 413);

  agent.close();
  await closed(agent);

  const offlineAgain = await request("/client/commands", {
    method: "POST",
    ...client,
    body: command("c6"),
  });
  assert.equal(offlineAgain.response.status, 202);
  assert.equal(offlineAgain.data.delivered, false);

  let expired: any;
  for (let index = 0; index < 30; index += 1) {
    const snapshot = await request("/client/snapshot?since=-1", client);
    expired = snapshot.data.recentResults.find((result: any) => result.commandId === "c6");
    if (expired) break;
    await new Promise((resolve) => setTimeout(resolve, 100));
  }
  assert.ok(expired);
  assert.equal(expired.error, "expired");
});
