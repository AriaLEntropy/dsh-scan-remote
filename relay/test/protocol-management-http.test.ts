import test from "node:test";
import assert from "node:assert/strict";
import { spawn } from "node:child_process";
import { mkdtemp } from "node:fs/promises";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { WebSocket } from "ws";

const envelope = { epk: "a".repeat(43), sealed: "c2VhbGVk" };

async function startRelay(port: number, dir: string) {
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
  const base = `http://127.0.0.1:${port}`;
  for (let index = 0; index < 50; index += 1) {
    try {
      if ((await fetch(`${base}/health`)).ok) return { child, base };
    } catch {}
    await new Promise((resolve) => setTimeout(resolve, 100));
  }
  child.kill("SIGTERM");
  throw new Error("relay did not start");
}

async function request(
  base: string,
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
  base: string,
  pairId: string,
  token: string,
  protocol: string,
): Promise<{ ws: WebSocket; take: () => Promise<any> }> {
  return new Promise((resolve, reject) => {
    const ws = new WebSocket(`${base.replace("http", "ws")}/client/ws?since=-1`, {
      headers: {
        "x-protocol-version": protocol,
        "x-pair-id": pairId,
        authorization: `Bearer ${token}`,
      },
    });
    const take = messages(ws);
    ws.once("open", () => resolve({ ws, take }));
    ws.once("error", reject);
  });
}

function openAgent(base: string, agentId: string, token: string): Promise<WebSocket> {
  return new Promise((resolve, reject) => {
    const ws = new WebSocket(`${base.replace("http", "ws")}/agent/ws`, {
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

function closed(ws: WebSocket): Promise<number> {
  return new Promise((resolve) => ws.once("close", (code) => resolve(code)));
}

test("client and agent removal close sockets, last client is protected, revoke clears", async (t) => {
  const dir = await mkdtemp(join(tmpdir(), "dsh-relay-mgmt-"));
  const { child, base } = await startRelay(26000 + Math.floor(Math.random() * 500), dir);
  t.after(async () => {
    child.kill("SIGTERM");
    await new Promise((resolve) => child.once("exit", resolve));
  });

  const registered = await request(base, "/agent/register", { method: "POST", protocol: "3.9" });
  const claimed = await request(base, "/pair/claim", {
    method: "POST",
    protocol: "3.9",
    body: { code: registered.data.code, keyEnvelope: envelope, sealedName: "cDE" },
  });
  const pairId = claimed.data.pairId as string;
  const tokenA = claimed.data.clientToken as string;
  const invite = await request(base, "/agent/invite", {
    method: "POST",
    protocol: "3.9",
    agentId: registered.data.agentId,
    token: registered.data.agentToken,
  });
  const joined = await request(base, "/pair/claim", {
    method: "POST",
    protocol: "3.9",
    body: { code: invite.data.code, sealedName: "cDI" },
  });
  const tokenB = joined.data.clientToken as string;

  const clientA = await openClient(base, pairId, tokenA, "3.1");
  const clientB = await openClient(base, pairId, tokenB, "3.1");
  const wsA = clientA.ws;
  const wsB = clientB.ws;
  t.after(() => wsA.close());
  t.after(() => wsB.close());
  await clientA.take();
  await clientB.take();

  const list = await request(base, "/pair/clients", {
    protocol: "3.1",
    pairId,
    token: tokenA,
  });
  assert.equal(list.data.clients.length, 2);
  const current = list.data.clients.find((item: any) => item.current);
  assert.ok(current);

  const removedB = await request(base, `/pair/clients/${list.data.clients.find((item: any) => !item.current).id}`, {
    method: "DELETE",
    protocol: "3.1",
    pairId,
    token: tokenA,
  });
  assert.equal(removedB.response.status, 204);
  assert.equal(await closed(wsB), 4001);

  const agents = await request(base, "/agent/devices", {
    protocol: "3.9",
    agentId: registered.data.agentId,
    token: registered.data.agentToken,
  });
  assert.equal(agents.response.status, 200);
  assert.equal(agents.data.clients.length, 1);

  const agent = await openAgent(base, registered.data.agentId, registered.data.agentToken);
  const take = messages(agent);
  agent.send(JSON.stringify({ type: "ready" }));
  await take();

  const removedAgent = await request(base, `/pair/agents/${registered.data.agentId}`, {
    method: "DELETE",
    protocol: "3.1",
    pairId,
    token: tokenA,
  });
  assert.equal(removedAgent.response.status, 204);
  assert.equal(await closed(agent), 4001);

  const lastClient = await request(base, `/pair/clients/${list.data.clients.find((item: any) => item.current).id}`, {
    method: "DELETE",
    protocol: "3.1",
    pairId,
    token: tokenA,
  });
  assert.equal(lastClient.response.status, 409);

  const revoked = await request(base, "/pair/revoke", {
    method: "POST",
    protocol: "3.1",
    pairId,
    token: tokenA,
  });
  assert.equal(revoked.response.status, 204);
  assert.equal(await closed(wsA), 4001);

  const afterRevoke = await request(base, "/client/snapshot?since=-1", {
    protocol: "3.1",
    pairId,
    token: tokenA,
  });
  assert.equal(afterRevoke.response.status, 401);
});

test("group minimum protocol closes old client sockets with 4002 and returns 412", async (t) => {
  const dir = await mkdtemp(join(tmpdir(), "dsh-relay-min-"));
  const { child, base } = await startRelay(26500 + Math.floor(Math.random() * 400), dir);
  t.after(async () => {
    child.kill("SIGTERM");
    await new Promise((resolve) => child.once("exit", resolve));
  });

  const registered = await request(base, "/agent/register", { method: "POST", protocol: "3.9" });
  const claimed = await request(base, "/pair/claim", {
    method: "POST",
    protocol: "3.9",
    body: { code: registered.data.code, keyEnvelope: envelope, sealedName: "cDE" },
  });
  const pairId = claimed.data.pairId as string;
  const token = claimed.data.clientToken as string;

  const client = await openClient(base, pairId, token, "3.1");
  await client.take();

  const agent = await openAgent(base, registered.data.agentId, registered.data.agentToken);
  const take = messages(agent);
  agent.send(JSON.stringify({ type: "ready", minClientProtocol: "3.6" }));
  assert.equal((await take()).type, "hello");
  assert.equal(await closed(client.ws), 4002);

  const oldSnapshot = await request(base, "/client/snapshot?since=-1", {
    protocol: "3.1",
    pairId,
    token,
  });
  assert.equal(oldSnapshot.response.status, 412);
  assert.equal(oldSnapshot.data.minProtocol, "3.6");

  const newSnapshot = await request(base, "/client/snapshot?since=-1", {
    protocol: "3.6",
    pairId,
    token,
  });
  assert.equal(newSnapshot.response.status, 200);
});
