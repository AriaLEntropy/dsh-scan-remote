/**
 * FR-13.7 推送替身：接口固定，真 FCM / APNs / AGC 驱动后续插进来
 *
 * Relay 只发固定文案 + 密文；设备名、标题与正文由手机解密后显示
 */
import { appendFile, mkdir } from "node:fs/promises";
import { dirname } from "node:path";

export type PushCategory = "TASK_APPROVAL" | "TASK_INPUT" | "TASK_DONE" | "TASK_FAILED";

export type PushMessage = {
  token: string;
  platform: string;
  environment: string;
  title: string;
  body: string;
  data: {
    taskId: string;
    agentId: string;
    category: PushCategory;
    requestId?: string;
    sealed: string;
  };
};

export type PushResult = "ok" | "invalid-token";

export type PushDriver = {
  send(message: PushMessage): Promise<PushResult>;
};

export function pushCopy(category: PushCategory): { title: string; body: string } {
  const titles: Record<PushCategory, string> = {
    TASK_APPROVAL: "有任务在等你审批",
    TASK_INPUT: "有任务在等你回复",
    TASK_DONE: "任务完成了",
    TASK_FAILED: "任务失败了",
  };
  return { title: titles[category], body: "打开 AgentBus 查看详情" };
}

export function createStandInDriver(file?: string): PushDriver {
  return {
    async send(message: PushMessage): Promise<PushResult> {
      if (message.token.startsWith("invalid:")) return "invalid-token";
      if (file) {
        await mkdir(dirname(file), { recursive: true });
        await appendFile(file, `${JSON.stringify(message)}\n`, "utf8");
      }
      return "ok";
    },
  };
}
