// 运行状态存储：内存为主，终态追加到 /app/data/runs.jsonl，容器重建后可恢复查询。
import { appendFile, mkdir, readFile } from "node:fs/promises";
import path from "node:path";

import { DATA_DIR } from "./config.js";

export type RunStatus = "queued" | "running" | "completed" | "failed";

export interface RunRecord {
  run_id: string;
  tenant: string;
  input: string;
  status: RunStatus;
  output: string;
  error?: string;
  created_at: string;
  updated_at: string;
  duration_ms?: number;
}

export interface RunEvent {
  type: string;
  data: unknown;
}

const RUNS_FILE = path.join(DATA_DIR, "runs.jsonl");

class RunStore {
  private readonly runs = new Map<string, RunRecord>();
  private readonly eventLog = new Map<string, RunEvent[]>();
  private readonly listeners = new Map<string, Set<(event: RunEvent) => void>>();

  async init(): Promise<void> {
    await mkdir(DATA_DIR, { recursive: true });
    try {
      const content = await readFile(RUNS_FILE, "utf8");
      for (const line of content.split("\n")) {
        if (!line.trim()) continue;
        try {
          const record = JSON.parse(line) as RunRecord;
          // 文件按时间追加，后出现的记录覆盖旧记录。
          this.runs.set(record.run_id, record);
        } catch {
          // 损坏的历史行直接跳过，不影响本次启动。
        }
      }
    } catch (error) {
      if ((error as NodeJS.ErrnoException).code !== "ENOENT") throw error;
    }
  }

  create(record: RunRecord): void {
    this.runs.set(record.run_id, record);
  }

  get(runId: string): RunRecord | undefined {
    return this.runs.get(runId);
  }

  update(runId: string, patch: Partial<RunRecord>): RunRecord | undefined {
    const current = this.runs.get(runId);
    if (!current) return undefined;
    const next: RunRecord = {
      ...current,
      ...patch,
      updated_at: new Date().toISOString(),
    };
    this.runs.set(runId, next);
    if (next.status === "completed" || next.status === "failed") {
      void this.persist(next);
    }
    return next;
  }

  events(runId: string): RunEvent[] {
    return [...(this.eventLog.get(runId) ?? [])];
  }

  publish(runId: string, event: RunEvent): void {
    const list = this.eventLog.get(runId) ?? [];
    list.push(event);
    this.eventLog.set(runId, list);
    for (const listener of this.listeners.get(runId) ?? []) {
      listener(event);
    }
  }

  subscribe(runId: string, listener: (event: RunEvent) => void): () => void {
    const set = this.listeners.get(runId) ?? new Set();
    set.add(listener);
    this.listeners.set(runId, set);
    return () => {
      set.delete(listener);
      if (set.size === 0) this.listeners.delete(runId);
    };
  }

  private async persist(record: RunRecord): Promise<void> {
    try {
      await appendFile(RUNS_FILE, `${JSON.stringify(record)}\n`, "utf8");
    } catch (error) {
      // 落盘失败不影响请求结果，只在日志里保留原因。
      console.error("failed to persist run record", {
        runId: record.run_id,
        error: (error as Error).message,
      });
    }
  }
}

export const runStore = new RunStore();
