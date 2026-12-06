# 作业六验收记录（check.md）

验收日期：2026-12-05  
验收环境：macOS（arm64）+ OrbStack，Docker 29.4.0，Docker Compose v5.1.2  
所有命令在 Compose 文件所在目录执行，密钥从本地 `.env` 读取，记录中不包含真实密钥。

## 1. 四容器健康状态

```text
NAME                          SERVICE      STATUS                   PORTS
pi-agent-stack-agent-1        agent        Up 2 minutes (healthy)   127.0.0.1:8080->8080/tcp
pi-agent-stack-gateway-1      gateway      Up 2 minutes (healthy)   3000/tcp, 4001/tcp, 127.0.0.1:4000->4000/tcp
pi-agent-stack-grafana-1      grafana      Up 2 minutes (healthy)   3000/tcp, 127.0.0.1:8765->8765/tcp
pi-agent-stack-prometheus-1   prometheus   Up 2 minutes (healthy)   127.0.0.1:9090->9090/tcp
```

启动顺序：`gateway` 先 healthy，之后 `agent`，再 `prometheus`，最后 `grafana`，由 `depends_on.condition: service_healthy` 保证。

## 2. 四个宿主机端点响应

| 端点 | HTTP | 响应摘要 |
|-|-|-|
| `http://127.0.0.1:4000/health/liveliness` | 200 | `"I'm alive!"` |
| `http://127.0.0.1:8080/health` | 200 | `{"status":"ok","model":"deepseek-flash","uptime_s":147}` |
| `http://127.0.0.1:9090/-/healthy` | 200 | `Prometheus Server is Healthy.` |
| `http://127.0.0.1:8765/api/health` | 200 | `{"database":"ok","version":"13.3.2",...}` |

## 3. Prometheus 三个抓取任务

```text
agent       up  http://agent:8080/metrics
gateway     up  http://gateway:4000/metrics/
prometheus  up  http://localhost:9090/metrics
```

- 网关抓取使用 `bearer_token_file: /tmp/prometheus-gateway-token`；token 在 Prometheus 容器启动时以 `umask 077` 从 `LITELLM_MASTER_KEY` 写入。
- 不带凭据访问 `GET /metrics` 返回 401；带网关凭据可读取真实 `litellm_*` 指标。
- 网关 `/metrics` 会 307 到 `/metrics/`，抓取配置直接使用带斜杠路径。

## 4. 网关直连验证

```bash
curl -fsS http://127.0.0.1:4000/v1/chat/completions \
  -H "Authorization: Bearer $LITELLM_MASTER_KEY" \
  -H 'Content-Type: application/json' \
  -d '{"model":"deepseek-flash","messages":[{"role":"user","content":"用一句话说明什么是幂等"}],"max_tokens":512}'
```

结果：HTTP 200，`choices[0].message.content` 非空：

> 幂等是指同一个操作执行一次与执行多次所产生的影响和结果完全相同。

`usage`：`prompt_tokens=10`、`completion_tokens=17`、`total_tokens=27`。

## 5. Agent 端到端验收（首次启动）

### 5.1 请求与终态

```bash
curl -fsS http://127.0.0.1:8080/v1/runs \
  -H 'Content-Type: application/json' \
  -d '{"input":"用一句话说明什么是幂等","tenant":"demo"}'
```

- HTTP 202：`{"run_id":"407cfc2a-dfcf-44a8-a3ec-b02b9a3bee99","status":"queued","output":""}`
- `GET /v1/runs/407cfc2a-dfcf-44a8-a3ec-b02b9a3bee99` 轮询到终态：`completed`
- `output`：`幂等是指同一个操作执行一次和执行多次所产生的效果相同。`
- `duration_ms`：412

SSE 接口（可选实现）验证：`GET /v1/runs/{run_id}/events` 依次返回 `status: queued`、`status: running`、`turn`、`text_delta`，终态后结束。

### 5.2 两条指标的前后值

| 指标（PromQL） | 请求前 | 请求后（t+15s） |
|-|-|-|
| `sum(litellm_proxy_total_requests_metric_total{route="/v1/chat/completions"})` | 1 | 2 |
| `sum(agent_runs_total)` | 无样本 | 1 |

本轮请求后两侧计数各 +1，链路打通。Agent `/metrics` 原始样本：

```text
agent_runs_total{status="completed",tenant="demo"} 1
agent_run_duration_ms_count{tenant="demo"} 1
```

### 5.3 Grafana

- 数据源 `Prometheus`（uid `prometheus`，URL `http://prometheus:9090`）自动加载。
- Dashboard `PI Agent Overview`（uid `pi-agent-overview`）自动加载。
- 四个面板均有真实非零数据：Gateway Requests = 2、Gateway Tokens = 79、Agent Runs = 1、Agent Duration（P95）有曲线。

![首次验收 Grafana 看板](docs/screenshots/grafana-dashboard.png)

> 注：该截图已在第 8.2 节复核时重新截取，图片中的数值（`8 / 387 / 5`）是最新状态；本节文字记录的是首次验收当时的实测值。

## 6. down 后重建复验

### 6.1 重建与健康

```bash
docker compose down
docker compose up -d --build
```

- 数据卷保留（未使用 `-v`）。
- 四个容器全部恢复 `healthy`；四个端点再次返回 200。
- 三个 targets 再次全部 `UP`。

### 6.2 运行数据持久化

重建前创建的运行 `407cfc2a-dfcf-44a8-a3ec-b02b9a3bee99` 在重建后仍可查询：

```text
407cfc2a-dfcf-44a8-a3ec-b02b9a3bee99 completed 幂等是指同一个操作执行一次和执行多次所产生的效果相同。
```

`agent_data:/app/data/runs.jsonl` 已持久化历史运行，Agent 启动时会加载。

### 6.3 重建后再次执行 Agent 请求

- HTTP 202：`{"run_id":"0f47a708-8c4a-4432-bcb3-1a35447a2183","status":"queued","output":""}`
- 终态：`completed`，`duration_ms`：601
- `output`：`幂等是指同一个操作执行一次和执行多次对系统状态产生的效果相同。`

| 指标（PromQL） | 请求前 | 请求后（t+10s） |
|-|-|-|
| `sum(litellm_proxy_total_requests_metric_total{route="/v1/chat/completions"})` | 3 | 4 |
| `sum(agent_runs_total)` | 3 | 4 |

补充查询：

- `sum(litellm_total_tokens_metric_total)` = 226
- `histogram_quantile(0.95, sum(agent_run_duration_ms_bucket) by (le))` = 966.67 ms
- Agent 容器 `/metrics`：`agent_runs_total{status="completed",tenant="demo"} 4`、`agent_run_duration_ms_count{tenant="demo"} 4`、`agent_run_duration_ms_sum{tenant="demo"} 2324`（重建后指标重新计数，累计 4 次运行）。

### 6.4 重建后 Grafana

![重建后 Grafana 看板](docs/screenshots/grafana-dashboard-rebuilt.png)

四个面板数值：Gateway Requests = 4、Gateway Tokens = 226、Agent Runs = 4、Duration P95 曲线约 967 ms。

> 注：该截图同样在第 8.2 节复核时重新截取，图片中的数值为 `8 / 387 / 5`；本节文字记录的是此前重建复验当时的实测值。

## 7. Dockerfile、构建上下文与凭据检查（脱敏结论）

| 检查项 | 结论 |
|-|-|
| 构建缓存 | Dockerfile 先 `COPY package.json package-lock.json` 并 `npm ci`，再复制源码；改源码不重复装依赖 |
| 依赖锁定 | `agent/package-lock.json` 已提交，PI `1.0.0` / `pi-ai 1.0.0` / `prom-client 15.1.3` 精确锁定 |
| 镜像瘦身 | 构建阶段 `npm prune --omit=dev`，运行阶段仅复制生产依赖与 `dist`；镜像大小 74,293,533 字节（约 70.9 MiB） |
| 非 root | 运行阶段 `USER node`；`docker compose exec agent id` 输出 `uid=1000(node) gid=1000(node)` |
| 构建上下文 | `agent/.dockerignore` 排除 `node_modules`、`dist`、`.env`、`data`；容器 `/app` 仅含 `package.json`、`dist`、`node_modules`、`data` |
| 厂商密钥隔离 | `agent` 环境变量只有 `GATEWAY_API_KEY`、`GATEWAY_BASE_URL`；`DEEPSEEK_API_KEY` 仅存在于 `gateway` |
| 网关凭据一致性 | 对 Agent 的 `GATEWAY_API_KEY` 与 Gateway 的 `LITELLM_MASTER_KEY` 做哈希比对，结果一致（未打印明文） |
| 监控容器 | `prometheus` 仅持有 `LITELLM_MASTER_KEY`（用于抓取网关指标），`grafana` 无任何模型/网关密钥 |
| 配置挂载 | `gateway/config.yaml`、`prometheus.yml`、Grafana provisioning/看板均为只读挂载；Prometheus 数据目录与 Grafana 数据目录为可写卷 |
| 项目网络 | 四个容器位于 Compose 项目网络 `pi-agent-stack_default`，通过服务名互相访问 |
| 日志 | 四个服务日志均由 Docker 输出到 stdout/stderr，`docker compose logs` 可查看；Prometheus 启动日志显示配置加载成功 |
| 版本管理排除 | `.env`、`agent/node_modules`、`agent/dist`、`data/` 均在 `.gitignore` 中；`.env` 同时被 `.dockerignore` 排除 |

## 8. 当前复核（2026-12-05 23:36–23:45）

复核方式：`docker compose down` → `docker compose up -d --build`（数据卷保留），然后重新执行全部验收项。

| 验收项 | 实际结果 |
|-|-|
| 四容器健康状态 | `gateway`、`agent`、`prometheus`、`grafana` 全部 `healthy`（约 9 秒内达成） |
| 四个宿主机端点 | gateway `I'm alive!`、agent `{"status":"ok","model":"deepseek-flash",...}`、prometheus `Prometheus Server is Healthy.`、grafana `{"database":"ok","version":"13.3.2"}` |
| Prometheus targets | 首轮抓取前 `agent`/`gateway` 为 `unknown`，约 25 秒后三个任务全部 `up` |
| 持久化 | 重建前的 `run_id=7cfb09aa-a0fa-4b96-8b69-3315a860f0fb` 重建后仍可查询（`completed`） |
| Grafana 登录 | `admin` / `admin` 登录返回 200（已用 `grafana cli admin reset-admin-password admin` 复位为默认密码）；看板 `PI Agent Overview` 共 4 个面板 |
| Agent 运行 | `POST /v1/runs` 返回 202，`run_id=e96400c5-d480-4000-9b50-c6031f319ce4`，`status=queued`、`output=""`；终态 `completed`，`duration_ms=533`，`output="幂等是指同一个操作执行一次和执行多次对系统状态产生的效果相同。"` |
| 指标前后值 | 基线：网关 Agent 请求 `1`、Agent 运行数 `1`；运行后 `t+5s`：网关 Agent 请求 `2`、Agent 运行数 `2`（各 +1） |
| 累计指标 | `sum(litellm_total_tokens_metric_total)=109`，`histogram_quantile(0.95, sum(agent_run_duration_ms_bucket) by (le))=975 ms` |
| 凭据隔离 | gateway：`DEEPSEEK_API_KEY` + `LITELLM_MASTER_KEY`；agent：仅 `GATEWAY_API_KEY`；prometheus：仅 `LITELLM_MASTER_KEY`；grafana：无 |
| Agent 运行环境 | `uid=1000(node)`、Node `v22.23.5`、镜像 `74,293,533` 字节、容器 `/app` 仅 `data` `dist` `node_modules` `package.json` |

截图：`docs/screenshots/grafana-dashboard-rebuilt.png`（截取时为 Gateway Requests `2`、Gateway Tokens `109`、Agent Runs `2`，P95 曲线有数据；该文件已在第 8.2 节重新截取，最新数值为 `8 / 387 / 5`）。

### 8.1 复核中发现并处理的问题

1. **Grafana 管理员密码在运行期被改过**，`admin` / `admin` 登录返回 401。已用 `docker compose exec -T grafana grafana cli admin reset-admin-password admin` 复位，`.env`、容器环境变量与实际登录密码重新一致。
2. **重启后 Prometheus 5 分钟 lookback 会返回重启前的旧样本**：重建后立刻取基线读到 `9 / 6`（重启前数据），等待约 5 分钟后旧序列过期，基线回到真实值 `1 / 1`。因此取基线需等待 5 分钟或按 `user_agent` 过滤。
3. **不带过滤的网关计数会包含手工 curl 直连请求**：本次复核期间手工调用了 3 次 `/v1/chat/completions`，使 `sum(litellm_proxy_total_requests_metric_total{route="/v1/chat/completions"})` 短暂为 `4`；改用 `user_agent=~"pi.*"` 后只统计 Agent 发起的请求，前后才稳定为 `1 → 2`。

### 8.2 同步模式验收（2026-12-06）

在 `POST /v1/runs` 上增加同步开关：查询参数 `?wait=true`（或 `wait=1`）或请求体 `{"sync": true}`。同步模式复用同一套运行与指标逻辑，只是等待终态后再响应：成功返回 HTTP 200 与 `completed` + 最终回答，失败返回 HTTP 500 与 `failed` + `error`。

| 场景 | 请求 | 实际结果 |
|-|-|-|
| 同步成功 | `POST /v1/runs?wait=true` | HTTP 200，`status=completed`，`duration_ms=418`，`output="幂等是指同一个操作执行一次和执行多次对系统状态产生的影响相同。"` |
| 同步成功（请求体开关） | `POST /v1/runs` + `{"sync": true}` | HTTP 200，`status=completed`，`duration_ms=334`，`output` 非空 |
| 异步未受影响 | `POST /v1/runs` | HTTP 202，`{"run_id":"2d9fbef5-c922-44cd-a0c3-202caf6bd966","status":"queued","output":""}` |
| 同步失败（网关鉴权） | 临时容器 `GATEWAY_API_KEY=wrong-key` + `?wait=true` | HTTP 500，`status=failed`，`error` 为网关 401 `Authentication Error`，`duration_ms=64` |
| 同步超时 | 临时容器 `RUN_TIMEOUT_MS=1` + `?wait=true` | HTTP 500，`status=failed`，`error="Request timed out."`，`duration_ms=57` |

失败与超时场景使用一次性容器（`--network pi-agent-stack_default`，端口 8098/8099，`--rm`）验证，未改动主栈配置。

受控指标对比（同步 + 异步各一次）：

| 指标（PromQL） | 基线 | 同步后 | 异步后 |
|-|-|-|-|
| `sum(litellm_proxy_total_requests_metric_total{route="/v1/chat/completions",user_agent=~"pi.*"})` | 6 | 7 | 8 |
| `sum(agent_runs_total)` | 3 | 4 | 5 |

补充：`sum(litellm_total_tokens_metric_total)=387`，`histogram_quantile(0.95, sum(agent_run_duration_ms_bucket) by (le))=875 ms`。两张看板截图已重新截取，当前数值为 `8 / 387 / 5`。

## 9. 提交清单对照

| 提交项 | 状态 |
|-|-|
| Compose 文件、Agent 源码与 Dockerfile、依赖锁文件 | 已完成 |
| LiteLLM 配置、Prometheus 配置、Grafana provisioning 与 Dashboard JSON | 已完成 |
| `.env.example`、`.gitignore`、`agent/.dockerignore` | 已完成 |
| README：依赖版本、配置与启动、调用关系、端口表、接口与指标映射、验收方法、工程优化 | 已完成 |
| check.md：健康状态、端点响应、targets、运行终态、指标前后值、Grafana 截图、重建复验 | 已完成 |
| 工程优化至少一项 | 多阶段构建 + 镜像瘦身 + 非 root 运行 + 构建上下文裁剪 |
