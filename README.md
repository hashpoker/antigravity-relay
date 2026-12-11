# antigravity-relay

自己实现的 Antigravity Cloud Code 反代网关。零第三方运行时依赖（只用 Node 22 内置的 http/https/crypto/sqlite），TypeScript 由 `--experimental-strip-types` 直接运行，不需要编译。

- 多协议前端：OpenAI `/v1/chat/completions` & `/v1/responses`、Anthropic `/v1/messages`、Gemini 原生 `/v1beta/models/*`，另有 `/raw/:method` 字节级透传
- 原生透传与严格兼容：Gemini 原生与 `/raw/:method` 零改动透传；OpenAI / Anthropic 端点按 `v1internal` Protobuf schema 干净映射（`parametersJsonSchema`、工具 ID 保持、连续同角色合并、远端图片自动转 `inlineData`）
- 降封号只作用在**调度层与指纹层**，不动 body 语义
- 缓存亲和、并发选号、按账号独立代理、异常换号重试、thinking signature 缓存回放、不断流热加载（`POST /reload` / `SIGHUP`）

## 协议依据与本地解包工具

本仓库默认在 `.gitignore` 中排除了 `evidence/`（不提交本机个人对话与截图），如需在本机复现解包与截图，运行 `npm run unpack` / `npm run evidence` 会自动生成到 `evidence/`：

| 文件（本地生成） | 内容 |
|---|---|
| `evidence/ai-reply.png` | 解包出的 **AI 完整回复截图**（长图，未截断） |
| `evidence/ai-reply.md` | 同一份回复的纯文本 |
| `evidence/conversation.json` | protobuf 字段树、step 类型、文本命中路径、会话索引 |
| `evidence/protocol-fingerprint.json` | 客户端日志里出现过的 `v1internal:*` 端点全集、日志中的 UA 字符串、本机已安装客户端版本与当前配置的 `upstream.userAgent`（便于手动对照更新，无 token） |

对话本体在 `~/.gemini/antigravity/conversations/<uuid>.db` 的 `steps.step_payload`，是 protobuf，客户端不提供 `.proto`。`src/protobuf.ts` 直接按 wire format 解码（varint / length-delimited / group / 递归探测嵌套 message），`tools/unpack.ts` 把 AI 侧正文（`f20.f1`）、思考（`f20.f3`）抽出来，`f20.f8` 是重复渲染会去重。用户消息在 `f19.*`，不导出。

端点与配置：`daily-cloudcode-pa.googleapis.com/v1internal:streamGenerateContent`（主聊天 SSE）、`loadCodeAssist`、`fetchAvailableModels`、`fetchUserInfo`、`retrieveUserQuotaSummary` 等。OAuth 走 `oauth2.googleapis.com/token`，`metadata.ideType = ANTIGRAVITY`。非敏感默认常量在 `config/default.json`；**OAuth `clientId` / `clientSecret` 不内置在仓库中** —— `npm run login` 会在运行时从本机 Antigravity 客户端安装包里提取这对公开凭据（按平台发现 macOS / Linux / Windows 路径）；安装路径非标准或客户端升级导致结构变化时，用 `AGY_CLIENT_ID` / `AGY_CLIENT_SECRET`、`AGY_APP_DIR` / `AGY_OAUTH_CLIENT_FILE` 显式指定。

## 运行

环境要求：**Node.js >= 22.6**（零第三方依赖，无需 `npm install`）。

```bash
# 1. 取号（推荐）：PKCE 授权一次，自动写入 config/accounts.json
npm run login
#    --list 查看本机提取到的 OAuth client（脱敏）；--pair N 切换；--no-browser 只打印 URL
#    --port 8090 指定回调端口（被占用时自动换随机端口）；--check 离线自检（不联网/不开浏览器）
#    非标准安装路径：AGY_APP_DIR=<客户端目录> 或 AGY_OAUTH_CLIENT_FILE=<main.js|app.asar>
#    解析到的公开 client 凭据缓存在 config/.oauth-client-cache.json（首次运行自动加入 .gitignore）
#    凭据手动覆盖：AGY_CLIENT_ID / AGY_CLIENT_SECRET
#    不用取号工具也完全可以：手动填 cp config/accounts.example.json config/accounts.json
#    或用环境变量（优先级高于文件）：AGY_ACCOUNTS_JSON='[{"id":"a1","refresh_token":"1//..."}]'

# 2. 出口代理（如需代理访问 Google 域名）。程序会自动探测常见本地代理端口，
#    也可用 AGY_UPSTREAM_PROXY 显式指定（设为 direct/none 强制直连），或按账号配 proxy 字段
export AGY_UPSTREAM_PROXY=http://127.0.0.1:7897

# 3. 启动（默认监听 http://127.0.0.1:8080）
npm start
```

账号字段：`id / email / refresh_token`，可选 `access_token / expiry / project_id / client_id / client_secret / proxy / userAgent / weight / maxConcurrency / enabled`。`project_id` 不填会自动用 `loadCodeAssist` 发现并缓存；`AGY_PERSIST_TOKENS=1` 才回写文件，默认不碰你的账号文件。

### 手动配置账号（可选，不跑 `npm run login`）

`npm start` 不依赖取号工具，只要账号来源里有账号就能启动。加载优先级：`AGY_ACCOUNTS_JSON` > `cfg.accountsFile`（默认 `config/accounts.json`）+ `cfg.accountsDir`（默认 `config/accounts/*.json`，支持单账号单文件，按 `id` 去重、坏文件自动跳过）；文件内容支持单对象、纯数组或 `{"accounts":[...]}` 形式。

- 只填 `access_token` 也能用（会过期），此时**不需要** `refresh_token`，也不需要 OAuth client 凭据。
- 用 `refresh_token` 时必须提供 client 凭据，三处任选：单账号的 `client_id` / `client_secret`、`config/local.json` 的 `upstream.clientId` / `clientSecret`、或环境变量 `AGY_CLIENT_ID` / `AGY_CLIENT_SECRET`。
- `config/accounts.json` 与 `config/accounts/` 均被 `.gitignore` 排除，不会误提交凭据；修改上述文件或 `config/models.json`、`config/local.json` 时默认 500ms 防抖自动热加载（设 `AGY_NO_WATCH=1` 可关闭）。
- 配置分层：`config/default.json`（默认值）→ `config/local.json` → `AGY_CONFIG` 指向的文件，后者覆盖前者；`upstream`、`scheduler` 等配置块按字段合并，数组（如 `baseUrls`、`apiKeys`）与普通值整体替换。例如只改 UA：`config/local.json` 写 `{"upstream":{"userAgent":"antigravity/x.y.z darwin/arm64"}}`，可先用 `npm run unpack` 对照本机客户端版本。

`npm run login` 会一并写入首次换到的 `access_token` / `expiry` 和该账号的 `client_id` / `client_secret`，首个请求无需立刻再刷 token；重复运行按 email / refresh_token 去重更新，不覆盖其它账号。输出文件 mode 0600、`config/accounts.json` 已被 `.gitignore` 排除，全程不打印 code / token / secret，邮箱脱敏显示。

### 中转站模式：多用户 key

`apiKeys` 支持对象形式，每个 key 独立限流和用量统计：

```json
{
  "apiKeys": [
    { "key": "sk-admin", "name": "admin", "admin": true },
    { "key": "sk-user-a", "name": "alice", "rpm": 60, "concurrent": 2, "dailyTokens": 2000000 },
    { "key": "sk-user-b", "name": "bob", "rpm": 20 }
  ]
}
```

字段：`key`（必填）、`name`（用于 `/metrics` 显示）、`enabled`（默认 true）、`admin`（默认 false，仅管理员 key 可访问 `/metrics`、`/accounts`、`/affinity`、`/keys`、`POST /reload`；本机未配 `apiKeys` 的匿名模式默认具备管理权限）、`rpm`（每分钟请求数，0 = 不限）、`concurrent`（并发数，0 = 不限）、`dailyTokens`（每天 UTC 零点重置的 token 总量，0 = 不限）。字符串形式的旧配置（`"apiKeys": ["sk-legacy"]`）继续有效（默认非 admin）。超限返回 `429` 并带 `Retry-After` 头。

用量异步落盘到 `config/usage.json`（可用 `usageFile` 或 `AGY_USAGE_FILE` 改路径），按 key 的 SHA-256 前 16 位存储，不保存明文 key；鉴权同时支持 `Authorization: Bearer`、`x-api-key`、`x-goog-api-key` 以及 Gemini `?key=` 查询参数。

账号运行期非敏感状态（`project_id` 与未过期的账号/模型冷却时间，不含 token）异步落盘到 `config/runtime-state.json`（可用 `stateFile` 或 `AGY_STATE_FILE` 改路径），重启或热加载时自动恢复。

**安全**：`apiKeys` 为空且 `host` 不是回环地址时，服务在绑定端口前拒绝启动，避免把无鉴权代理暴露到公网。

注意：`dailyTokens` 是「事后计数」，高并发瞬间可能略超额度；按 token 预扣费需要令牌桶，当前未实现。

### 公网部署与反代（HTTPS / SSE）

服务本身仅建议监听 `127.0.0.1:8080`（纯内网 HTTP），公网 HTTPS/TLS 1.3/HTTP2 交给前置反代，并**关闭响应缓冲**以保证 SSE 实时输出：

- **Caddy（自动 HTTPS）**：
  ```caddy
  relay.example.com {
    reverse_proxy 127.0.0.1:8080 {
      flush_interval -1
    }
  }
  ```
- **Nginx**：
  ```nginx
  location / {
    proxy_pass http://127.0.0.1:8080;
    proxy_http_version 1.1;
    proxy_set_header Connection "";
    proxy_buffering off;
    proxy_cache off;
    proxy_read_timeout 600s;
  }
  ```
- **出站代理**：多账号建议按账号配置独立 `proxy`（`http://user:pass@ip:port`），连接层已做 HTTP/1.1 `keepAlive` 复用与流式 `drain` 背压。

## 端点

| 方法 | 路径 | 说明 |
|---|---|---|
| POST | `/v1/chat/completions` | OpenAI Chat，流式/非流式、tools、reasoning、多模态 |
| POST | `/v1/responses` | OpenAI Responses API，流式/非流式、tools、reasoning |
| GET | `/v1/models` | OpenAI 模型列表 |
| POST | `/v1/messages` | Anthropic Messages，含 thinking / tool_use / signature |
| POST | `/v1/messages/count_tokens` | token 估算 |
| POST | `/v1beta/models/{m}:generateContent` | Gemini 原生，**请求体零改动** |
| POST | `/v1beta/models/{m}:streamGenerateContent` | Gemini 原生流式 |
| POST | `/v1beta/models/{m}:countTokens` | token 估算 |
| POST | `/raw/{method}` | 完整 Cloud Code envelope 原样转发，可指定任意 `v1internal` 方法 |
| GET | `/health` | 健康检查（免鉴权） |
| GET | `/metrics` `/accounts` `/affinity` `/keys` | 状态、缓存命中率、账号冷却、选号排序、key 用量（需 `admin: true`） |
| POST | `/reload` | 原地热加载账号、模型映射与 key，不断开在途流（需 `admin: true`，也支持 `SIGHUP` 与文件变更自动热加载） |

## 客户端接入

服务地址默认 `http://127.0.0.1:8080`。未配置 `apiKeys` 时 key 可填任意非空值；配置后填你的 key（支持 `Authorization: Bearer`、`x-api-key`、`x-goog-api-key`、`?key=`）。模型名可用 `config/models.json` 的别名，或 `GET /v1/models` 列出的真实模型名。多轮对话建议带 `x-session-id` 请求头，同一会话会固定到同一账号以提高缓存命中。

| 协议 | Base URL | 常见 SDK 环境变量 |
|---|---|---|
| OpenAI（Chat / Responses） | `http://127.0.0.1:8080/v1` | `OPENAI_BASE_URL`、`OPENAI_API_KEY` |
| Anthropic Messages | `http://127.0.0.1:8080`（SDK 自动拼 `/v1/messages`） | `ANTHROPIC_BASE_URL`、`ANTHROPIC_API_KEY` |
| Gemini 原生 | `http://127.0.0.1:8080`（SDK 自动拼 `/v1beta/models/...`） | 按 SDK 设置 base URL / endpoint，key 走 `x-goog-api-key` 或 `?key=` |

```bash
# OpenAI Chat
curl http://127.0.0.1:8080/v1/chat/completions -H 'Authorization: Bearer sk-xxx' -H 'content-type: application/json' \
  -d '{"model":"gemini-3-flash","messages":[{"role":"user","content":"hi"}],"stream":true}'

# Anthropic Messages
curl http://127.0.0.1:8080/v1/messages -H 'x-api-key: sk-xxx' -H 'anthropic-version: 2023-06-01' -H 'content-type: application/json' \
  -d '{"model":"gemini-3-flash","max_tokens":256,"messages":[{"role":"user","content":"hi"}]}'

# Gemini 原生
curl 'http://127.0.0.1:8080/v1beta/models/gemini-3-flash:generateContent?key=sk-xxx' -H 'content-type: application/json' \
  -d '{"contents":[{"role":"user","parts":[{"text":"hi"}]}]}'
```

接入前请先读末尾「风险」一节：用这个中转接任何客户端都属于同一类条款风险。

## 透传边界

- **Gemini 原生端点**：客户端 body 直接作为 `envelope.request`，对象引用都不换，字段一个不删。`selfcheck` 与 `e2e` 都验证了 `maxOutputTokens`、`safetySettings`、`parametersJsonSchema.$schema`、自定义字段原样到达上游。
- **`/raw/:method`**：调用方自己给整个 envelope，网关只补认证与稳定指纹，不改 body。
- **OpenAI / Claude**：按 Google `v1internal` 严格 Protobuf schema 做语义映射：工具 schema 映射为 `parametersJsonSchema`，保留 `functionCall.id`/`functionResponse.id`、合并连续同角色/多工具返回、公网图片并行拉取并做 10 分钟 / 64 MiB 缓存转 `inlineData`（防 SSRF：连接时校验解析出的 IP，拒绝回环 / 内网 / 链路本地 / CGNAT / 组播地址，重定向逐跳复检、最多 3 跳，单张上限 10 MiB 流式截断）、Claude 开启 thinking 时自动过滤不兼容的采样参数（`temperature` / `top_k` / `top_p < 0.95`），不注入上游不识别的私有字段（避免 400），也不注入 system prompt 或裁剪 tools。

## 降封号：只改调度，不改内容

1. **指纹稳定**：每个账号固定 `User-Agent` / client metadata / `projectId`；`loadCodeAssist`、`fetchAvailableModels`、配额查询全部缓存，低频调用；不随机化任何请求字段，不伪装多个客户端。
2. **字节稳定**：`JSON.stringify` 保序；`requestId` 由会话 + 请求内容哈希推导，重试复用同一个；`sessionId` 由会话 key 推导。上游看到的重试请求与首次请求**字节完全一致**（e2e 有断言）。
3. **缓存命中率**：会话 key = 模型 + systemInstruction + 前 N 条 contents 的稳定哈希；同一会话用 rendezvous hashing 固定到同一账号（哈希不含账号总数，加减一个号只迁移约 1/N 的会话），前缀最近命中的账号加权；同一会话的请求串行化，避免并发把前缀打散。`/metrics` 同时给出粘性命中数与上游真实 `cachedContentTokenCount / promptTokenCount` 命中率。
4. **并发选号**：按「会话亲和 > 前缀局部性 > 当前 inFlight / 上限 > 剩余配额 > 历史错误」打分；每账号有并发上限、配额保护底线（剩余配额 ≤ 5% 时常规选号避开，全池紧张才兜底）、按模型冷却、熔断；不同会话自然分散到不同号。响应头附带 `x-mapped-model` 方便排障。
5. **异常换号重试**：`429` 按原因细分处理——`QUOTA_EXHAUSTED` 给该模型打长冷却（15 分钟或按 `retryDelay`）、`MODEL_CAPACITY_EXHAUSTED` 给该模型打 8 秒短冷却且不扣账号错误数、`RATE_LIMIT_EXCEEDED` 走常规退避；429 / 401 / 403 这类账号级错误在池里还有可用号时立即换号不等待，5xx / 网络错误或全池不可用才退避；客户端已断开（含在会话锁里排队时）不再请求上游，同一 `(账号, 模型, 错误)` 3 秒内并发失败自动去重；401 先强制刷新 token 再换号，连续 3 次 `invalid_grant` 自动标记 `refreshRevoked`（`/accounts` 可见，调度直接跳过，换新 `refresh_token` 后重载自动解除）；4xx 客户端错误不重试也不冷却账号。**首块屏障**：收到第一个有效 chunk 之前不向客户端写任何字节，所以首块前失败可无损换号；一旦已输出则不重放，避免重复内容/重复计费。
6. **Claude Code 兼容**：thinking signature 与 `thoughtSignature` 双向搬运 + LRU 缓存回放，历史里缺 signature 的 `tool_use` 也能补上。

## 模型映射

`config/models.json`：`aliases`（精确别名）、`rules`（正则）、`fallbacks`（可选模型降级链，默认空；仅主模型全号耗尽且未输出时按序切换）、`passthroughUnknown`（未知模型原样放行）、`thinkingSuffixes`。`fetchAvailableModels` 发现的模型会并入 `/v1/models`。映射只改模型名，不改请求内容。

## Benchmark（黑盒）

`bench/run.ts` 是纯执行器：**不含任何用例答案、不针对用例做分支**，只按用例里声明的结构断言判定（status / header / JSON path / SSE 关键字 / 正则 / 延迟）。用例放 `bench/cases/`（`.json` 或 `.mjs`），格式见文件头注释和 `bench/examples/smoke.json`。

```bash
npm run bench -- --dry-run              # 只校验用例格式
npm run bench -- --total 21 --pass 15  # 21 个槽位 / 过 15 判定
AGY_BENCH_BASE=http://127.0.0.1:8080 npm run bench
```

用例不足 21 个时报告 `PENDING_CASES`，不会伪造通过。报告落在 `evidence/benchmark-report.json`。

## 验证

```bash
npm run selfcheck          # node:test 59 项：协议字段、透传、指纹稳定性、调度、会话锁超时/取消、持久化、熔断、多文件账号、降级链、protobuf
npm run e2e                # node:test 14 项：本地 mock 上游，三协议 + /v1/responses + 流式 + 换号 + 鉴权/热加载/响应头（单跑某项：node --test --test-name-pattern="关键字" --experimental-strip-types --no-warnings tools/e2e.ts）
npm run typecheck          # tsc --noEmit 类型检查（需先 npm install 装开发依赖 typescript / @types/node；运行时仍零依赖）
npm run login -- --check   # 取号工具离线自检：跨平台凭据发现、回调端口兜底、路径/忽略规则
npm run unpack             # 解包真实对话（--id / --db / --all）
npm run evidence           # 生成完整回复截图（Chrome headless，按实测页高截取）
```

## 风险

这条链路调用非官方 Cloud Code 内部接口。按 **2026-12-01 更新的 Antigravity 附加服务条款第 6 条**，在官方运行时之外使用 OAuth 凭据、把 harness 当作裸模型代理、以及共享 / 聚合（pooling）个人额度，均属**明令禁止**；命中后返回 `403 TOS_VIOLATION` 并停用 Antigravity（及 Gemini CLI）权限、提供申诉通道，按新条款不再牵连整个 Google 账号。2026-11 已有针对反代与切号工具的批量清理。

本项目做的指纹稳定、缓存亲和、并发控制只降低流量层的异常特征，**改变不了条款定性**；检测位于服务端接口之后，本地请求头与调用节奏无法规避。请只用自己可控的备用账号，别放生产凭据；日志默认脱敏 token 与邮箱。

合规替代：用**未修改的官方运行时**走受支持接口（`agy -p` 无头 CLI、`agy acp` 接入编辑器 UI、被其它 harness 当 tool / subagent 调用），或直接用 AI Studio / Gemini Enterprise 的**按量 API key** —— 后者可任意并发、多 key 池化、三协议转换，代价是按 token 付费。注意订阅额度本身不允许从程序调用，这是「既使用订阅额度又合规」不成立的根因；把上游换成按量 API 时，本仓库的调度器、协议层与 benchmark 框架均可保留。
