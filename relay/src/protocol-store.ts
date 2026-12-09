/**
 * 协议 3.x 的配对与凭据存储，和隧道时期的 hosts / client_tokens 分开
 *
 * 只存 token 哈希；配对码 6 位、5 分钟、一次性
 */
import type Database from "better-sqlite3";
import { createHash, randomBytes, timingSafeEqual } from "node:crypto";

export const CODE_TTL_MS = 5 * 60_000;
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
    `);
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
    return { pairId: row.pair_id };
  }

  verifyClient(pairId: string, token: string): { clientId: string } | undefined {
    const row = this.db
      .prepare(
        `SELECT id, token_hash, revoked_at FROM protocol_clients WHERE pair_id = ?`,
      )
      .all(pairId) as Array<{ id: string; token_hash: string; revoked_at: number | null }>;
    const hash = sha256(token);
    const match = row.find((item) => !item.revoked_at && sameHash(item.token_hash, hash));
    return match ? { clientId: match.id } : undefined;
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
