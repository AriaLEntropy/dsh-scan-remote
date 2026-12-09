import test from "node:test";
import assert from "node:assert/strict";
import { spawn } from "node:child_process";
import { randomBytes } from "node:crypto";
import { mkdtemp } from "node:fs/promises";
import { tmpdir } from "node:os";
import { join } from "node:path";

const port = 20000 + Math.floor(Math.random() * 1000);
const base = `http://127.0.0.1:${port}`;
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
  return { response, data: (await response.json()) as any };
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

test("protocol pairing: register, claim, invite, add computer", async (t) => {
  const dir = await mkdtemp(join(tmpdir(), "dsh-relay-protocol-"));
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

  const health = await fetch(`${base}/health`);
  assert.equal(health.status, 200);
  assert.equal(health.headers.get("x-protocol-version"), "3.9");

  const outdated = await request("/agent/register", { method: "POST" });
  assert.equal(outdated.response.status, 412);
  assert.equal(outdated.data.minProtocol, "3.0");
  assert.equal(outdated.response.headers.get("x-min-protocol-version"), "3.0");

  const registered = await request("/agent/register", {
    method: "POST",
    protocol: "3.9",
  });
  assert.equal(registered.response.status, 201);
  assert.match(registered.data.code, /^\d{6}$/);
  assert.match(registered.data.agentId, /^agent_/);

  const badClaim = await request("/pair/claim", {
    method: "POST",
    protocol: "3.9",
    body: { code: registered.data.code },
  });
  assert.equal(badClaim.response.status, 400);

  const claimed = await request("/pair/claim", {
    method: "POST",
    protocol: "3.9",
    body: { code: registered.data.code, keyEnvelope: envelope, sealedName: "cGhvbmU" },
  });
  assert.equal(claimed.response.status, 201);
  assert.match(claimed.data.pairId, /^pair_/);
  assert.match(claimed.data.clientToken, /^[A-Za-z0-9_-]{43}$/);
  assert.equal(claimed.data.agents.length, 1);

  const replay = await request("/pair/claim", {
    method: "POST",
    protocol: "3.9",
    body: { code: registered.data.code, keyEnvelope: envelope },
  });
  assert.equal(replay.response.status, 404);

  const invite = await request("/agent/invite", {
    method: "POST",
    protocol: "3.9",
    agentId: registered.data.agentId,
    token: registered.data.agentToken,
  });
  assert.equal(invite.response.status, 201);
  const joined = await request("/pair/claim", {
    method: "POST",
    protocol: "3.9",
    body: { code: invite.data.code, sealedName: "cGhvbmUy" },
  });
  assert.equal(joined.response.status, 201);
  assert.equal(joined.data.pairId, claimed.data.pairId);
  assert.notEqual(joined.data.clientToken, claimed.data.clientToken);

  const second = await request("/agent/register", {
    method: "POST",
    protocol: "3.9",
  });
  const added = await request("/pair/agents", {
    method: "POST",
    protocol: "3.9",
    pairId: claimed.data.pairId,
    token: claimed.data.clientToken,
    body: { code: second.data.code, keyEnvelope: envelope },
  });
  assert.equal(added.response.status, 201);
  assert.equal(added.data.agent.agentId, second.data.agentId);

  const unauthorized = await request("/pair/agents", {
    method: "POST",
    protocol: "3.9",
    pairId: claimed.data.pairId,
    token: randomBytes(32).toString("base64url"),
    body: { code: second.data.code, keyEnvelope: envelope },
  });
  assert.equal(unauthorized.response.status, 401);
});
