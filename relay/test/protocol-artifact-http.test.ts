import test from "node:test";
import assert from "node:assert/strict";
import { spawn } from "node:child_process";
import { mkdtemp } from "node:fs/promises";
import { tmpdir } from "node:os";
import { join } from "node:path";

const port = 24000 + Math.floor(Math.random() * 1000);
const base = `http://127.0.0.1:${port}`;
const envelope = { epk: "a".repeat(43), sealed: "c2VhbGVk" };
const AGENT_ARTIFACT = "a".repeat(22);
const CLIENT_ARTIFACT = "b".repeat(22);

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

async function upload(
  path: string,
  bytes: Buffer,
  options: {
    token: string;
    pairId?: string;
    agentId?: string;
    contentType?: string;
  },
) {
  return fetch(`${base}${path}`, {
    method: "PUT",
    headers: {
      authorization: `Bearer ${options.token}`,
      "x-protocol-version": "3.9",
      "content-type": options.contentType ?? "application/octet-stream",
      ...(options.pairId ? { "x-pair-id": options.pairId } : {}),
      ...(options.agentId ? { "x-agent-id": options.agentId } : {}),
    },
    body: bytes,
  });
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

test("artifact upload and download enforce owner, type, size and ttl", async (t) => {
  const dir = await mkdtemp(join(tmpdir(), "dsh-relay-art-"));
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
      ARTIFACT_MAX_BYTES: "1024",
      ARTIFACT_TTL_MS: "300",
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
  const agentId = registered.data.agentId as string;
  const agentToken = registered.data.agentToken as string;
  const pairId = claimed.data.pairId as string;
  const clientToken = claimed.data.clientToken as string;

  const payload = Buffer.from("sealed-image-bytes");
  const created = await upload(`/agent/artifacts/${AGENT_ARTIFACT}`, payload, {
    token: agentToken,
    agentId,
  });
  assert.equal(created.status, 201);
  const createdBody = (await created.json()) as any;
  assert.equal(createdBody.id, AGENT_ARTIFACT);
  assert.equal(createdBody.size, payload.length);

  const wrongType = await upload(`/agent/artifacts/${AGENT_ARTIFACT}`, payload, {
    token: agentToken,
    agentId,
    contentType: "image/png",
  });
  assert.equal(wrongType.status, 415);

  const badId = await upload(`/agent/artifacts/short`, payload, {
    token: agentToken,
    agentId,
  });
  assert.equal(badId.status, 400);

  const tooLarge = await upload(`/agent/artifacts/${AGENT_ARTIFACT}`, Buffer.alloc(2000), {
    token: agentToken,
    agentId,
  });
  assert.equal(tooLarge.status, 413);

  const downloaded = await fetch(`${base}/client/artifacts/${agentId}/${AGENT_ARTIFACT}`, {
    headers: {
      authorization: `Bearer ${clientToken}`,
      "x-pair-id": pairId,
      "x-protocol-version": "3.1",
    },
  });
  assert.equal(downloaded.status, 200);
  assert.equal(downloaded.headers.get("content-type"), "application/octet-stream");
  assert.equal(downloaded.headers.get("x-content-type-options"), "nosniff");
  assert.deepEqual(Buffer.from(await downloaded.arrayBuffer()), payload);

  const clientPayload = Buffer.from("phone-photo");
  const clientUpload = await upload(
    `/client/uploads/${agentId}/${CLIENT_ARTIFACT}`,
    clientPayload,
    { token: clientToken, pairId },
  );
  assert.equal(clientUpload.status, 201);
  const agentRead = await fetch(`${base}/agent/uploads/${CLIENT_ARTIFACT}`, {
    headers: {
      authorization: `Bearer ${agentToken}`,
      "x-agent-id": agentId,
      "x-protocol-version": "3.9",
    },
  });
  assert.equal(agentRead.status, 200);
  assert.deepEqual(Buffer.from(await agentRead.arrayBuffer()), clientPayload);

  await new Promise((resolve) => setTimeout(resolve, 400));
  const expired = await fetch(`${base}/client/artifacts/${agentId}/${AGENT_ARTIFACT}`, {
    headers: {
      authorization: `Bearer ${clientToken}`,
      "x-pair-id": pairId,
      "x-protocol-version": "3.1",
    },
  });
  assert.equal(expired.status, 404);
});
