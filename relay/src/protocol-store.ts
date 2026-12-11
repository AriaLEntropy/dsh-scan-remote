/**
 * 协议 3.x 的配对与凭据存储，和隧道时期的 hosts / client_tokens 分开
 *
 * 只存 token 哈希；配对码 6 位、5 分钟、一次性
 */
import type Database from "better-sqlite3";
import { createHash, randomBytes, timingSafeEqual } from "node:crypto";
import type { SealedCommand, SealedEvent, SealedSnapshot } from "./protocol.js";

export const CODE_TTL_MS = 5 * 60_000;
export const COMMAND_TTL_MS = 10 * 60_000;
export const MAX_COMMANDS_PER_AGENT = 50;
export const ARTIFACT_TTL_MS = 7 * 24 * 60 * 60 * 1000;
export const ARTIFACT_MAX_BYTES = 10 * 1024 * 1024;
export const ARTIFACT_ID_PATTERN = /^[A-Za-z0-9_-]{22}$/;

export function artifactTtlMs(): number {
  const value = Number(process.env.ARTIFACT_TTL_MS);
  return Number.isSafeInteger(value) && value > 0 ? value : ARTIFACT_TTL_MS;
}

export function artifactMaxBytes(): number {
  const value = Number(process.env.ARTIFACT_MAX_BYTES);
  return Number.isSafeInteger(value) && value > 0 ? value : ARTIFACT_MAX_BYTES;
}

function commandTtlMs(): number {
  const value = Number(process.env.COMMAND_TTL_MS);
  return Number.isSafeInteger(value) && value > 0 ? value : COMMAND_TTL_MS;
}

function maxCommandsPerAgent(): number {
  const value = Number(process.env.COMMAND_QUEUE_MAX);
  return Number.isSafeInteger(value) && value > 0 ? value : MAX_COMMANDS_PER_AGENT;
}
export const MAX_PHONES_PER_PAIR = 10;
export const MAX_AGENTS_PER_PAIR = 10;

export type SealedAgentView = {
  agentId: string;
  online: boolean;
  lastSeenAt: string;
  sealed: null;
};

export type ProtocolStoreError =
  | "not_found"
  | "expired"
  | "consumed"
  | "phone_limit"
  | "agent_limit"
  | "not_claimed"
  | "invalid";

export type ClientView = {
  id: string;
  sealedName?: string;
  addedAt: number;
};

export type AgentView = {
  agentId: string;
  online: boolean;
  lastSeenAt: number | null;
  minClientProtocol?: string;
};

export type DeviceRow = {
  token: string;
  pairId: string;
  clientId: string;
  platform: string;
  environment: string;
  sealedName?: string;
  createdAt: number;
};

export type DeviceRegistration = {
  token: string;
  platform: "ios" | "watchos" | "android" | "harmony";
  environment: "sandbox" | "production";
  sealedName: string;
};

export type ArtifactRow = {
  artifactId: string;
  pairId: string;
  agentId: string;
  uploader: "agent" | "client";
  bytes: Buffer;
  size: number;
  expiresAt: number;
};

export type PutArtifactResult =
  | { ok: true; size: number; expiresAt: number }
  | { ok: false; error: "conflict" | "not_found" };

export type EnqueueResult =
  | { ok: true }
  | { ok: false; error: "not_found" | "queue_full" };

export type ClaimResult =
  | {
      ok: true;
      pairId: string;
      clientToken: string;
      agents: SealedAgentView[];
    }
  | { ok: false; error: ProtocolStoreError };

export type InviteResult =
  | { ok: true; code: string; expiresAt: number }
  | { ok: false; error: ProtocolStoreError };

export type AddAgentResult =
  | { ok: true; agent: SealedAgentView }
  | { ok: false; error: ProtocolStoreError };

function sha256(value: string): string {
  return createHash("sha256").update(value).digest("hex");
}

function randomId(prefix: string): string {
  return `${prefix}_${randomBytes(18).toString("base64url")}`;
}

function randomToken(): string {
  return randomBytes(32).toString("base64url");
}

function codeFromNumber(): string {
  return String(100000 + (randomBytes(4).readUInt32BE(0) % 900000));
}

function compareProtocolValues(left: string, right: string): number {
  const a = left.split(".").map((part) => (/^\d+$/.test(part) ? Number(part) : 0));
  const b = right.split(".").map((part) => (/^\d+$/.test(part) ? Number(part) : 0));
  for (let index = 0; index < Math.max(a.length, b.length); index += 1) {
    const difference = (a[index] ?? 0) - (b[index] ?? 0);
    if (difference) return difference;
  }
  return 0;
}

function sameHash(left: string, right: string): boolean {
  const a = Buffer.from(left, "hex");
  const b = Buffer.from(right, "hex");
  return a.length === b.length && timingSafeEqual(a, b);
}

export class ProtocolStore {
  constructor(private readonly db: Database.Database) {
    this.db.exec(`
      CREATE TABLE IF NOT EXISTS protocol_pairs (
        id TEXT PRIMARY KEY,
        created_at INTEGER NOT NULL,
        last_active_at INTEGER NOT NULL,
        revoked_at INTEGER
      );
      CREATE TABLE IF NOT EXISTS protocol_agents (
        id TEXT PRIMARY KEY,
        pair_id TEXT,
        token_hash TEXT NOT NULL,
        sealed_name TEXT,
        key_envelope TEXT,
        min_client_protocol TEXT,
        online INTEGER NOT NULL DEFAULT 0,
        last_seen_at INTEGER,
        created_at INTEGER NOT NULL,
        removed_at INTEGER
      );
      CREATE TABLE IF NOT EXISTS protocol_codes (
        code_hash TEXT PRIMARY KEY,
        agent_id TEXT NOT NULL,
        kind TEXT NOT NULL,
        expires_at INTEGER NOT NULL,
        used_at INTEGER,
        created_at INTEGER NOT NULL
      );
      CREATE TABLE IF NOT EXISTS protocol_clients (
        id TEXT PRIMARY KEY,
        pair_id TEXT NOT NULL,
        token_hash TEXT NOT NULL,
        sealed_name TEXT,
        added_at INTEGER NOT NULL,
        revoked_at INTEGER
      );
      CREATE INDEX IF NOT EXISTS protocol_agents_pair ON protocol_agents(pair_id);
      CREATE INDEX IF NOT EXISTS protocol_clients_pair ON protocol_clients(pair_id);
      CREATE TABLE IF NOT EXISTS protocol_snapshots (
        agent_id TEXT PRIMARY KEY,
        pair_id TEXT NOT NULL,
        snapshot_json TEXT NOT NULL,
        updated_at INTEGER NOT NULL
      );
      CREATE INDEX IF NOT EXISTS protocol_snapshots_pair ON protocol_snapshots(pair_id);
      CREATE TABLE IF NOT EXISTS protocol_commands (
        row_id INTEGER PRIMARY KEY AUTOINCREMENT,
        command_id TEXT NOT NULL,
        pair_id TEXT NOT NULL,
        agent_id TEXT NOT NULL,
        command_json TEXT NOT NULL,
        created_at INTEGER NOT NULL,
        delivered_at INTEGER,
        expires_at INTEGER NOT NULL
      );
      CREATE INDEX IF NOT EXISTS protocol_commands_agent ON protocol_commands(agent_id, created_at);
      CREATE TABLE IF NOT EXISTS protocol_artifacts (
        artifact_id TEXT PRIMARY KEY,
        pair_id TEXT NOT NULL,
        agent_id TEXT NOT NULL,
        uploader TEXT NOT NULL,
        bytes BLOB NOT NULL,
        size INTEGER NOT NULL,
        created_at INTEGER NOT NULL,
        expires_at INTEGER NOT NULL
      );
      CREATE INDEX IF NOT EXISTS protocol_artifacts_pair ON protocol_artifacts(pair_id);
      CREATE TABLE IF NOT EXISTS protocol_devices (
        token TEXT PRIMARY KEY,
        pair_id TEXT NOT NULL,
        client_id TEXT NOT NULL,
        platform TEXT NOT NULL,
        environment TEXT NOT NULL,
        sealed_name TEXT,
        created_at INTEGER NOT NULL
      );
      CREATE INDEX IF NOT EXISTS protocol_devices_pair ON protocol_devices(pair_id);
    `);
    this.ensureSeqColumn();
  }

  private ensureSeqColumn(): void {
    const columns = this.db
      .prepare("PRAGMA table_info(protocol_pairs)")
      .all() as Array<{ name: string }>;
    if (!columns.some((column) => column.name === "seq")) {
      this.db.exec("ALTER TABLE protocol_pairs ADD COLUMN seq INTEGER NOT NULL DEFAULT 0");
    }
  }

  registerAgent(now = Date.now()): { agentId: string; agentToken: string; code: string; expiresAt: number } {
    const agentId = randomId("agent");
    const agentToken = randomToken();
    const code = codeFromNumber();
    const expiresAt = now + CODE_TTL_MS;
    this.db
      .prepare(
        `INSERT INTO protocol_agents (id, pair_id, token_hash, created_at)
         VALUES (?, NULL, ?, ?)`,
      )
      .run(agentId, sha256(agentToken), now);
    this.db
      .prepare(
        `INSERT INTO protocol_codes (code_hash, agent_id, kind, expires_at, created_at)
         VALUES (?, ?, 'register', ?, ?)`,
      )
      .run(sha256(code), agentId, expiresAt, now);
    return { agentId, agentToken, code, expiresAt };
  }

  /** 电脑已认领后，再签发一张邀请手机的配对码 */
  inviteAgent(agentId: string, now = Date.now()): InviteResult {
    const agent = this.db
      .prepare(
        `SELECT pair_id, removed_at FROM protocol_agents WHERE id = ?`,
      )
      .get(agentId) as { pair_id: string | null; removed_at: number | null } | undefined;
    if (!agent || agent.removed_at) return { ok: false, error: "not_found" };
    if (!agent.pair_id) return { ok: false, error: "not_claimed" };
    const code = codeFromNumber();
    const expiresAt = now + CODE_TTL_MS;
    this.db
      .prepare(
        `INSERT INTO protocol_codes (code_hash, agent_id, kind, expires_at, created_at)
         VALUES (?, ?, 'invite', ?, ?)`,
      )
      .run(sha256(code), agentId, expiresAt, now);
    this.touchPair(agent.pair_id, now);
    return { ok: true, code, expiresAt };
  }

  /** 手机用注册码建新组：码绑定一台尚未认领的电脑，信封必填 */
  claim(
    code: string,
    keyEnvelope: unknown,
    sealedName: string | undefined,
    now = Date.now(),
  ): ClaimResult {
    const row = this.findCode(code, now);
    if (!row) return { ok: false, error: "not_found" };
    if (row.expired) return { ok: false, error: "expired" };
    if (row.used_at !== null) return { ok: false, error: "consumed" };

    const agent = this.db
      .prepare(`SELECT pair_id, removed_at FROM protocol_agents WHERE id = ?`)
      .get(row.agent_id) as { pair_id: string | null; removed_at: number | null } | undefined;
    if (!agent || agent.removed_at) return { ok: false, error: "not_found" };

    if (row.kind === "register") {
      if (!keyEnvelope) return { ok: false, error: "invalid" };
      if (agent.pair_id) return { ok: false, error: "consumed" };
      const consumed = this.consumeCode(code, now);
      if (!consumed) return { ok: false, error: "consumed" };

      const pairId = randomId("pair");
      const clientToken = randomToken();
      const clientId = randomId("client");
      this.db
        .prepare(
          `INSERT INTO protocol_pairs (id, created_at, last_active_at) VALUES (?, ?, ?)`,
        )
        .run(pairId, now, now);
      this.db
        .prepare(
          `UPDATE protocol_agents
           SET pair_id = ?, key_envelope = ?, sealed_name = ?
           WHERE id = ? AND pair_id IS NULL`,
        )
        .run(pairId, JSON.stringify(keyEnvelope), sealedName ?? null, row.agent_id);
      this.db
        .prepare(
          `INSERT INTO protocol_clients (id, pair_id, token_hash, sealed_name, added_at)
           VALUES (?, ?, ?, ?, ?)`,
        )
        .run(clientId, pairId, sha256(clientToken), sealedName ?? null, now);

      return {
        ok: true,
        pairId,
        clientToken,
        agents: [this.agentView(row.agent_id)],
      };
    }

    if (row.kind !== "invite") return { ok: false, error: "invalid" };
    if (!agent.pair_id) return { ok: false, error: "not_found" };
    if (this.countClients(agent.pair_id) >= MAX_PHONES_PER_PAIR) {
      return { ok: false, error: "phone_limit" };
    }
    const consumed = this.consumeCode(code, now);
    if (!consumed) return { ok: false, error: "consumed" };
    const clientToken = randomToken();
    const clientId = randomId("client");
    this.db
      .prepare(
        `INSERT INTO protocol_clients (id, pair_id, token_hash, sealed_name, added_at)
         VALUES (?, ?, ?, ?, ?)`,
      )
      .run(clientId, agent.pair_id, sha256(clientToken), sealedName ?? null, now);
    this.touchPair(agent.pair_id, now);
    return {
      ok: true,
      pairId: agent.pair_id,
      clientToken,
      agents: this.pairAgents(agent.pair_id),
    };
  }

  /** 手机用邀请码把另一台电脑加入已有组 */
  addAgent(
    pairId: string,
    code: string,
    keyEnvelope: unknown,
    now = Date.now(),
  ): AddAgentResult {
    if (!keyEnvelope) return { ok: false, error: "invalid" };
    const row = this.findCode(code, now);
    if (!row) return { ok: false, error: "not_found" };
    if (row.expired) return { ok: false, error: "expired" };
    if (row.used_at !== null) return { ok: false, error: "consumed" };
    if (row.kind !== "register") return { ok: false, error: "invalid" };
    const agent = this.db
      .prepare(`SELECT pair_id, removed_at FROM protocol_agents WHERE id = ?`)
      .get(row.agent_id) as { pair_id: string | null; removed_at: number | null } | undefined;
    if (!agent || agent.removed_at) return { ok: false, error: "not_found" };
    if (agent.pair_id) return { ok: false, error: "consumed" };
    if (this.countAgents(pairId) >= MAX_AGENTS_PER_PAIR) return { ok: false, error: "agent_limit" };

    const consumed = this.consumeCode(code, now);
    if (!consumed) return { ok: false, error: "consumed" };
    this.db
      .prepare(
        `UPDATE protocol_agents SET pair_id = ?, key_envelope = ? WHERE id = ?`,
      )
      .run(pairId, JSON.stringify(keyEnvelope), row.agent_id);
    this.touchPair(pairId, now);
    return { ok: true, agent: this.agentView(row.agent_id) };
  }

  verifyAgent(agentId: string, token: string): { pairId: string } | undefined {
    const row = this.db
      .prepare(
        `SELECT pair_id, token_hash, removed_at FROM protocol_agents WHERE id = ?`,
      )
      .get(agentId) as
      | { pair_id: string | null; token_hash: string; removed_at: number | null }
      | undefined;
    if (!row || row.removed_at || !row.pair_id) return undefined;
    if (!sameHash(row.token_hash, sha256(token))) return undefined;
    const pair = this.db
      .prepare(`SELECT revoked_at FROM protocol_pairs WHERE id = ?`)
      .get(row.pair_id) as { revoked_at: number | null } | undefined;
    if (!pair || pair.revoked_at) return undefined;
    return { pairId: row.pair_id };
  }

  verifyClient(pairId: string, token: string): { clientId: string } | undefined {
    const pair = this.db
      .prepare(`SELECT revoked_at FROM protocol_pairs WHERE id = ?`)
      .get(pairId) as { revoked_at: number | null } | undefined;
    if (!pair || pair.revoked_at) return undefined;
    const row = this.db
      .prepare(
        `SELECT id, token_hash, revoked_at FROM protocol_clients WHERE pair_id = ?`,
      )
      .all(pairId) as Array<{ id: string; token_hash: string; revoked_at: number | null }>;
    const hash = sha256(token);
    const match = row.find((item) => !item.revoked_at && sameHash(item.token_hash, hash));
    return match ? { clientId: match.id } : undefined;
  }

  agentConnection(
    agentId: string,
    token: string,
  ): { pairId: string; keyEnvelope: unknown } | { error: "unauthorized" | "unclaimed" } {
    const row = this.db
      .prepare(
        `SELECT pair_id, token_hash, key_envelope, removed_at FROM protocol_agents WHERE id = ?`,
      )
      .get(agentId) as
      | {
          pair_id: string | null;
          token_hash: string;
          key_envelope: string | null;
          removed_at: number | null;
        }
      | undefined;
    if (!row || row.removed_at) return { error: "unauthorized" };
    if (!sameHash(row.token_hash, sha256(token))) return { error: "unauthorized" };
    if (!row.pair_id) return { error: "unclaimed" };
    return {
      pairId: row.pair_id,
      keyEnvelope: row.key_envelope ? JSON.parse(row.key_envelope) : undefined,
    };
  }

  setAgentOnline(
    agentId: string,
    online: boolean,
    now = Date.now(),
  ): { pairId: string; seq: number } | undefined {
    const row = this.db
      .prepare(`SELECT pair_id FROM protocol_agents WHERE id = ? AND removed_at IS NULL`)
      .get(agentId) as { pair_id: string | null } | undefined;
    if (!row?.pair_id) return undefined;
    this.db
      .prepare(
        `UPDATE protocol_agents SET online = ?, last_seen_at = ? WHERE id = ?`,
      )
      .run(online ? 1 : 0, now, agentId);
    return { pairId: row.pair_id, seq: this.bumpSeq(row.pair_id, now) };
  }

  recordEvent(
    agentId: string,
    event: SealedEvent,
    now = Date.now(),
  ): { pairId: string; seq: number; snapshotChanged: boolean } | undefined {
    const row = this.db
      .prepare(`SELECT pair_id FROM protocol_agents WHERE id = ? AND removed_at IS NULL`)
      .get(agentId) as { pair_id: string | null } | undefined;
    if (!row?.pair_id) return undefined;
    const pairId = row.pair_id;

    if (event.kind === "snapshot" && event.snapshot) {
      this.saveSnapshot(agentId, pairId, event.snapshot, now);
    } else if (event.kind === "taskUpdated" && event.task) {
      const snapshot = this.loadSnapshot(agentId, now);
      snapshot.tasks = [
        ...snapshot.tasks.filter((task) => task.id !== event.task!.id),
        event.task,
      ];
      this.saveSnapshot(agentId, pairId, snapshot, now);
    } else if (event.kind === "taskRemoved" && event.taskId) {
      const snapshot = this.loadSnapshot(agentId, now);
      snapshot.tasks = snapshot.tasks.filter((task) => task.id !== event.taskId);
      this.saveSnapshot(agentId, pairId, snapshot, now);
    } else if (event.kind === "commandResult" && event.commandResult) {
      const snapshot = this.loadSnapshot(agentId, now);
      snapshot.recentResults = [
        event.commandResult,
        ...snapshot.recentResults.filter(
          (result) => result.commandId !== event.commandResult!.commandId,
        ),
      ].slice(0, 20);
      this.saveSnapshot(agentId, pairId, snapshot, now);
    } else if (event.kind === "taskMessages" && event.taskMessages) {
      const snapshot = this.loadSnapshot(agentId, now);
      snapshot.recentMessages = [
        ...snapshot.recentMessages.filter(
          (messages) => messages.taskId !== event.taskMessages!.taskId,
        ),
        event.taskMessages,
      ].slice(-20);
      this.saveSnapshot(agentId, pairId, snapshot, now);
    } else if (event.kind === "notify") {
      this.db
        .prepare(`UPDATE protocol_agents SET last_seen_at = ? WHERE id = ?`)
        .run(now, agentId);
      return {
        pairId,
        seq: this.pairSeq(pairId) ?? 0,
        snapshotChanged: false,
      };
    }

    return { pairId, seq: this.bumpSeq(pairId, now), snapshotChanged: true };
  }

  clientsForPair(pairId: string): ClientView[] {
    const rows = this.db
      .prepare(
        `SELECT id, sealed_name, added_at FROM protocol_clients
         WHERE pair_id = ? AND revoked_at IS NULL ORDER BY added_at`,
      )
      .all(pairId) as Array<{ id: string; sealed_name: string | null; added_at: number }>;
    return rows.map((row) => ({
      id: row.id,
      ...(row.sealed_name ? { sealedName: row.sealed_name } : {}),
      addedAt: row.added_at,
    }));
  }

  agentsForPair(pairId: string): AgentView[] {
    const rows = this.db
      .prepare(
        `SELECT id, online, last_seen_at, min_client_protocol FROM protocol_agents
         WHERE pair_id = ? AND removed_at IS NULL ORDER BY created_at`,
      )
      .all(pairId) as Array<{
      id: string;
      online: number;
      last_seen_at: number | null;
      min_client_protocol: string | null;
    }>;
    return rows.map((row) => ({
      agentId: row.id,
      online: Boolean(row.online),
      lastSeenAt: row.last_seen_at,
      ...(row.min_client_protocol ? { minClientProtocol: row.min_client_protocol } : {}),
    }));
  }

  removeClient(pairId: string, clientId: string): { ok: true } | { ok: false; error: "not_found" | "last_client" } {
    const row = this.db
      .prepare(
        `SELECT 1 AS ok FROM protocol_clients WHERE id = ? AND pair_id = ? AND revoked_at IS NULL`,
      )
      .get(clientId, pairId) as { ok: number } | undefined;
    if (!row) return { ok: false, error: "not_found" };
    const count = this.db
      .prepare(
        `SELECT COUNT(*) AS count FROM protocol_clients WHERE pair_id = ? AND revoked_at IS NULL`,
      )
      .get(pairId) as { count: number };
    if (count.count <= 1) return { ok: false, error: "last_client" };
    this.db
      .prepare(`UPDATE protocol_clients SET revoked_at = ? WHERE id = ? AND pair_id = ?`)
      .run(Date.now(), clientId, pairId);
    this.db.prepare(`DELETE FROM protocol_devices WHERE client_id = ?`).run(clientId);
    return { ok: true };
  }

  removeAgent(pairId: string, agentId: string): { ok: true } | { ok: false; error: "not_found" } {
    const row = this.db
      .prepare(
        `SELECT 1 AS ok FROM protocol_agents WHERE id = ? AND pair_id = ? AND removed_at IS NULL`,
      )
      .get(agentId, pairId) as { ok: number } | undefined;
    if (!row) return { ok: false, error: "not_found" };
    this.db
      .prepare(`UPDATE protocol_agents SET removed_at = ?, online = 0 WHERE id = ?`)
      .run(Date.now(), agentId);
    this.db.prepare(`DELETE FROM protocol_snapshots WHERE agent_id = ?`).run(agentId);
    this.db.prepare(`DELETE FROM protocol_commands WHERE agent_id = ?`).run(agentId);
    this.db
      .prepare(`DELETE FROM protocol_artifacts WHERE agent_id = ? AND uploader = 'agent'`)
      .run(agentId);
    return { ok: true };
  }

  revokePair(pairId: string): boolean {
    const result = this.db
      .prepare(`UPDATE protocol_pairs SET revoked_at = ? WHERE id = ? AND revoked_at IS NULL`)
      .run(Date.now(), pairId);
    if (result.changes !== 1) return false;
    this.db.prepare(`DELETE FROM protocol_snapshots WHERE pair_id = ?`).run(pairId);
    this.db.prepare(`DELETE FROM protocol_commands WHERE pair_id = ?`).run(pairId);
    this.db.prepare(`DELETE FROM protocol_artifacts WHERE pair_id = ?`).run(pairId);
    this.db.prepare(`DELETE FROM protocol_devices WHERE pair_id = ?`).run(pairId);
    return true;
  }

  pairMinClientProtocol(pairId: string): string | undefined {
    const rows = this.db
      .prepare(
        `SELECT min_client_protocol FROM protocol_agents
         WHERE pair_id = ? AND removed_at IS NULL AND min_client_protocol IS NOT NULL`,
      )
      .all(pairId) as Array<{ min_client_protocol: string }>;
    if (rows.length === 0) return undefined;
    let highest = rows[0]!.min_client_protocol;
    for (const row of rows) {
      if (compareProtocolValues(row.min_client_protocol, highest) > 0) {
        highest = row.min_client_protocol;
      }
    }
    return highest;
  }

  cleanupIdlePairs(now = Date.now(), idleMs = 30 * 24 * 60 * 60 * 1000): string[] {
    const cutoff = now - idleMs;
    const rows = this.db
      .prepare(
        `SELECT id FROM protocol_pairs WHERE last_active_at < ? AND revoked_at IS NULL`,
      )
      .all(cutoff) as Array<{ id: string }>;
    for (const row of rows) {
      this.db.prepare(`DELETE FROM protocol_snapshots WHERE pair_id = ?`).run(row.id);
      this.db.prepare(`DELETE FROM protocol_commands WHERE pair_id = ?`).run(row.id);
      this.db.prepare(`DELETE FROM protocol_artifacts WHERE pair_id = ?`).run(row.id);
      this.db
        .prepare(`UPDATE protocol_pairs SET last_active_at = ? WHERE id = ?`)
        .run(now, row.id);
    }
    return rows.map((row) => row.id);
  }

  registerDevice(
    pairId: string,
    clientId: string,
    device: DeviceRegistration,
    now = Date.now(),
  ): { ok: true } | { ok: false; error: "device_limit" } {
    const count = this.db
      .prepare(`SELECT COUNT(*) AS count FROM protocol_devices WHERE pair_id = ?`)
      .get(pairId) as { count: number };
    const existing = this.db
      .prepare(`SELECT 1 AS ok FROM protocol_devices WHERE token = ?`)
      .get(device.token) as { ok: number } | undefined;
    if (!existing && count.count >= 10) return { ok: false, error: "device_limit" };
    this.db
      .prepare(
        `INSERT INTO protocol_devices
           (token, pair_id, client_id, platform, environment, sealed_name, created_at)
         VALUES (?, ?, ?, ?, ?, ?, ?)
         ON CONFLICT(token) DO UPDATE SET
           pair_id = excluded.pair_id,
           client_id = excluded.client_id,
           platform = excluded.platform,
           environment = excluded.environment,
           sealed_name = excluded.sealed_name,
           created_at = excluded.created_at`,
      )
      .run(
        device.token,
        pairId,
        clientId,
        device.platform,
        device.environment,
        device.sealedName,
        now,
      );
    // iOS / Android 改名同步到手机凭据；手表不覆盖手机名
    if (device.platform !== "watchos") {
      this.db
        .prepare(`UPDATE protocol_clients SET sealed_name = ? WHERE id = ? AND pair_id = ?`)
        .run(device.sealedName, clientId, pairId);
    }
    return { ok: true };
  }

  removeDevice(pairId: string, token: string): boolean {
    const result = this.db
      .prepare(`DELETE FROM protocol_devices WHERE pair_id = ? AND token = ?`)
      .run(pairId, token);
    return result.changes === 1;
  }

  removeDeviceByToken(token: string): void {
    this.db.prepare(`DELETE FROM protocol_devices WHERE token = ?`).run(token);
  }

  devicesForPair(pairId: string): DeviceRow[] {
    const rows = this.db
      .prepare(
        `SELECT token, pair_id, client_id, platform, environment, sealed_name, created_at
         FROM protocol_devices WHERE pair_id = ? ORDER BY created_at`,
      )
      .all(pairId) as Array<{
      token: string;
      pair_id: string;
      client_id: string;
      platform: string;
      environment: string;
      sealed_name: string | null;
      created_at: number;
    }>;
    return rows.map((row) => ({
      token: row.token,
      pairId: row.pair_id,
      clientId: row.client_id,
      platform: row.platform,
      environment: row.environment,
      ...(row.sealed_name ? { sealedName: row.sealed_name } : {}),
      createdAt: row.created_at,
    }));
  }

  putArtifact(options: {
    pairId?: string;
    agentId: string;
    artifactId: string;
    uploader: "agent" | "client";
    bytes: Buffer;
    now?: number;
  }): PutArtifactResult {
    const now = options.now ?? Date.now();
    const agent = this.db
      .prepare(`SELECT pair_id, removed_at FROM protocol_agents WHERE id = ?`)
      .get(options.agentId) as { pair_id: string | null; removed_at: number | null } | undefined;
    if (!agent || agent.removed_at) return { ok: false, error: "not_found" };
    if (options.uploader === "agent") {
      if (!agent.pair_id) return { ok: false, error: "conflict" };
    } else if (!options.pairId || agent.pair_id !== options.pairId) {
      return { ok: false, error: "not_found" };
    }
    const pairId = options.pairId ?? agent.pair_id!;

    const existing = this.db
      .prepare(`SELECT pair_id, agent_id FROM protocol_artifacts WHERE artifact_id = ?`)
      .get(options.artifactId) as { pair_id: string; agent_id: string } | undefined;
    if (existing) {
      const sameOwner =
        options.uploader === "agent"
          ? existing.agent_id === options.agentId
          : existing.pair_id === pairId;
      if (!sameOwner) return { ok: false, error: "conflict" };
    }

    const expiresAt = now + artifactTtlMs();
    this.db
      .prepare(
        `INSERT INTO protocol_artifacts
           (artifact_id, pair_id, agent_id, uploader, bytes, size, created_at, expires_at)
         VALUES (?, ?, ?, ?, ?, ?, ?, ?)
         ON CONFLICT(artifact_id) DO UPDATE SET
           pair_id = excluded.pair_id,
           agent_id = excluded.agent_id,
           uploader = excluded.uploader,
           bytes = excluded.bytes,
           size = excluded.size,
           created_at = excluded.created_at,
           expires_at = excluded.expires_at`,
      )
      .run(
        options.artifactId,
        pairId,
        options.agentId,
        options.uploader,
        options.bytes,
        options.bytes.length,
        now,
        expiresAt,
      );
    return { ok: true, size: options.bytes.length, expiresAt };
  }

  getArtifactForClient(
    pairId: string,
    agentId: string,
    artifactId: string,
    now = Date.now(),
  ): ArtifactRow | undefined {
    const row = this.db
      .prepare(
        `SELECT artifact_id, pair_id, agent_id, uploader, bytes, size, expires_at
         FROM protocol_artifacts
         WHERE artifact_id = ? AND pair_id = ? AND agent_id = ? AND expires_at > ?`,
      )
      .get(artifactId, pairId, agentId, now) as
      | {
          artifact_id: string;
          pair_id: string;
          agent_id: string;
          uploader: string;
          bytes: Buffer;
          size: number;
          expires_at: number;
        }
      | undefined;
    if (!row) return undefined;
    return {
      artifactId: row.artifact_id,
      pairId: row.pair_id,
      agentId: row.agent_id,
      uploader: row.uploader === "agent" ? "agent" : "client",
      bytes: row.bytes,
      size: row.size,
      expiresAt: row.expires_at,
    };
  }

  getArtifactForAgent(
    agentId: string,
    artifactId: string,
    now = Date.now(),
  ): ArtifactRow | undefined {
    const row = this.db
      .prepare(
        `SELECT artifact_id, pair_id, agent_id, uploader, bytes, size, expires_at
         FROM protocol_artifacts
         WHERE artifact_id = ? AND agent_id = ? AND uploader = 'client' AND expires_at > ?`,
      )
      .get(artifactId, agentId, now) as
      | {
          artifact_id: string;
          pair_id: string;
          agent_id: string;
          uploader: string;
          bytes: Buffer;
          size: number;
          expires_at: number;
        }
      | undefined;
    if (!row) return undefined;
    return {
      artifactId: row.artifact_id,
      pairId: row.pair_id,
      agentId: row.agent_id,
      uploader: "client",
      bytes: row.bytes,
      size: row.size,
      expiresAt: row.expires_at,
    };
  }

  cleanupArtifacts(now = Date.now()): void {
    this.db.prepare(`DELETE FROM protocol_artifacts WHERE expires_at <= ?`).run(now);
  }

  agentInPair(pairId: string, agentId: string): boolean {
    const row = this.db
      .prepare(
        `SELECT 1 AS ok FROM protocol_agents
         WHERE id = ? AND pair_id = ? AND removed_at IS NULL`,
      )
      .get(agentId, pairId) as { ok: number } | undefined;
    return Boolean(row);
  }

  enqueueCommand(
    pairId: string,
    agentId: string,
    command: SealedCommand,
    now = Date.now(),
  ): EnqueueResult {
    if (!this.agentInPair(pairId, agentId)) return { ok: false, error: "not_found" };
    const count = this.db
      .prepare(
        `SELECT COUNT(*) AS count FROM protocol_commands WHERE agent_id = ?`,
      )
      .get(agentId) as { count: number };
    if (count.count >= maxCommandsPerAgent()) return { ok: false, error: "queue_full" };
    this.db
      .prepare(
        `INSERT INTO protocol_commands
           (command_id, pair_id, agent_id, command_json, created_at, expires_at)
         VALUES (?, ?, ?, ?, ?, ?)`,
      )
      .run(
        command.id,
        pairId,
        agentId,
        JSON.stringify(command),
        now,
        now + commandTtlMs(),
      );
    return { ok: true };
  }

  /** 重连后重投未 ack 的命令；调用方负责真正写入连接 */
  pendingCommands(agentId: string, now = Date.now()): SealedCommand[] {
    const rows = this.db
      .prepare(
        `SELECT command_json, row_id FROM protocol_commands
         WHERE agent_id = ? AND expires_at > ? ORDER BY created_at, row_id`,
      )
      .all(agentId, now) as Array<{ command_json: string; row_id: number }>;
    const mark = this.db.prepare(
      `UPDATE protocol_commands SET delivered_at = ? WHERE row_id = ?`,
    );
    const commands: SealedCommand[] = [];
    for (const row of rows) {
      mark.run(now, row.row_id);
      try {
        commands.push(JSON.parse(row.command_json) as SealedCommand);
      } catch {
        // 坏行跳过，交给过期清理
      }
    }
    return commands;
  }

  ackCommands(agentId: string, commandIds: string[]): void {
    if (commandIds.length === 0) return;
    const placeholders = commandIds.map(() => "?").join(",");
    this.db
      .prepare(
        `DELETE FROM protocol_commands WHERE agent_id = ? AND command_id IN (${placeholders})`,
      )
      .run(agentId, ...commandIds);
  }

  /** 过期的命令记为 CommandResult{error:"expired"}，写进该 Agent 的快照 */
  expireCommands(now = Date.now()): string[] {
    const rows = this.db
      .prepare(
        `SELECT row_id, command_id, agent_id, pair_id FROM protocol_commands WHERE expires_at <= ?`,
      )
      .all(now) as Array<{
      row_id: number;
      command_id: string;
      agent_id: string;
      pair_id: string;
    }>;
    if (rows.length === 0) return [];
    const changedPairs = new Set<string>();
    const remove = this.db.prepare(`DELETE FROM protocol_commands WHERE row_id = ?`);
    for (const row of rows) {
      const snapshot = this.loadSnapshot(row.agent_id, now);
      snapshot.recentResults = [
        {
          commandId: row.command_id,
          finishedAt: new Date(now).toISOString(),
          error: "expired",
        },
        ...snapshot.recentResults.filter(
          (result) => result.commandId !== row.command_id,
        ),
      ].slice(0, 20);
      this.saveSnapshot(row.agent_id, row.pair_id, snapshot, now);
      this.bumpSeq(row.pair_id, now);
      remove.run(row.row_id);
      changedPairs.add(row.pair_id);
    }
    return [...changedPairs];
  }

  setMinClientProtocol(agentId: string, value: string | undefined, now = Date.now()): void {
    const row = this.db
      .prepare(`SELECT pair_id FROM protocol_agents WHERE id = ? AND removed_at IS NULL`)
      .get(agentId) as { pair_id: string | null } | undefined;
    if (!row?.pair_id) return;
    this.db
      .prepare(`UPDATE protocol_agents SET min_client_protocol = ? WHERE id = ?`)
      .run(value ?? null, agentId);
    this.bumpSeq(row.pair_id, now);
  }

  pairSeq(pairId: string): number | undefined {
    const row = this.db
      .prepare(`SELECT seq FROM protocol_pairs WHERE id = ? AND revoked_at IS NULL`)
      .get(pairId) as { seq: number } | undefined;
    return row?.seq;
  }

  mergedSnapshot(pairId: string, now = Date.now()): SealedSnapshot | undefined {
    const pair = this.db
      .prepare(`SELECT seq FROM protocol_pairs WHERE id = ? AND revoked_at IS NULL`)
      .get(pairId) as { seq: number } | undefined;
    if (!pair) return undefined;

    const rows = this.db
      .prepare(
        `SELECT a.id, a.online, a.last_seen_at, s.snapshot_json
         FROM protocol_agents a
         LEFT JOIN protocol_snapshots s ON s.agent_id = a.id
         WHERE a.pair_id = ? AND a.removed_at IS NULL ORDER BY a.created_at`,
      )
      .all(pairId) as Array<{
      id: string;
      online: number;
      last_seen_at: number | null;
      snapshot_json: string | null;
    }>;

    const agents: SealedSnapshot["agents"] = [];
    const tasks: SealedSnapshot["tasks"] = [];
    const projects: SealedSnapshot["projects"] = [];
    const results: SealedSnapshot["recentResults"] = [];
    const messages: SealedSnapshot["recentMessages"] = [];
    const nowIso = new Date(now).toISOString();

    for (const row of rows) {
      const stored = row.snapshot_json ? this.parseSnapshot(row.snapshot_json, now) : undefined;
      const known = stored?.agents.find((agent) => agent.agentId === row.id);
      agents.push({
        agentId: row.id,
        online: Boolean(row.online),
        lastSeenAt: row.last_seen_at ? new Date(row.last_seen_at).toISOString() : "",
        sealed: known?.sealed ?? null,
      });
      if (stored) {
        tasks.push(...stored.tasks);
        projects.push(...stored.projects);
        results.push(...stored.recentResults);
        messages.push(...stored.recentMessages);
      }
    }

    tasks.sort((left, right) => right.updatedAt.localeCompare(left.updatedAt));
    results.sort((left, right) => right.finishedAt.localeCompare(left.finishedAt));
    const projectByAgent = new Map<string, SealedSnapshot["projects"][number]>();
    for (const project of projects) projectByAgent.set(project.agentId, project);

    const snapshot: SealedSnapshot = {
      agents: agents.slice(0, 10),
      tasks: tasks.slice(0, 400),
      projects: [...projectByAgent.values()].slice(0, 60),
      recentResults: results.slice(0, 20),
      recentMessages: messages.slice(-20),
      seq: pair.seq,
      generatedAt: nowIso,
    };
    return snapshot;
  }

  private bumpSeq(pairId: string, now: number): number {
    this.db
      .prepare(
        `UPDATE protocol_pairs SET seq = seq + 1, last_active_at = ? WHERE id = ?`,
      )
      .run(now, pairId);
    const row = this.db
      .prepare(`SELECT seq FROM protocol_pairs WHERE id = ?`)
      .get(pairId) as { seq: number };
    return row.seq;
  }

  private loadSnapshot(agentId: string, now: number): SealedSnapshot {
    const row = this.db
      .prepare(`SELECT snapshot_json FROM protocol_snapshots WHERE agent_id = ?`)
      .get(agentId) as { snapshot_json: string } | undefined;
    return row ? this.parseSnapshot(row.snapshot_json, now) : this.emptySnapshot(now);
  }

  private saveSnapshot(
    agentId: string,
    pairId: string,
    snapshot: SealedSnapshot,
    now: number,
  ): void {
    this.db
      .prepare(
        `INSERT INTO protocol_snapshots (agent_id, pair_id, snapshot_json, updated_at)
         VALUES (?, ?, ?, ?)
         ON CONFLICT(agent_id) DO UPDATE SET
           pair_id = excluded.pair_id,
           snapshot_json = excluded.snapshot_json,
           updated_at = excluded.updated_at`,
      )
      .run(agentId, pairId, JSON.stringify(snapshot), now);
    this.db
      .prepare(`UPDATE protocol_agents SET last_seen_at = ? WHERE id = ?`)
      .run(now, agentId);
  }

  private parseSnapshot(json: string, now: number): SealedSnapshot {
    try {
      const parsed = JSON.parse(json) as SealedSnapshot;
      return {
        agents: Array.isArray(parsed.agents) ? parsed.agents : [],
        tasks: Array.isArray(parsed.tasks) ? parsed.tasks : [],
        projects: Array.isArray(parsed.projects) ? parsed.projects : [],
        recentResults: Array.isArray(parsed.recentResults) ? parsed.recentResults : [],
        recentMessages: Array.isArray(parsed.recentMessages) ? parsed.recentMessages : [],
        seq: Number.isInteger(parsed.seq) ? parsed.seq : 0,
        generatedAt:
          typeof parsed.generatedAt === "string"
            ? parsed.generatedAt
            : new Date(now).toISOString(),
      };
    } catch {
      return this.emptySnapshot(now);
    }
  }

  private emptySnapshot(now: number): SealedSnapshot {
    return {
      agents: [],
      tasks: [],
      projects: [],
      recentResults: [],
      recentMessages: [],
      seq: 0,
      generatedAt: new Date(now).toISOString(),
    };
  }

  private findCode(
    code: string,
    now: number,
  ): { agent_id: string; kind: string; expired: boolean; used_at: number | null } | undefined {
    const row = this.db
      .prepare(
        `SELECT agent_id, kind, expires_at, used_at FROM protocol_codes WHERE code_hash = ?`,
      )
      .get(sha256(code)) as
      | { agent_id: string; kind: string; expires_at: number; used_at: number | null }
      | undefined;
    if (!row) return undefined;
    return {
      agent_id: row.agent_id,
      kind: row.kind,
      expired: row.expires_at <= now,
      used_at: row.used_at,
    };
  }

  private countClients(pairId: string): number {
    const row = this.db
      .prepare(
        `SELECT COUNT(*) AS count FROM protocol_clients WHERE pair_id = ? AND revoked_at IS NULL`,
      )
      .get(pairId) as { count: number };
    return row.count;
  }

  private pairAgents(pairId: string): SealedAgentView[] {
    const rows = this.db
      .prepare(
        `SELECT id FROM protocol_agents WHERE pair_id = ? AND removed_at IS NULL ORDER BY created_at`,
      )
      .all(pairId) as Array<{ id: string }>;
    return rows.map((row) => this.agentView(row.id));
  }

  private consumeCode(code: string, now: number): boolean {
    const result = this.db
      .prepare(
        `UPDATE protocol_codes SET used_at = ?
         WHERE code_hash = ? AND used_at IS NULL AND expires_at > ?`,
      )
      .run(now, sha256(code), now);
    return result.changes === 1;
  }

  private countAgents(pairId: string): number {
    const row = this.db
      .prepare(
        `SELECT COUNT(*) AS count FROM protocol_agents WHERE pair_id = ? AND removed_at IS NULL`,
      )
      .get(pairId) as { count: number };
    return row.count;
  }

  private touchPair(pairId: string, now: number): void {
    this.db
      .prepare(`UPDATE protocol_pairs SET last_active_at = ? WHERE id = ?`)
      .run(now, pairId);
  }

  private agentView(agentId: string): SealedAgentView {
    return { agentId, online: false, lastSeenAt: "", sealed: null };
  }
}
