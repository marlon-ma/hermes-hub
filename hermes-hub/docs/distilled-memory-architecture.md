# Distilled Memory — 完整架构图与说明

**版本：** 2026-08-08 · 基于 `hermes-hub/runtime-worker/personal_import/`（distill.py, engines.py, gate.py, memorydb.py, pipeline.py, chunker.py, secretfilter.py）+ Hub 侧 `/api/personal/memories` + `components/memory-workspace.tsx`
**一句话：** 你上传的 AI 对话档案 → 两个模型轮流读并打分 → 一道代码闸门决定谁能留下 → 存进你容器里的 SQLite → Hub 实时读出来展示（分类 + 星星）。

---

## 1. 端到端流程图

```mermaid
flowchart TD
    U[User drops export zip<br/>ChatGPT / Claude / Gemini] -->|POST /api/personal/import/upload| API
    API[Hub upload route] -->|creates job row| SB[(Supabase<br/>personal_import_jobs)]
    SB -->|worker claims| W[runtime-worker]
    W -->|docker exec python3 -m personal_import| C1[Container<br/>/opt/data]

    subgraph Container [Personal container — the only data home]
        A[archive: unzip conversations] --> AD[(archive.db<br/>raw conversations, searchable)]
        AD --> CH[chunker: split into chunks]
        CH --> E[Extractor 模型①<br/>extract 0-5 candidates per conversation]
        E --> CD[candidates + kind / confidence / durability / importance]
        CD --> D[dedupe same batch]
        D --> CU[Curator 模型②<br/>retain or drop · may adjust scores]
        CU --> G[Gate 确定性闸门<br/>credentials / sensitivity / 0.80+0.75 floors]
        G -->|approved| MD[(memory.db<br/>memories table)]
        G -->|candidate below floor| MD
        G -.rejected.-> X[✗ dropped — never stored]
    end

    MD -->|personal_import memories --data-dir| B[worker reads rows]
    B -->|loopback broker| HUB[GET /api/personal/memories]
    HUB --> UI[Memory page<br/>Distilled memories]
    UI --> K[kind chips: Facts / Preferences / Decisions / Projects / Other]
    UI --> S[⭐ importance 1-3]
    UI --> M[View source → original conversation]
```

---

## 2. 请求时序图（谁调用谁）

```mermaid
sequenceDiagram
    participant User
    participant Hub as Hermes Hub (Next.js)
    participant SB as Supabase (control plane)
    participant W as runtime-worker (host)
    participant C as Personal container
    participant MG as model-gateway

    User->>Hub: POST /api/personal/import/upload (zip + policy)
    Hub->>SB: insert personal_import_jobs (status=uploaded)
    SB->>W: poll claims uploaded job
    W->>C: docker exec python3 -m personal_import archive
    C->>C: unzip → archive.db (status archiving→archived)
    C->>C: chunker → chunks
    C->>MG: Extractor: read chunks, return JSON candidates
    MG-->>C: candidates (kind, confidence, durability, importance)
    C->>MG: Curator: retain/drop + rescore
    MG-->>C: decisions
    C->>C: gate.evaluate() — code decides, model is advisory
    C->>C: write memory.db (status distilling→done)
    W->>SB: job done + counts (facts_retained, chunks, tokens)
    Hub->>W: GET /api/personal/memories
    W->>C: docker exec python3 -m personal_import memories --data-dir
    C-->>W: rows ordered by importance DESC, observed_at DESC
    W-->>Hub: normalized rows
    Hub-->>User: Memory page renders cards
```

---

## 3. 逐阶段详解

### 3.1 上传

- 用户把 ChatGPT / Claude / Gemini 的导出 zip 拖进 Memory 页弹窗
- 前端 `uploadFile()` 用 XMLHttpRequest 按文件上传（为了拿到每文件进度），POST `/api/personal/import/upload`，附带 `policy=strict|personal`（灵敏度偏好，存 localStorage）
- Hub 在 Supabase 建一行 job（`personal_import_jobs`），worker 认领后 `docker exec` 进容器跑管线

### 3.2 Archive（解包）

- `python3 -m personal_import archive`：识别来源（chatgpt / claude / gemini），解包 zip
- 每段对话写入容器 `/opt/data/knowyourself/archive.db`（SQLite），可搜索（`/api/personal/import/archive/search`）
- job 状态：`uploaded → archiving → archived`

### 3.3 Chunking（分块）

- `chunker.py` 把长对话切成模型能一次读完的块，控制每块的 token 预算，避免超上下文
- 进度写入 `progress.json`（chunks_done / chunks_total / approx_tokens），界面能看到 "distilling 3/12"

### 3.4 Extractor（模型①）——分类在这里发生

系统提示词（`distill.py`）要求模型对每段对话输出：

```json
{
  "conversations": [{
    "conv_id": "<id>",
    "tags": ["work", "finance", "..."],
    "candidates": [{
      "content": "one self-contained English sentence about the USER",
      "kind": "fact | preference | decision | project",
      "confidence": 0.0,
      "durability": 0.0,
      "importance": 0
    }]
  }]
}
```

规则（prompt 原文）：
- **只提取关于用户的持久信息**：身份事实、稳定偏好、决定、进行中的项目、关系、重复出现的约束
- **不要**：一次性问题、助手解释的通用知识、临时安排、与用户无关的第三方
- 每段对话最多 5 个候选；没有持久的就空数组（质量优先于数量）
- 用绝对日期、消解代词，保证句子独立可读

**kind 是模型①自动分的**，定义见 §5。

### 3.5 Dedupe（去重）

- 同批次内按内容哈希去重（`distilled_hash`）
- 跨批次增量：`archive.db` 的 checkpoints + hash 账本让重复导入只处理新增部分，所以你会看到 job 计数里 `new / updated / unchanged`

### 3.6 Curator（模型②）——评审与调分

- 收到候选列表，逐条决定 `retain | drop`
- 丢弃：近似重复、琐碎、过时、一次性内容
- **可以调整** confidence / durability / importance（0-3）
- **禁止**：改写内容、改变记忆主题
- 输出 `{"decisions":[{"i":0,"action":"retain|drop","confidence":0.0,"durability":0.0,"importance":0,"reason":"..."}]}`

### 3.7 Gate（确定性闸门）——模型说了不算

`gate.py` 是写库前的最后决定权，全部是确定性代码：

| 规则 | 判定 |
|---|---|
| 内容为空 | reject |
| 命中凭据模式（API key、seed phrase、私钥、助记词…） | **一律 reject**（任何策略下都不存） |
| 命中敏感类别（KYC/passport/SSN/身份证号…） | strict 策略 → reject；personal 策略 → 存储但 `sensitivity=high` |
| 没有可信 actor_id | reject |
| confidence ≥ 0.80 且 durability ≥ 0.75 | approved（入库） |
| 低于门槛 | candidate（入库但低优先级） |

- importance 通过 `clamp_importance` 夹到 0–3
- 模型的 confidence/durability 只是"建议"，闸门按阈值裁决——所以模型乱给高分也进不了库

### 3.8 写入 memory.db

`memory.db`（容器 `/opt/data/knowyourself/memory.db`）三张表：

| 表 | 内容 |
|---|---|
| `memories` | 蒸馏出的记忆主表 |
| `curation_events` | 每次 retain/drop 决策的审计 |
| `session_summaries` | 会话摘要 |

`memories` 列：

| 列 | 含义 |
|---|---|
| `id` | UUID（基于内容命名空间） |
| `content` | 一句话记忆 |
| `scope` / `actor_id` / `project_id` / `thread_id` | 归属与来源范围 |
| `source_type` / `source_anchor` | 来源（imported_archive 等）+ `archive://<conv_id>` 锚点 |
| `authority` | 权威度 |
| `importance` | 0–3，**前端 ⭐️ 的来源** |
| `status` | approved / candidate |
| `observed_at` / `valid_from` / `valid_to` | 时间窗 |
| `retrieval_count` | 被检索次数 |
| `sensitivity` | none / high |
| `metadata` | JSON：`kind`、`job_id` 等（**分类存在这里**） |

查询排序：`ORDER BY importance DESC, observed_at DESC`——三颗星永远排最前。

---

## 4. 读取与展示

```text
Memory 页 DistilledMemories 组件
  → GET /api/personal/memories?kind=…&q=…&limit=200
  → Hub requireDashboardIdentity()（RLS 校验）
  → loopback connection broker（provider: personal_import, operation: memories）
  → worker docker exec 容器 python3 -m personal_import memories --data-dir
  → 按 importance DESC, observed_at DESC 返回
  → 组件按 kind 分组渲染卡片
```

前端映射：

| 界面元素 | 数据 |
|---|---|
| kind chips（All / Facts / Preferences / Decisions / Projects / Other） | metadata.kind |
| ⭐ 1–3 颗 | importance |
| sensitivity 徽标 | sensitivity=high |
| "Imported archive" | source_type |
| 查看来源 | source_anchor → `archive://<conv_id>` → 读 archive.db 原对话 |
| 排序 | importance DESC, observed_at DESC |

页面每 30 秒自动刷新 + 手动 Refresh 按钮（记忆在容器里可能随时新增）。

---

## 5. 分类定义（Extractor prompt）

| kind | 定义 | 示例 |
|---|---|---|
| fact | 身份/事实 | "User is a founding engineer at Hawala" |
| preference | 稳定偏好 | "User prefers discussing architecture in Chinese" |
| decision | 做过的决定 | "User decided to track long work as Kanban tasks" |
| project | 进行中的项目 | "User is building a fintech wallet app" |
| other | 前四类之外的兜底 | — |

---

## 6. 安全与隐私

- 所有数据只存在于个人容器 `/opt/data/knowyourself/`，**不进 Supabase**（Supabase 只有 job 状态与计数）
- 凭据永远不落库（secretfilter + gate 双重保障）
- 敏感内容策略由用户在弹窗选择（strict 默认），存 localStorage 随上传提交
- 模型输出是 JSON 契约校验的（`parse_json_reply` 容错 code fence），解析失败重试 3 次，仍失败该 chunk 记为 failed 不中断整体
- 蒸馏走 model-gateway（公司 Codex 凭据），请求体不落日志

---

## 7. 配置与参数

| 项 | 默认/说明 |
|---|---|
| 蒸馏模型 | `HERMES_IMPORT_MODEL`（默认 claude-haiku，走 ANTHROPIC_BASE_URL → model-gateway） |
| 蒸馏超时 | `HERMES_PERSONAL_IMPORT_DISTILL_TIMEOUT`（默认 21600s = 6h） |
| 每 chunk 模型调用重试 | 3 次 |
| 门槛 | confidence ≥ 0.80 且 durability ≥ 0.75 |
| 每段对话候选上限 | 5 |
| 前端读取上限 | 200 条/请求（可到 300） |

---

*本文件随蒸馏管线演进更新。*

---

## 8. 更新（2026-08-10）：统一时间感知记忆库

本轮把「蒸馏库」「页面读取」「每轮召回引擎」合并为**一个权威库**，并让时间
真正参与排序。变更点：

### 8.1 单一权威库

- 权威路径固定为容器内 `/opt/data/knowyourself/memory.db`
  （personal_import 蒸馏写入 → Memory 页面读取 → hawala-memory 每轮召回读取）。
- 旧插件库 `/opt/data/context-memory/memory.db` 不再作为召回源；其检索计数
  通过 `personal_import merge-usage-stats --from-db <旧库>` 一次性并入权威库。
- 统一库 schema 增加 `created_at / updated_at / last_retrieved_at`
  （ISO-8601 UTC 文本），`connect()` 幂等迁移旧卷，无需手工改表。
- 插件入口优先使用 knowyourself 库；公司/独立运行时无 knowyourself 时仍回退
  旧路径。单用户容器若未配置 `context.actor_id`，插件会从库里唯一 actor 自愈
  绑定（多 actor 的公司库保持 fail-closed）。

### 8.2 真实时间戳

- 蒸馏写库时，`observed_at` 直接取源会话 `conversations.started_at`
  （archive 层早已按消息时间戳聚合），不再是导入批次时间。
- 回填命令：`personal_import backfill-observed-at --data-dir ...`
  按 `source_anchor` 反查 archive.db 修复存量空时间戳。
- 页面排序 `importance DESC, observed_at DESC` 至此真正生效。

### 8.3 召回评分（hawala-memory engine）

```
score = 0.55×相关性 + 0.25×权威度 + 0.10×有效重要性 + 0.10×新鲜度
有效重要性 = min(1, importance/3 + 0.12×log2(1+retrieval_count))
新鲜度基准 = last_retrieved_at（从未召回才回退 observed_at）
新鲜度 = 0.3 + 0.7 × exp(-天数 / 半衰期)      ← 0.3 软地板，永不为零
半衰期 = max(7, 30×(1-0.6×durability)) 天
durability ≥ 0.8 的事实不衰减（身份/偏好/决定）
```

即：反复被用到的记忆越来越靠前（testing effect），刚被召回的保持热度
（Mem0/Claude Code 的 last-mtime 思路），持久事实永不随时间变冷，旧但强相关
的记忆不会被排挤掉。

### 8.4 矛盾取代（supersede，Zep 式有效期）

- 新导入与旧事实共享实体（图 `memory_entity_links`）或高 token 重叠时，
  由 curator 模型裁决是否 `supersede`。
- 裁决通过则旧行 `status='superseded'`、`valid_to=新事实 observed_at`，
  历史保留、永不删除；召回与页面默认都隐藏 superseded。
- 命令：`personal_import supersede --data-dir ... --job-id ...`；
  导入任务在 distill 后自动执行（best-effort，失败不影响导入）。

### 8.5 新用户

- provision 模板默认写入 `context.engine: hawala-memory` + `plugins.enabled`
  （`--hawala-memory` 指向 agent-plugins 源码，安装为扁平布局）。
- 首次导入后插件自愈绑定 actor；未来一次重启即启用每轮召回。
