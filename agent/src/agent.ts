// 运行层：只负责把用户输入交给 PI 原生 Agent Loop，并提取最终文本。
import {
  runAgentLoop,
  type AgentContext,
  type AgentEvent,
  type AgentLoopConfig,
  type AgentMessage,
} from "@earendil-works/pi-agent-core";
import type { Message } from "@earendil-works/pi-ai";

import { RUN_TIMEOUT_MS } from "./config.js";
import { gatewayModel, streamFn } from "./model.js";

const SYSTEM_PROMPT = [
  "你是一个运行在容器里的 Pi Agent。",
  "回答保持简洁、准确，使用用户的语言。",
  "直接给出结论，不展开无关背景。",
].join("\n");

// 只把模型可理解的标准消息交给 LLM。
function isLlmMessage(message: AgentMessage): message is Message {
  return (
    message.role === "system" ||
    message.role === "user" ||
    message.role === "assistant" ||
    message.role === "toolResult"
  );
}

function extractText(message: AgentMessage | undefined): string {
  if (!message || message.role !== "assistant") return "";
  return message.content
    .filter((part): part is { type: "text"; text: string } => part.type === "text")
    .map((part) => part.text)
    .join("")
    .trim();
}

export interface ExecuteAgentOptions {
  input: string;
  signal: AbortSignal;
  onText: (delta: string) => void;
  onEvent?: (event: AgentEvent) => void;
}

// 走 PI 的 runAgentLoop；本层不自建循环。
export async function executeAgent(
  options: ExecuteAgentOptions,
): Promise<string> {
  const prompt: AgentMessage = {
    role: "user",
    content: [{ type: "text", text: options.input }],
    timestamp: Date.now(),
  };

  const context: AgentContext = {
    messages: [
      {
        role: "system",
        content: SYSTEM_PROMPT,
        timestamp: Date.now(),
      },
    ],
    tools: [],
  };

  const config: AgentLoopConfig = {
    model: gatewayModel,
    convertToLlm: (messages) => messages.filter(isLlmMessage),
    // 重试交给网关；Agent 进程不重复实现。
    maxRetries: 0,
    toolExecution: "sequential",
    maxTokens: 1024,
    timeoutMs: RUN_TIMEOUT_MS,
    getSteeringMessages: async () => [],
    getFollowUpMessages: async () => [],
  };

  let streamed = "";
  const messages = await runAgentLoop(
    [prompt],
    context,
    config,
    (event) => {
      if (
        event.type === "message_update" &&
        event.assistantMessageEvent.type === "text_delta"
      ) {
        streamed += event.assistantMessageEvent.delta;
        options.onText(event.assistantMessageEvent.delta);
      }
      options.onEvent?.(event);
    },
    options.signal,
    streamFn,
  );

  const lastAssistant = [...messages]
    .reverse()
    .find((message) => message.role === "assistant");

  if (lastAssistant?.role === "assistant" && lastAssistant.stopReason === "error") {
    throw new Error(lastAssistant.errorMessage ?? "model request failed");
  }

  const output = extractText(lastAssistant) || streamed.trim();
  if (!output) {
    throw new Error("model returned an empty answer");
  }
  return output;
}
