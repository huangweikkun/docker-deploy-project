// 模型接入层：把一个 OpenAI 兼容的 LiteLLM 网关注册成 PI 可消费的逻辑模型。
import type { StreamFn } from "@earendil-works/pi-agent-core";
import {
  createModels,
  createProvider,
  envApiKeyAuth,
  type Model,
} from "@earendil-works/pi-ai";
import { openAICompletionsApi } from "@earendil-works/pi-ai/api/openai-completions.lazy";

import { MODEL_ID, gatewayApiBaseUrl } from "./config.js";

const PROVIDER_ID = "litellm-gateway";

export const gatewayModel: Model<"openai-completions"> = {
  id: MODEL_ID,
  name: `LiteLLM ${MODEL_ID}`,
  api: "openai-completions",
  provider: PROVIDER_ID,
  baseUrl: gatewayApiBaseUrl(),
  reasoning: false,
  input: ["text"],
  // 成本统计由网关负责，这里只满足类型要求。
  cost: {
    input: 0,
    output: 0,
    cacheRead: 0,
    cacheWrite: 0,
  },
  contextWindow: 128_000,
  maxTokens: 2048,
};

const provider = createProvider({
  id: PROVIDER_ID,
  name: "LiteLLM Gateway",
  baseUrl: gatewayModel.baseUrl,
  auth: {
    // 只从环境变量读取 GATEWAY_API_KEY，不硬编码、不落盘。
    apiKey: envApiKeyAuth("Gateway API key", ["GATEWAY_API_KEY"]),
  },
  models: [gatewayModel],
  api: openAICompletionsApi(),
});

const registry = createModels();
registry.setProvider(provider);

// PI 的流式入口；重试与供应商路由交给网关。
export const streamFn: StreamFn = registry.streamSimple.bind(registry);
