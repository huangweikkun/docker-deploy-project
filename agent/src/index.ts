// HTTP 服务：/health、/v1/runs（异步 202，同步 ?wait=true）、/v1/runs/{id}、SSE 事件流、/metrics。
import { randomUUID } from "node:crypto";
import http, { type IncomingMessage, type ServerResponse } from "node:http";

import { executeAgent } from "./agent.js";
import { MODEL_ID, PORT, RUN_TIMEOUT_MS } from "./config.js";
import { metricsRegistry, runDurationMs, runsInFlight, runsTotal } from "./metrics.js";
import { runStore, type RunEvent, type RunRecord } from "./store.js";

const MAX_BODY_BYTES = 1024 * 1024;

function sendJson(
  res: ServerResponse,
  statusCode: number,
  payload: unknown,
): void {
  const body = JSON.stringify(payload);
  res.writeHead(statusCode, {
    "content-type": "application/json; charset=utf-8",
    "content-length": Buffer.byteLength(body),
  });
  res.end(body);
}

async function readJsonBody(req: IncomingMessage): Promise<unknown> {
  const chunks: Buffer[] = [];
  let size = 0;
  for await (const chunk of req) {
    size += chunk.length;
    if (size > MAX_BODY_BYTES) {
      throw new Error("request body too large");
    }
    chunks.push(chunk as Buffer);
  }
  if (chunks.length === 0) return {};
  return JSON.parse(Buffer.concat(chunks).toString("utf8"));
}

function isTerminal(record: RunRecord): boolean {
  return record.status === "completed" || record.status === "failed";
}

// 一次异步运行：状态流转 queued → running → completed / failed。
async function startRun(record: RunRecord): Promise<void> {
  const startedAt = Date.now();
  const controller = new AbortController();
  const timeout = setTimeout(() => controller.abort(), RUN_TIMEOUT_MS + 5000);

  runStore.update(record.run_id, { status: "running" });
  runStore.publish(record.run_id, {
    type: "status",
    data: { status: "running" },
  });
  runsInFlight.inc();

  try {
    const output = await executeAgent({
      input: record.input,
      signal: controller.signal,
      onText: (delta) =>
        runStore.publish(record.run_id, { type: "text_delta", data: { delta } }),
      onEvent: (event) => {
        if (event.type === "turn_start") {
          runStore.publish(record.run_id, {
            type: "turn",
            data: { turn: 1 },
          });
        }
      },
    });

    const durationMs = Date.now() - startedAt;
    runStore.update(record.run_id, {
      status: "completed",
      output,
      duration_ms: durationMs,
    });
    runDurationMs.observe({ tenant: record.tenant }, durationMs);
    runsTotal.inc({ status: "completed", tenant: record.tenant });
    runStore.publish(record.run_id, {
      type: "done",
      data: { status: "completed", output, duration_ms: durationMs },
    });
    console.log("run completed", { runId: record.run_id, durationMs });
  } catch (error) {
    const durationMs = Date.now() - startedAt;
    const message =
      controller.signal.aborted
        ? `run timed out after ${RUN_TIMEOUT_MS}ms`
        : (error as Error).message;
    runStore.update(record.run_id, {
      status: "failed",
      error: message,
      duration_ms: durationMs,
    });
    runDurationMs.observe({ tenant: record.tenant }, durationMs);
    runsTotal.inc({ status: "failed", tenant: record.tenant });
    runStore.publish(record.run_id, {
      type: "done",
      data: { status: "failed", error: message, duration_ms: durationMs },
    });
    console.error("run failed", { runId: record.run_id, error: message });
  } finally {
    clearTimeout(timeout);
    runsInFlight.dec();
  }
}

async function handleCreateRun(
  req: IncomingMessage,
  res: ServerResponse,
): Promise<void> {
  let body: unknown;
  try {
    body = await readJsonBody(req);
  } catch (error) {
    sendJson(res, 400, { error: (error as Error).message });
    return;
  }

  const payload = (body ?? {}) as {
    input?: unknown;
    tenant?: unknown;
    sync?: unknown;
  };
  if (typeof payload.input !== "string" || payload.input.trim() === "") {
    sendJson(res, 400, { error: "input must be a non-empty string" });
    return;
  }
  const tenant =
    typeof payload.tenant === "string" && payload.tenant.trim() !== ""
      ? payload.tenant.trim()
      : "default";

  // 同步开关：查询参数 ?wait=true 或请求体 {"sync": true}。
  const waitParam = new URL(
    req.url ?? "/",
    "http://agent.local",
  ).searchParams.get("wait");
  const sync =
    payload.sync === true || waitParam === "true" || waitParam === "1";

  const now = new Date().toISOString();
  const record: RunRecord = {
    run_id: randomUUID(),
    tenant,
    input: payload.input,
    status: "queued",
    output: "",
    created_at: now,
    updated_at: now,
  };
  runStore.create(record);
  runStore.publish(record.run_id, {
    type: "status",
    data: { status: "queued" },
  });

  // 同步模式：等终态后直接返回结果，成功 200，失败 500。
  if (sync) {
    await startRun(record);
    const final = runStore.get(record.run_id) ?? record;
    sendJson(res, final.status === "completed" ? 200 : 500, final);
    return;
  }

  // 异步模式：先返回 202，再后台执行，调用方通过查询接口跟踪终态。
  sendJson(res, 202, {
    run_id: record.run_id,
    status: record.status,
    output: record.output,
  });

  setImmediate(() => {
    void startRun(record);
  });
}

function handleGetRun(runId: string, res: ServerResponse): void {
  const record = runStore.get(runId);
  if (!record) {
    sendJson(res, 404, { error: "run not found" });
    return;
  }
  sendJson(res, 200, record);
}

function handleRunEvents(
  req: IncomingMessage,
  res: ServerResponse,
  runId: string,
): void {
  const record = runStore.get(runId);
  if (!record) {
    sendJson(res, 404, { error: "run not found" });
    return;
  }

  res.writeHead(200, {
    "content-type": "text/event-stream; charset=utf-8",
    "cache-control": "no-cache",
    connection: "keep-alive",
    "x-accel-buffering": "no",
  });

  const write = (event: RunEvent) => {
    res.write(`event: ${event.type}\ndata: ${JSON.stringify(event.data)}\n\n`);
  };

  for (const event of runStore.events(runId)) write(event);

  if (isTerminal(record)) {
    res.end();
    return;
  }

  let cleanup = () => {};
  const heartbeat = setInterval(() => res.write(": ping\n\n"), 15_000);
  const unsubscribe = runStore.subscribe(runId, (event) => {
    write(event);
    if (event.type === "done") {
      cleanup();
      res.end();
    }
  });
  cleanup = () => {
    clearInterval(heartbeat);
    unsubscribe();
  };

  req.on("close", cleanup);
}

async function route(
  req: IncomingMessage,
  res: ServerResponse,
): Promise<void> {
  const url = new URL(req.url ?? "/", "http://agent.local");
  const { pathname } = url;

  if (req.method === "GET" && pathname === "/health") {
    sendJson(res, 200, {
      status: "ok",
      model: MODEL_ID,
      uptime_s: Math.round(process.uptime()),
    });
    return;
  }

  if (req.method === "GET" && pathname === "/metrics") {
    const body = await metricsRegistry.metrics();
    res.writeHead(200, { "content-type": metricsRegistry.contentType });
    res.end(body);
    return;
  }

  if (req.method === "POST" && pathname === "/v1/runs") {
    await handleCreateRun(req, res);
    return;
  }

  const match = pathname.match(/^\/v1\/runs\/([^/]+)(\/events)?$/);
  if (match && req.method === "GET") {
    const runId = decodeURIComponent(match[1]);
    if (match[2]) {
      handleRunEvents(req, res, runId);
    } else {
      handleGetRun(runId, res);
    }
    return;
  }

  sendJson(res, 404, { error: "not found" });
}

await runStore.init();

const server = http.createServer((req, res) => {
  void route(req, res).catch((error: Error) => {
    console.error("request failed", { url: req.url, error: error.message });
    if (!res.headersSent) {
      sendJson(res, 500, { error: "internal server error" });
    } else {
      res.end();
    }
  });
});

server.listen(PORT, "0.0.0.0", () => {
  console.log(`pi agent listening on 0.0.0.0:${PORT}`, { model: MODEL_ID });
});

function shutdown(signal: string): void {
  console.log("shutting down", { signal });
  server.close(() => process.exit(0));
  setTimeout(() => process.exit(1), 10_000).unref();
}

process.on("SIGTERM", () => shutdown("SIGTERM"));
process.on("SIGINT", () => shutdown("SIGINT"));
