# PI Agent 四容器部署（Docker Compose）

用 Docker Compose 一次启动 `gateway → agent → prometheus → grafana` 四个容器，验收 PI Agent 经 LiteLLM 调用上游模型的完整链路，并在 Prometheus / Grafana 中观察本轮运行数据。

## 1. 调用关系

```text
宿主机 curl
   │  POST http://127.0.0.1:8080/v1/runs
   ▼
agent (PI Agent HTTP 服务, :8080)
   │  OpenAI 兼容流式请求，Bearer GATEWAY_API_KEY
   ▼
gateway (LiteLLM, :4000)  ──►  deepseek/deepseek-chat（上游 OpenAI 兼容接口）
   │  /metrics/（Bearer token）
   ▼
prometheus (:9090) ── 抓取 gateway / agent / 自身
   │  查询
   ▼
grafana (:8765) ── provisioning 数据源 + PI Agent Overview 看板
```

- 容器内地址固定：Agent 使用 `http://gateway:4000`，Prometheus 抓取 `gateway:4000/metrics/` 与 `agent:8080/metrics`，Grafana 数据源为 `http://prometheus:9090`。
- 厂商密钥 `DEEPSEEK_API_KEY` 只注入 `gateway`；Agent 只持有网关凭据 `GATEWAY_API_KEY`（取值等于 `LITELLM_MASTER_KEY`）。

## 2. 依赖与镜像版本

| 组件 | 版本 / 镜像 | 说明 |
|-|-|-|
| PI Agent | `@earendil-works/pi-agent-core` **1.0.0**、`@earendil-works/pi-ai` **1.0.0** | 满足课程 PI ≥ 0.87.x 基线；版本精确锁定，提交 `agent/package-lock.json` |
| Node.js | `node:22-alpine`（容器内 v22.23.5） | 满足 Node ≥ 22.19 |
| LiteLLM | `ghcr.io/berriai/litellm:main-stable` | 官方镜像，配置文件只读挂载 |
| Prometheus | `prom/prometheus:latest`（容器内 3.16.0） | 三个抓取任务 |
| Grafana | `grafana/grafana:latest`（容器内 13.3.2） | provisioning 数据源与看板 |
| prom-client | 15.1.3 | Agent 指标导出 |
| Docker / Compose | 29.4.0 / v5.1.2 | 本机验收环境 |

## 3. 端口表

| Compose 服务 | 职责 | 容器端口 | 宿主机默认地址 | 端口变量 |
|-|-|-|-|-|
| `gateway` | LiteLLM 模型网关 | 4000 | `http://127.0.0.1:4000` | `GATEWAY_PORT` |
| `agent` | PI Agent HTTP 服务 | 8080 | `http://127.0.0.1:8080` | `AGENT_PORT` |
| `prometheus` | 指标抓取与查询 | 9090 | `http://127.0.0.1:9090` | `PROMETHEUS_PORT` |
| `grafana` | 监控看板 | 8765 | `http://127.0.0.1:8765` | `GRAFANA_PORT` |

所有端口都绑定在宿主机 `127.0.0.1`。若 8765 被占用，把 `.env` 中的 `GRAFANA_PORT` 改为 `8766`，验收命令同步替换。

## 4. 配置与启动

```bash
cp .env.example .env
# 编辑 .env，填入 LITELLM_MASTER_KEY、DEEPSEEK_API_KEY、GRAFANA_ADMIN_PASSWORD
docker compose up -d --build
docker compose ps
```

`.env` 关键项：

| 变量 | 用途 | 注入位置 |
|-|-|-|
| `LITELLM_MASTER_KEY` | 网关管理密钥，同时作为 Agent 的 `GATEWAY_API_KEY` 与 Prometheus 抓取凭据 | gateway / agent / prometheus |
| `DEEPSEEK_API_KEY` | 上游模型密钥 | 仅 gateway |
| `GRAFANA_ADMIN_PASSWORD` | 映射为 `GF_SECURITY_ADMIN_PASSWORD` | grafana |
| `AGENT_MODEL` | Agent 请求的逻辑模型名，默认 `deepseek-flash` | agent |
| `RUN_TIMEOUT_MS` | 单次模型请求超时，默认 60000 ms | agent |

停止全部服务：

```bash
docker compose down          # 保留数据卷
docker compose down -v       # 连数据卷一起删除
```

## 5. 接口

### 5.1 LiteLLM 网关

| 接口 | 说明 |
|-|-|
| `GET /health/liveliness` | 存活探针，返回 200 |
| `POST /v1/chat/completions` | OpenAI 兼容对话接口，需 `Authorization: Bearer $LITELLM_MASTER_KEY` |
| `GET /metrics/` | Prometheus 指标，需同一网关凭据；带斜杠可避免 307 重定向 |

```bash
set -a; . ./.env; set +a
curl -fsS http://127.0.0.1:4000/v1/chat/completions \
  -H "Authorization: Bearer $LITELLM_MASTER_KEY" \
  -H 'Content-Type: application/json' \
  -d '{"model":"deepseek-flash","messages":[{"role":"user","content":"用一句话说明什么是幂等"}],"max_tokens":512}'

curl -fsSL -H "Authorization: Bearer $LITELLM_MASTER_KEY" \
  http://127.0.0.1:4000/metrics/
```

### 5.2 PI Agent

| 接口 | 说明 |
|-|-|
| `GET /health` | 返回 200 与 `{"status":"ok"}` |
| `POST /v1/runs` | 接收 `input`、`tenant`。默认异步执行，返回 202 与 `run_id`、`status`、`output`；加 `?wait=true` 或 `{"sync": true}` 为同步执行，等终态后返回 200（`completed` + 最终回答）或 500（`failed` + `error`） |
| `GET /v1/runs/{run_id}` | 查询状态与结果，终态为 `completed` / `failed` |
| `GET /v1/runs/{run_id}/events` | SSE 事件流（可选实现），含 `status`、`text_delta`、`done` |
| `GET /metrics` | Prometheus 文本格式指标 |

```bash
curl -fsS http://127.0.0.1:8080/v1/runs \
  -H 'Content-Type: application/json' \
  -d '{"input":"用一句话说明什么是幂等","tenant":"demo"}'

curl -fsS http://127.0.0.1:8080/v1/runs/<run_id>
curl -N http://127.0.0.1:8080/v1/runs/<run_id>/events

# 同步执行：等待终态，成功返回 200 与 completed + 最终回答，失败返回 500 与 error
curl -fsS 'http://127.0.0.1:8080/v1/runs?wait=true' \
  -H 'Content-Type: application/json' \
  -d '{"input":"用一句话说明什么是幂等","tenant":"demo"}'
```

运行数据通过 `agent_data:/app/data` 卷持久化到 `runs.jsonl`，容器重建后仍可查询历史运行。

### 5.3 指标映射

Agent 指标（必须项）：

| 指标 | 类型 | 含义 |
|-|-|-|
| `agent_runs_total{status,tenant}` | Counter | 运行次数，按终态与租户区分 |
| `agent_run_duration_ms{tenant}` | Histogram | 单次运行耗时（毫秒），含 `_bucket` / `_sum` / `_count` |
| `agent_runs_in_flight` | Gauge | 当前进行中的运行数 |

网关指标（Dashboard 实际使用，名称以 LiteLLM 输出为准）：

| 指标 | 含义 |
|-|-|
| `litellm_proxy_total_requests_metric_total{route="/v1/chat/completions"}` | 网关业务请求数 |
| `litellm_total_tokens_metric_total` | 网关 Token 用量 |

## 6. 监控配置

### Prometheus

- 抓取任务：`gateway`（`gateway:4000/metrics/`，Bearer token）、`agent`（`agent:8080/metrics`）、`prometheus`（`localhost:9090`），间隔 15s。
- 网关 token：容器启动时把 `LITELLM_MASTER_KEY` 以 `umask 077` 写入 `/tmp/prometheus-gateway-token`，配置使用 `bearer_token_file` 读取；无需把凭据文件放进仓库。
- 数据目录 `/prometheus` 使用命名卷持久化，健康检查 `/-/healthy`。

### Grafana

- `GF_SERVER_HTTP_ADDR=0.0.0.0`、`GF_SERVER_HTTP_PORT=8765`。
- Provisioning 自动加载 Prometheus 数据源（`http://prometheus:9090`）和 `PI Agent Overview` 看板。
- 看板四个面板：Gateway Requests、Gateway Tokens、Agent Runs、Agent Duration（P95）/ Failures。

本机已改回默认账号密码：用户名 `admin`，密码 `admin`（`.env` 中 `GRAFANA_ADMIN_PASSWORD=admin`，仍通过 `GF_SECURITY_ADMIN_PASSWORD` 注入）。

## 7. 验收命令

```bash
docker compose ps
curl -fsS http://127.0.0.1:4000/health/liveliness
curl -fsS http://127.0.0.1:8080/health
curl -fsS http://127.0.0.1:9090/-/healthy
curl -fsS http://127.0.0.1:8765/api/health

curl -fsS http://127.0.0.1:9090/api/v1/targets

# 记录基线
curl -fsS -G http://127.0.0.1:9090/api/v1/query \
  --data-urlencode 'query=sum(litellm_proxy_total_requests_metric_total{route="/v1/chat/completions"})'
curl -fsS -G http://127.0.0.1:9090/api/v1/query \
  --data-urlencode 'query=sum(agent_runs_total)'

# 发起一次真实 Agent 请求
curl -fsS http://127.0.0.1:8080/v1/runs \
  -H 'Content-Type: application/json' \
  -d '{"input":"用一句话说明什么是幂等","tenant":"demo"}'

# 轮询终态；随后再次查询上面两条 PromQL，两个计数应各增加 1
curl -fsS http://127.0.0.1:8080/v1/runs/<run_id>

# 同步执行（可选）：一次请求直接拿到 completed 与最终回答
curl -fsS 'http://127.0.0.1:8080/v1/runs?wait=true' \
  -H 'Content-Type: application/json' \
  -d '{"input":"用一句话说明什么是幂等","tenant":"demo"}'
```

### 7.1 本次实际结果（2026-12-06，含同步模式）

| 验收项 | 实际结果 |
|-|-|
| 四容器健康状态 | `gateway`、`agent`、`prometheus`、`grafana` 全部 `healthy` |
| 四个宿主机端点 | 4000 / 8080 / 9090 / 8765 四个探针均返回 HTTP 200，Grafana `database=ok` |
| Prometheus targets | `gateway`、`agent`、`prometheus` 三个任务全部 `UP` |
| Agent 同步运行 | `POST /v1/runs?wait=true` 返回 HTTP 200，`status=completed`，`duration_ms=418`，`output` 非空 |
| Agent 异步运行 | `POST /v1/runs` 返回 HTTP 202，`run_id=f95c47e6-c433-44b6-bb9f-f329269d482c`；轮询终态 `completed`，`duration_ms=457`，`output` 非空 |
| 指标前后值 | 网关 Agent 请求 `6 → 7 → 8`，Agent 运行数 `3 → 4 → 5`（同步、异步各 +1） |
| 同步失败与超时 | 网关凭据错误 → HTTP 500 + `status=failed` + 网关 401 错误；`RUN_TIMEOUT_MS=1` → HTTP 500 + `status=failed` + `Request timed out.` |
| Grafana 看板 | Gateway Requests `8`、Gateway Tokens `387`、Agent Runs `5`、Duration P95 `875 ms` |
| 重建复验 | `docker compose down` 后 `up -d --build`，四容器约 9 秒内恢复健康、targets 全部 UP、历史运行仍可查询 |

> 注意：容器重启后 LiteLLM 与 Agent 的进程内计数会归零，且 Prometheus 的 5 分钟 lookback 会在重启后短暂返回重启前的旧样本；取基线前请等 5 分钟，或用 `user_agent=~"pi.*"` 只统计 Agent 发起的网关请求（手工 curl 直连网关也会计入不带过滤的总数）。

截图：[首次验收](docs/screenshots/grafana-dashboard.png)、[重建后验收](docs/screenshots/grafana-dashboard-rebuilt.png)。

完整验收记录（健康状态、端点响应、targets、指标前后值、截图、重建复验）见 [check.md](check.md)。

## 8. 工程优化

要求至少完成一项，本项目完成 5 项，改动位置与实测如下。

1. **多阶段构建 + 依赖缓存**（`agent/Dockerfile`）
   - 第 2 行 `FROM node:22-alpine AS build`（构建阶段）、第 13 行 `FROM node:22-alpine AS runtime`（运行阶段）
   - 第 5-6 行先复制 `package.json` / `package-lock.json` 并执行 `npm ci`，第 8-10 行再复制 `tsconfig.json`、`src` 并编译；只改源码不会重装依赖（再次构建实测 `#7 CACHED` ～ `#11 CACHED`）
   - 第 19-21 行仅从构建阶段复制 `package.json`、`node_modules`、`dist`
2. **镜像瘦身**（`agent/Dockerfile` 第 10、19-21 行）
   - 第 10 行 `npm prune --omit=dev` 去掉 `typescript`、`@types/node` 等开发依赖；运行阶段只保留生产依赖与 `dist`（容器 `/app` 仅 `data`、`dist`、`node_modules`、`package.json`，`node_modules` 共 52 个包）
   - 实测对比：单阶段、不裁剪开发依赖的对照构建 `docker image inspect` Size = 97,295,706 字节（`docker images` 显示 426 MB）；当前镜像 Size = 74,293,728 字节（约 70.9 MiB，`docker images` 显示 357 MB），压缩后减少约 23 MB（-23.6%）
3. **非 root 运行**（`agent/Dockerfile` 第 19-21、23、25 行）
   - 产物以 `--chown=node:node` 复制，第 23 行 `chown node:node /app/data`，第 25 行 `USER node`
   - 容器内实测 `id` = `uid=1000(node) gid=1000(node) groups=1000(node)`
4. **构建上下文裁剪**（`agent/.dockerignore` 第 1-9 行）：排除 `node_modules`、`dist`、`.env`、`.env.*`、`data`、`.git`，宿主机依赖与密钥不进入镜像
5. **运行数据持久化**（`docker-compose.yml` 第 37、107 行）：`agent_data` 卷挂载 `/app/data`，`runs.jsonl` 支持容器重建后查询历史运行

## 9. 安全与脱敏

- `.env`、`agent/node_modules`、`agent/dist`、`data/` 已加入 `.gitignore`；`.env` 与本地凭据文件同时被 `.dockerignore` 排除在构建上下文之外。
- 厂商密钥仅出现在 `gateway` 容器的环境变量中；Agent 只能访问网关。
- Prometheus 的网关 token 在容器启动时写入容器内 0600 文件，不挂载宿主机明文凭据文件。
- 本文档与 `check.md` 只记录变量名、配置结论和脱敏后的响应内容，不包含任何真实密钥。
