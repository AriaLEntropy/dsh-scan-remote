/**
 * BotBus 协议 3.x 的 Relay 侧契约：版本线与密封形状校验
 *
 * Relay 不解密，只校验外层形状与必需字段；能解开是两端的事
 * 字段定义以 botbus-protocol 的 PROTOCOL.md 与 SealedTypes.swift 为准
 */
import { z } from "zod";

export const PROTOCOL_VERSION = "3.9";
export const MIN_AGENT_PROTOCOL = "3.0";
export const MIN_CLIENT_PROTOCOL = "3.1";

/** 没带 X-Protocol-Version 的调用方按 2.7 处理（协议 2.8 才有这个头） */
export const LEGACY_PROTOCOL = "2.7";

export type ProtocolRole = "agent" | "client";

export function compareProtocol(left: string, right: string): number {
  const parse = (value: string) =>
    value.split(".").map((part) => (/^\d+$/.test(part) ? Number(part) : 0));
  const a = parse(left);
  const b = parse(right);
  for (let index = 0; index < Math.max(a.length, b.length); index += 1) {
    const difference = (a[index] ?? 0) - (b[index] ?? 0);
    if (difference) return difference;
  }
  return 0;
}

export function protocolVersionFromHeader(value: string | string[] | undefined): string {
  const raw = Array.isArray(value) ? value[0] : value;
  if (!raw) return LEGACY_PROTOCOL;
  const trimmed = raw.trim();
  return /^\d+(\.\d+)*$/.test(trimmed) ? trimmed : LEGACY_PROTOCOL;
}

export function roleMinimum(role: ProtocolRole): string {
  return role === "agent" ? MIN_AGENT_PROTOCOL : MIN_CLIENT_PROTOCOL;
}

export type ProtocolRejection = {
  status: 412;
  body: { error: "upgrade required"; minProtocol: string; protocol: string };
  headers: { "x-min-protocol-version": string };
};

export function rejectOutdatedProtocol(
  role: ProtocolRole,
  header: string | string[] | undefined,
): ProtocolRejection | undefined {
  const minimum = roleMinimum(role);
  const actual = protocolVersionFromHeader(header);
  if (compareProtocol(actual, minimum) >= 0) return undefined;
  return {
    status: 412,
    body: { error: "upgrade required", minProtocol: minimum, protocol: PROTOCOL_VERSION },
    headers: { "x-min-protocol-version": minimum },
  };
}

const base64url = z.string().regex(/^[A-Za-z0-9_-]+$/);
const sealed = base64url;
const isoTime = z.string().min(1);
const id = z.string().min(1);

export const keyEnvelopeSchema = z.object({
  epk: base64url.length(43),
  sealed,
});

export const sealedAgentSchema = z.object({
  agentId: id,
  online: z.boolean(),
  lastSeenAt: isoTime,
  sealed: sealed.nullable().optional(),
});

export const sealedTaskSchema = z.object({
  id,
  agentId: id,
  updatedAt: isoTime,
  sealed,
});

export const sealedProjectsSchema = z.object({
  agentId: id,
  sealed,
});

export const sealedMessagesSchema = z.object({
  taskId: id,
  agentId: id,
  fetchedAt: isoTime,
  sealed,
});

export const sealedResultSchema = z
  .object({
    commandId: id,
    finishedAt: isoTime,
    sealed: sealed.optional(),
    error: z.string().optional(),
  })
  .refine(
    (value) => (value.sealed === undefined) !== (value.error === undefined),
    { message: "sealed 与 error 必须二选一" },
  );

export const notifyCategorySchema = z.enum([
  "TASK_APPROVAL",
  "TASK_INPUT",
  "TASK_DONE",
  "TASK_FAILED",
]);

export const sealedNotifySchema = z
  .object({
    taskId: id,
    agentId: id,
    category: notifyCategorySchema,
    requestId: id.optional(),
    sealed,
  })
  .refine(
    (value) => value.category !== "TASK_APPROVAL" || Boolean(value.requestId),
    { message: "TASK_APPROVAL 必须带 requestId" },
  );

export const sealedSnapshotSchema = z.object({
  agents: z.array(sealedAgentSchema),
  tasks: z.array(sealedTaskSchema),
  projects: z.array(sealedProjectsSchema),
  recentResults: z.array(sealedResultSchema),
  recentMessages: z.array(sealedMessagesSchema),
  seq: z.number().int().nonnegative(),
  generatedAt: isoTime,
});

export const sealedCommandSchema = z.object({
  id,
  agentId: id,
  createdAt: isoTime,
  sealed,
});

export const sealedEventSchema = z
  .object({
    kind: z.enum(["snapshot", "taskUpdated", "taskRemoved", "commandResult", "notify", "taskMessages"]),
    snapshot: sealedSnapshotSchema.optional(),
    task: sealedTaskSchema.optional(),
    taskId: id.optional(),
    commandResult: sealedResultSchema.optional(),
    notify: sealedNotifySchema.optional(),
    taskMessages: sealedMessagesSchema.optional(),
  })
  .superRefine((value, context) => {
    const required: Record<string, unknown> = {
      snapshot: value.snapshot,
      taskUpdated: value.task,
      taskRemoved: value.taskId,
      commandResult: value.commandResult,
      notify: value.notify,
      taskMessages: value.taskMessages,
    };
    if (required[value.kind] === undefined) {
      context.addIssue({
        code: "custom",
        message: `kind=${value.kind} 缺少对应载荷`,
      });
    }
  });

export const agentReadyFrameSchema = z.object({
  type: z.literal("ready"),
  minClientProtocol: z.string().regex(/^\d+(\.\d+)*$/).optional(),
});

export const agentEventFrameSchema = z.object({
  type: z.literal("event"),
  event: sealedEventSchema,
});

export const agentAckFrameSchema = z.object({
  type: z.literal("ack"),
  commandIds: z.array(id).min(1),
});

export const agentFrameSchema = z.discriminatedUnion("type", [
  agentReadyFrameSchema,
  agentEventFrameSchema,
  agentAckFrameSchema,
]);

export const relayHelloFrameSchema = z.object({
  type: z.literal("hello"),
  pairId: id,
  keyEnvelope: keyEnvelopeSchema.optional(),
});

export const relayCommandFrameSchema = z.object({
  type: z.literal("command"),
  command: sealedCommandSchema,
});

export const clientSnapshotFrameSchema = z.object({
  type: z.literal("snapshot"),
  snapshot: sealedSnapshotSchema,
});

export const clientChangedFrameSchema = z.object({
  type: z.literal("changed"),
  seq: z.number().int().nonnegative(),
});

export const pairClaimRequestSchema = z.object({
  code: z.string().regex(/^\d{6}$/),
  sealedName: sealed.optional(),
  keyEnvelope: keyEnvelopeSchema.optional(),
});

export const pairAgentsRequestSchema = z.object({
  code: z.string().regex(/^\d{6}$/),
  keyEnvelope: keyEnvelopeSchema,
});

export type SealedSnapshot = z.infer<typeof sealedSnapshotSchema>;
export type SealedCommand = z.infer<typeof sealedCommandSchema>;
export type SealedEvent = z.infer<typeof sealedEventSchema>;

export const deviceRegistrationSchema = z.object({
  token: z.string().min(1).max(4096),
  platform: z.enum(["ios", "watchos", "android", "harmony"]),
  environment: z.enum(["sandbox", "production"]),
  sealedName: sealed,
});
