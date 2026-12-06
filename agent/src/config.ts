// 运行配置：全部来自环境变量，密钥不落盘、不写默认值。
export const PORT = Number(process.env.PORT ?? 8080);

// Gateway 地址只到服务根路径，OpenAI 兼容路径统一由本层补 /v1。
const rawGatewayBaseUrl = (
  process.env.GATEWAY_BASE_URL ?? "http://gateway:4000"
).replace(/\/+$/, "");

export function gatewayApiBaseUrl(): string {
  return rawGatewayBaseUrl.endsWith("/v1")
    ? rawGatewayBaseUrl
    : `${rawGatewayBaseUrl}/v1`;
}

// Agent 只认网关暴露的逻辑模型名，不绑定任何厂商模型。
export const MODEL_ID = process.env.AGENT_MODEL ?? "deepseek-flash";

// 单次 LLM 请求超时。
export const RUN_TIMEOUT_MS = Number(process.env.RUN_TIMEOUT_MS ?? 60000);

// 运行数据目录，通过 Compose 卷挂载持久化。
export const DATA_DIR = process.env.DATA_DIR ?? "/app/data";
