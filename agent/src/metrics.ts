// Prometheus 指标：业务指标与进程指标共用同一个 registry。
import client from "prom-client";

export const metricsRegistry = new client.Registry();

client.collectDefaultMetrics({
  register: metricsRegistry,
  prefix: "agent_",
});

// 运行次数，按终态与租户区分。
export const runsTotal = new client.Counter({
  name: "agent_runs_total",
  help: "Total number of agent runs by status and tenant",
  labelNames: ["status", "tenant"] as const,
  registers: [metricsRegistry],
});

// 单次运行耗时（毫秒）。
export const runDurationMs = new client.Histogram({
  name: "agent_run_duration_ms",
  help: "Agent run duration in milliseconds",
  labelNames: ["tenant"] as const,
  buckets: [100, 300, 500, 1000, 2000, 5000, 10000, 30000, 60000, 120000],
  registers: [metricsRegistry],
});

// 当前进行中的运行数。
export const runsInFlight = new client.Gauge({
  name: "agent_runs_in_flight",
  help: "Agent runs currently being processed",
  registers: [metricsRegistry],
});
