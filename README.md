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
| `evidence/protocol-fingerprint.json` | 客户端日志里出现过的 `v1internal:*` 端点全集（只有 URL，无 token） |

对话本体在 `~/.gemini/antigravity/conversations/<uuid>.db` 的 `steps.step_payload`，是 protobuf，客户端不提供 `.proto`。`src/protobuf.ts` 直接按 wire format 解码（varint / length-delimited / group / 递归探测嵌套 message），`tools/unpack.ts` 把 AI 侧正文（`f20.f1`）、思考（`f20.f3`）抽出来，`f20.f8` 是重复渲染会去重。用户消息在 `f19.*`，不导出。

端点与配置：`daily-cloudcode-pa.googleapis.com/v1internal:streamGenerateContent`（主聊天 SSE）、`loadCodeAssist`、`fetchAvailableModels`、`fetchUserInfo`、`retrieveUserQuotaSummary` 等。OAuth 走 `oauth2.googleapis.com/token`，`metadata.ideType = ANTIGRAVITY`。非敏感默认常量在 `config/default.json`；**OAuth `clientId` / `clientSecret` 不内置在仓库中**，请按下方「运行」章节通过环境变量或本地配置传入。

## 运行

环境要求：**Node.js >= 22.6**（零第三方依赖，无需 `npm install`）。

```bash
# 1. 账号（参考 config/accounts.example.json）
cp config/accounts.example.json config/accounts.json
# 或用环境变量：AGY_ACCOUNTS_JSON='[{"id":"a1","refresh_token":"1//..."}]'

# 2. OAuth Client（若通过 refresh_token 刷新 token，必须提供；直接传 access_token 则可省略）
#    可通过环境变量传入，或写在 config/local.json 的 upstream / 单账号字段 client_id & client_secret
export AGY_CLIENT_ID='...'
export AGY_CLIENT_SECRET='...'

# 3. 出口代理（如需代理访问 Google 域名）。程序会自动探测常见本地代理端口，
#    也可用 AGY_UPSTREAM_PROXY 显式指定（设为 direct/none 强制直连），或按账号配 proxy 字段
export AGY_UPSTREAM_PROXY=http://127.0.0.1:7897

# 4. 启动（默认监听 http://127.0.0.1:8080）
npm start
```

账号字段：`id / email / refresh_token`，可选 `access_token / expiry / project_id / client_id / client_secret / proxy / userAgent / weight / maxConcurrency / enabled`。`project_id` 不填会自动用 `loadCodeAssist` 发现并缓存；`AGY_PERSIST_TOKENS=1` 才回写文件，默认不碰你的账号文件。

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
| POST | `/reload` | 原地热加载账号与 key，不断开在途流（需 `admin: true`，也支持 `SIGHUP`） |

## 透传边界

- **Gemini 原生端点**：客户端 body 直接作为 `envelope.request`，对象引用都不换，字段一个不删。`selfcheck` 与 `e2e` 都验证了 `maxOutputTokens`、`safetySettings`、`parametersJsonSchema.$schema`、自定义字段原样到达上游。
- **`/raw/:method`**：调用方自己给整个 envelope，网关只补认证与稳定指纹，不改 body。
- **OpenAI / Claude**：按 Google `v1internal` 严格 Protobuf schema 做语义映射：工具 schema 映射为 `parametersJsonSchema`，保留 `functionCall.id`/`functionResponse.id`、合并连续同角色/多工具返回、公网图片并行拉取并做 10 分钟 / 64 MiB 缓存转 `inlineData`、Claude 开启 thinking 时自动过滤不兼容的采样参数（`temperature` / `top_k` / `top_p < 0.95`），不注入上游不识别的私有字段（避免 400），也不注入 system prompt 或裁剪 tools。

## 降封号：只改调度，不改内容

1. **指纹稳定**：每个账号固定 `User-Agent` / client metadata / `projectId`；`loadCodeAssist`、`fetchAvailableModels`、配额查询全部缓存，低频调用；不随机化任何请求字段，不伪装多个客户端。
2. **字节稳定**：`JSON.stringify` 保序；`requestId` 由会话 + 请求内容哈希推导，重试复用同一个；`sessionId` 由会话 key 推导。上游看到的重试请求与首次请求**字节完全一致**（e2e 有断言）。
3. **缓存命中率**：会话 key = 模型 + systemInstruction + 前 N 条 contents 的稳定哈希；同一会话用 rendezvous hashing 固定到同一账号，前缀最近命中的账号加权；同一会话的请求串行化，避免并发把前缀打散。`/metrics` 同时给出粘性命中数与上游真实 `cachedContentTokenCount / promptTokenCount` 命中率。
4. **并发选号**：按「会话亲和 > 前缀局部性 > 当前 inFlight / 上限 > 剩余配额 > 历史错误」打分；每账号有并发上限、按模型冷却、熔断；不同会话自然分散到不同号。
5. **异常换号重试**：429/配额、401、403、5xx、网络/超时分类处理并冷却对应账号，指数退避 + jitter，尊重 `Retry-After`；401 先强制刷新 token 再换号，连续 3 次 `invalid_grant` 自动标记 `refreshRevoked`（`/accounts` 可见，调度直接跳过，换新 `refresh_token` 后 `POST /reload` 自动解除）；4xx 客户端错误不重试也不冷却账号。**首块屏障**：收到第一个有效 chunk 之前不向客户端写任何字节，所以首块前失败可无损换号；一旦已输出则不重放，避免重复内容/重复计费。
6. **Claude Code 兼容**：thinking signature 与 `thoughtSignature` 双向搬运 + LRU 缓存回放，历史里缺 signature 的 `tool_use` 也能补上。

## 模型映射

`config/models.json`：`aliases`（精确别名）、`rules`（正则）、`passthroughUnknown`（未知模型原样放行）、`thinkingSuffixes`。`fetchAvailableModels` 发现的模型会并入 `/v1/models`。映射只改模型名，不改请求内容。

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
npm run selfcheck   # 64/64：协议字段、透传、指纹稳定性、调度、持久化、熔断、protobuf
npm run e2e         # 35/35：本地 mock 上游，三协议 + /v1/responses + 流式 + 换号 + 鉴权/热加载
npm run unpack      # 解包真实对话（--id / --db / --all）
npm run evidence    # 生成完整回复截图（Chrome headless，按实测页高截取）
```

## 风险

这条链路是非官方 Cloud Code 内部接口，账号有被限流/封禁风险，Google 可随时变更。请只用自己可控的备用账号，别放生产凭据。日志默认脱敏 token 与邮箱。
