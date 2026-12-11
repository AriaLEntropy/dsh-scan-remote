import test from "node:test";
import assert from "node:assert/strict";
import { spawn } from "node:child_process";
import { mkdtemp, readFile, rm } from "node:fs/promises";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { WebSocket } from "ws";
import { createStandInDriver, pushCopy } from "../src/push.js";

const port = 25000 + Math.floor(Math.random() * 1000);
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

async function pushedLines(file: string): Promise<any[]> {
  try {
    const text = await readFile(file, "utf8");
    return text.split("\n").filter(Boolean).map((line) => JSON.parse(line));
  } catch {
    return [];
  }
}

async function waitForLines(file: string, count: number): Promise<any[]> {
  for (let index = 0; index < 30; index += 1) {
    const lines = await pushedLines(file);
    if (lines.length >= count) return lines;
    await new Promise((resolve) => setTimeout(resolve, 100));
  }
  return pushedLines(file);
}

test("devices register, notify pushes fixed copy once, and removal stops it", async (t) => {
  const dir = await mkdtemp(join(tmpdir(), "dsh-relay-push-"));
  const pushFile = join(dir, "push.jsonl");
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
      PUSH_STANDIN_FILE: pushFile,
    },
    stdio: ["ignore", "pipe", "pipe"],
  });
  t.after(async () => {
    child.kill("SIGTERM");
    await new Promise((resolve) => child.once("exit", resolve));
    await rm(dir, { recursive: true, force: true });
  });
  await waitForRelay();

  const registered = await request("/agent/register", { method: "POST", protocol: "3.9" });
  const claimed = await request("/pair/claim", {
    method: "POST",
    protocol: "3.9",
    body: { code: registered.data.code, keyEnvelope: envelope, sealedName: "cGhvbmU" },
  });
  const agentId = registered.data.agentId as string;
  const pairId = claimed.data.pairId as string;
  const clientToken = claimed.data.clientToken as string;
  const auth = { protocol: "3.1", pairId, token: clientToken };

  const device = (token: string, platform = "android") => ({
    token,
    platform,
    environment: "production",
    sealedName: "cGhvbmU",
  });
  assert.equal(
    (await request("/client/devices", { method: "POST", ...auth, body: device("tokA") })).response
      .status,
    204,
  );
  assert.equal(
    (await request("/client/devices", {
      method: "POST",
      ...auth,
      body: device("tokB", "ios"),
    })).response.status,
    204,
  );
  assert.equal(
    (await request("/client/devices", {
      method: "POST",
      ...auth,
      body: { ...device("tokC"), platform: "desktop" },
    })).response.status,
    400,
  );
  for (let index = 3; index <= 10; index += 1) {
    assert.equal(
      (await request("/client/devices", {
        method: "POST",
        ...auth,
        body: device(`tok${index}`),
      })).response.status,
      204,
    );
  }
  assert.equal(
    (await request("/client/devices", { method: "POST", ...auth, body: device("tok11") })).response
      .status,
    409,
  );

  const agent = await openAgent(agentId, registered.data.agentToken);
  t.after(() => agent.close());
  const take = messages(agent);
  agent.send(JSON.stringify({ type: "ready" }));
  await take();

  const notify = (taskId: string, category = "TASK_DONE", requestId?: string) => ({
    type: "event",
    event: {
      kind: "notify",
      notify: {
        taskId,
        agentId,
        category,
        ...(requestId ? { requestId } : {}),
        sealed: "bm90aWZ5",
      },
    },
  });

  agent.send(JSON.stringify(notify("t1")));
  let lines = await waitForLines(pushFile, 10);
  assert.equal(lines.length, 10);
  const first = lines[0];
  assert.equal(first.title, "任务完成了");
  assert.equal(first.data.taskId, "t1");
  assert.equal(first.data.sealed, "bm90aWZ5");

  agent.send(JSON.stringify(notify("t1")));
  await new Promise((resolve) => setTimeout(resolve, 300));
  assert.equal((await pushedLines(pushFile)).length, 10);

  // 审批通知缺 requestId：schema 拒收，不推送
  agent.send(
    JSON.stringify({
      type: "event",
      event: {
        kind: "notify",
        notify: {
          taskId: "t2",
          agentId,
          category: "TASK_APPROVAL",
          sealed: "bm90aWZ5",
        },
      },
    }),
  );
  await new Promise((resolve) => setTimeout(resolve, 300));
  assert.equal((await pushedLines(pushFile)).length, 10);

  // 移除一台设备后只推剩下的
  for (let index = 3; index <= 10; index += 1) {
    await request(`/client/devices/tok${index}`, { method: "DELETE", ...auth });
  }
  await request(`/client/devices/tokB`, { method: "DELETE", ...auth });
  agent.send(JSON.stringify(notify("t3", "TASK_INPUT")));
  lines = await waitForLines(pushFile, 11);
  assert.equal(lines.length, 11);
  assert.equal(lines[10].token, "tokA");
  assert.equal(lines[10].title, "有任务在等你回复");
});

test("stand-in driver reports invalid tokens and keeps fixed copy", async () => {
  const driver = createStandInDriver();
  const copy = pushCopy("TASK_APPROVAL");
  assert.equal(copy.title, "有任务在等你审批");
  const base = {
    platform: "android",
    environment: "production",
    title: copy.title,
    body: copy.body,
    data: { taskId: "t1", agentId: "a1", category: "TASK_APPROVAL" as const, requestId: "r1", sealed: "cw" },
  };
  assert.equal(await driver.send({ ...base, token: "tok" }), "ok");
  assert.equal(await driver.send({ ...base, token: "invalid:tok" }), "invalid-token");
});
