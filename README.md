# antigravity-relay

自己实现的 Antigravity Cloud Code 反代网关。零第三方运行时依赖（只用 Node 22 内置的 http/https/crypto/sqlite），TypeScript 由 `--experimental-strip-types` 直接运行，不需要编译。

- 三协议前端：OpenAI `/v1/chat/completions`、Anthropic `/v1/messages`、Gemini 原生 `/v1beta/models/*`，另有 `/raw/:method` 字节级透传
- 完全透传：不裁剪、不重写、不注入任何请求内容字段（`safetySettings` / `tools` / `generationConfig` / 私有 schema / 未知字段全部保留）
- 降封号只作用在**调度层与指纹层**，不动 body 语义
- 缓存亲和、并发选号、异常换号重试、thinking signature 缓存回放
- 附带真实 Antigravity 对话的 protobuf 解包器与 AI 完整回复截图

## 协议依据（不是抄文档，是本机解包出来的）

`evidence/` 里的东西都来自这台机器上 Antigravity 客户端的真实数据，只读采集：

| 文件 | 内容 |
|---|---|
| `evidence/ai-reply.png` | 解包出的 **AI 完整回复截图**（长图，未截断） |
| `evidence/ai-reply.md` | 同一份回复的纯文本 |
| `evidence/conversation.json` | protobuf 字段树、step 类型、文本命中路径、会话索引 |
| `evidence/protocol-fingerprint.json` | 客户端日志里出现过的 `v1internal:*` 端点全集（只有 URL，无 token） |

对话本体在 `~/.gemini/antigravity/conversations/<uuid>.db` 的 `steps.step_payload`，是 protobuf，客户端不提供 `.proto`。`src/protobuf.ts` 直接按 wire format 解码（varint / length-delimited / group / 递归探测嵌套 message），`tools/unpack.ts` 把 AI 侧正文（`f20.f1`）、思考（`f20.f3`）抽出来，`f20.f8` 是重复渲染会去重。用户消息在 `f19.*`，按要求不导出。

真实端点确认：`daily-cloudcode-pa.googleapis.com/v1internal:streamGenerateContent`（主聊天 SSE）、`loadCodeAssist`、`fetchAvailableModels`、`fetchUserInfo`、`retrieveUserQuotaSummary`、`onboardUser` 等。OAuth 走 `oauth2.googleapis.com/token`，`metadata.ideType = ANTIGRAVITY`。这些常量都在 `config/default.json`，可改，不写死在代码里。

## 运行

```bash
# 1. 账号（等提供）
cp config/accounts.example.json config/accounts.json
# 或用环境变量：AGY_ACCOUNTS_JSON='[{"id":"a1","refresh_token":"1//..."}]'

# 2. 出口代理（本机 Google 域名需要）。程序会自动探测可用代理，
#    也可用 AGY_UPSTREAM_PROXY 显式指定；apiKeys 建议生产环境配置
export AGY_UPSTREAM_PROXY=http://127.0.0.1:7897

# 3. 启动
npm start
```

账号字段：`id / email / refresh_token`，可选 `access_token / expiry / project_id / client_id / client_secret / userAgent / weight / maxConcurrency / enabled`。`project_id` 不填会自动用 `loadCodeAssist` 发现并缓存；`AGY_PERSIST_TOKENS=1` 才回写文件，默认不碰你的账号文件。

### 中转站模式：多用户 key

`apiKeys` 支持对象形式，每个 key 独立限流和用量统计：

```json
{
  "apiKeys": [
    { "key": "sk-user-a", "name": "alice", "rpm": 60, "concurrent": 2, "dailyTokens": 2000000 },
    { "key": "sk-user-b", "name": "bob", "rpm": 20 }
  ]
}
```

字段：`key`（必填）、`name`（用于 `/metrics` 显示）、`enabled`（默认 true）、`rpm`（每分钟请求数，0 = 不限）、`concurrent`（并发数，0 = 不限）、`dailyTokens`（每天 UTC 零点重置的 token 总量，0 = 不限）。字符串形式的旧配置（`"apiKeys": ["sk-legacy"]`）继续有效。

用量落在 `config/usage.json`（可用 `usageFile` 或 `AGY_USAGE_FILE` 改路径），按 key 的 SHA-256 前 16 位存储，不保存明文 key。`/metrics` 返回每个 key 的累计 token、今日 token、请求数和在途并发；`/keys` 端点单独返回 key 列表。两者都需要通过鉴权（带任意有效 key）。

**安全**：`apiKeys` 为空且 `host` 不是回环地址时，服务拒绝启动，避免把无鉴权代理暴露到公网。

注意：`dailyTokens` 是「事后计数」，高并发瞬间可能略超额度；按 token 预扣费需要令牌桶，当前未实现。

## 端点

| 方法 | 路径 | 说明 |
|---|---|---|
| POST | `/v1/chat/completions` | OpenAI，流式/非流式、tools、reasoning、多模态 |
| GET | `/v1/models` | OpenAI 模型列表 |
| POST | `/v1/messages` | Anthropic，含 thinking / tool_use / signature |
| POST | `/v1/messages/count_tokens` | token 估算 |
| POST | `/v1beta/models/{m}:generateContent` | Gemini 原生，**请求体零改动** |
| POST | `/v1beta/models/{m}:streamGenerateContent` | Gemini 原生流式 |
| POST | `/v1beta/models/{m}:countTokens` | token 估算 |
| POST | `/raw/{method}` | 完整 Cloud Code envelope 原样转发，可指定任意 `v1internal` 方法 |
| GET | `/health` `/metrics` `/accounts` `/affinity` | 状态、缓存命中率、账号冷却、选号排序 |

## 完全透传的边界

- **Gemini 原生端点**：客户端 body 直接作为 `envelope.request`，对象引用都不换，字段一个不删。`selfcheck` 与 `e2e` 都验证了 `maxOutputTokens`、`safetySettings`、`parametersJsonSchema.$schema`、自定义字段原样到达上游。
- **`/raw/:method`**：调用方自己给整个 envelope，网关只补认证与稳定指纹，不改 body。
- **OpenAI / Claude**：协议不同必须做语义映射。所有已识别字段都映射；未识别字段不丢弃 —— 顶层进 `request.xRelayPassthrough`，消息/工具/生成配置的额外字段原样保留在对应对象上。不注入 system prompt，不清洗 schema，不裁剪 tools。

## 降封号：只改调度，不改内容

1. **指纹稳定**：每个账号固定 `User-Agent` / client metadata / `projectId`；`loadCodeAssist`、`fetchAvailableModels`、配额查询全部缓存，低频调用；不随机化任何请求字段，不伪装多个客户端。
2. **字节稳定**：`JSON.stringify` 保序；`requestId` 由会话 + 请求内容哈希推导，重试复用同一个；`sessionId` 由会话 key 推导。上游看到的重试请求与首次请求**字节完全一致**（e2e 有断言）。
3. **缓存命中率**：会话 key = 模型 + systemInstruction + 前 N 条 contents 的稳定哈希；同一会话用 rendezvous hashing 固定到同一账号，前缀最近命中的账号加权；同一会话的请求串行化，避免并发把前缀打散。`/metrics` 同时给出粘性命中数与上游真实 `cachedContentTokenCount / promptTokenCount` 命中率。
4. **并发选号**：按「会话亲和 > 前缀局部性 > 当前 inFlight / 上限 > 剩余配额 > 历史错误」打分；每账号有并发上限、按模型冷却、熔断；不同会话自然分散到不同号。
5. **异常换号重试**：429/配额、401、403、5xx、网络/超时分类处理并冷却对应账号，指数退避 + jitter，尊重 `Retry-After`；401 先强制刷新 token 再换号；4xx 客户端错误不重试。**首块屏障**：收到第一个有效 chunk 之前不向客户端写任何字节，所以首块前失败可无损换号；一旦已输出则不重放，避免重复内容/重复计费。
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
npm run selfcheck   # 53/53：协议字段、透传、指纹稳定性、调度、protobuf
npm run e2e         # 20/20：本地 mock 上游，三协议 + 流式 + 换号 + 粘性
npm run unpack      # 解包真实对话（--id / --db / --all）
npm run evidence    # 生成完整回复截图（Chrome headless，按实测页高截取）
```

## 风险

这条链路是非官方 Cloud Code 内部接口，账号有被限流/封禁风险，Google 可随时变更。请只用自己可控的备用账号，别放生产凭据。日志默认脱敏 token 与邮箱。
