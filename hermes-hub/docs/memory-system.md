# Hermes Memory 系统完整报告

**版本：** 2026-08-10 · 基于线上容器实测（hermes-pilot-01，hermes-test.example.com）

本文档把 个人运行时的「记忆」从数据流、存储、召回、评分、生命周期到
运维命令完整讲清楚，并记录 2026-08-09/10 两轮改造后的最终形态。

---

## 1. 一句话总览

记忆分**两层**，职责完全不同：

| 层 | 载体 | 内容 | 每轮是否注入 |
|---|---|---|---|
| 蒸馏记忆库 | `/opt/data/knowyourself/memory.db`（SQLite，唯一权威库） | 从用户导入的 AI 对话档案里提炼的持久事实 | 否 —— 检索时按需召回 |
| 工作记忆 | `memories/MEMORY.md` + `USER.md`（每会话快照） | 运行时自己沉淀的少量核心记忆 | 是 —— 会话开始冻结注入 system prompt |

蒸馏记忆**绝不再进入 MEMORY.md**（避免 context 爆炸）。两者通过
`DISTILLED-INDEX.md` 索引和检索命令连接。

---

## 2. 端到端数据流

```mermaid
flowchart TD
    U[用户上传 ChatGPT / Claude / Gemini 导出] -->|POST /api/personal/import/upload| HUB[Hub]
    HUB -->|personal_import_jobs 行| SB[(Supabase 控制面)]
    SB -->|worker 认领| W[runtime-worker]
    W -->|docker exec python3 -m personal_import| C[个人容器 /opt/data]

    subgraph C [容器 —— 数据只住这里]
        A[archive: 解包] --> AD[(archive.db<br/>原始会话 + FTS5)]
        AD --> CH[chunker: 按会话边界分块]
        CH --> E[Extractor 模型①<br/>每会话 0-5 候选 + 实体 + 关系]
        E --> D[同批去重]
        D --> CU[Curator 模型②<br/>retain/drop + 调整置信度/durability/重要性]
        CU --> G[确定性闸门 gate.py<br/>凭据一律拒 / 敏感分级 / 0.80+0.75 阈值]
        G -->|approved / candidate| MD[(memory.db<br/>memories 主表)]
        G -.rejected.-> X[丢弃，永不落库]
        MD --> S[supersede pass<br/>新事实取代旧事实 → 旧行 superseded]
        MD --> IDX[(DISTILLED-INDEX.md)]
    end

    MD -->|personal_import memories| W2[worker bridge]
    W2 -->|GET /api/personal/memories| PAGE[Memory 页面]
    MD -->|hawala-memory 插件每轮召回| GW[gateway 请求前注入]
```

---

## 3. 统一权威库（本轮核心改动）

### 3.1 为什么只有一个库

改造前有两套库：`knowyourself/memory.db`（页面读）和
`context-memory/memory.db`（每轮召回读），两者数据量一度差 311 条，页面看到
的与 Saad 能想起的不一致。现在：

- 权威路径固定为 `/opt/data/knowyourself/memory.db`；
- 蒸馏写入、页面读取、每轮召回**都读同一个文件**；
- 旧库的检索统计（retrieval_count / last_retrieved_at）通过
  `personal_import merge-usage-stats --from-db <旧库>` 一次性并入；
- 插件入口优先用 knowyourself 库；公司/独立运行时（无 knowyourself）自动回退
  旧路径，行为不变。

### 3.2 memories 表 schema（全列）

| 列 | 类型 | 含义 |
|---|---|---|
| id | TEXT PK | 内容命名空间 UUID（幂等去重键） |
| content | TEXT | 一句话事实（英文、自包含） |
| scope / actor_id / project_id / thread_id | TEXT | 归属与访问边界 |
| source_type / source_anchor | TEXT | `imported_archive` + `archive://<conv_id>#chunkN` |
| authority / importance | INT | 权威度 / 重要性 0-3（页面 ★ 的来源） |
| status | TEXT | approved / candidate / superseded / rejected |
| observed_at | TEXT ISO | **真实会话时间戳**（2026-08-10 起写入） |
| valid_from / valid_to | TEXT ISO | 事实有效期（supersede 时写 valid_to） |
| retrieval_count | INT | 被召回次数（插件每次命中 +1） |
| last_retrieved_at | TEXT ISO | 最近一次召回时间 |
| created_at / updated_at | TEXT ISO | 写入/更新时间 |
| sensitivity | TEXT | none / high |
| metadata | JSON | kind、job_id、policy、**durability** 等 |

旧卷无需手工迁移：`connect()` 每次打开都会幂等补列
（`created_at / updated_at / last_retrieved_at` 等）。

---

## 4. 蒸馏管线细节

### 4.1 时间戳（本轮修复）

- 所有官方导出都带逐条时间戳：Claude `created_at`、ChatGPT `create_time`、
  Gemini MyActivity 时间、Claude Code `timestamp`。
- archive 层存 `conversations.started_at/ended_at` + 每条 `messages.ts`；
  线上 381 段会话 / 3193 条消息，0 条缺失。
- 蒸馏写库时 `observed_at` 直接取源会话 `started_at`（确定性，不靠模型），
  存量数据用 `backfill-observed-at` 按 `source_anchor` 反查回填。
- 结果：页面排序 `importance DESC, observed_at DESC` 真正生效，
  同重要度下新的在前。

### 4.2 durability（本轮持久化）

Curator 模型本来就评 `durability 0-1`（一年后还成立吗），以前只用于门禁判定
不落库。现在写进 metadata，成为召回评分里「该不该随时间衰减」的依据：

- identity / 偏好 / 决定等 `durability ≥ 0.8` 的事实：**不衰减**；
- 状态类、临时类事实：半衰期随 durability 缩短（30 天 → 12 天）。

### 4.3 supersede 矛盾取代（本轮新增，Zep 式有效期）

- 新导入与旧事实共享实体（图 `memory_entity_links`）或 token 重叠 ≥ 55% 时，
  组成 (new, old) 候选对；
- curator 模型裁决 `supersede | keep_both`；
- 裁决通过 → 旧行 `status='superseded'`、`valid_to=新事实 observed_at`，
  审计事件入 `curation_events`；
- 历史永不删除；召回（status 过滤）与页面（默认隐藏）都不再显示旧状态；
- 导入任务在 distill 后自动执行（best-effort，失败不影响导入）。

### 4.4 门禁（gate.py，确定性）

| 规则 | 判定 |
|---|---|
| 内容为空 | reject |
| 命中凭据（API key / 私钥 / 助记词…） | 一律 reject |
| 敏感类别（护照 / SSN…） | strict 策略 reject；personal 策略存 high |
| 无可信 actor_id | reject |
| confidence ≥ 0.80 且 durability ≥ 0.75 | approved |
| 低于阈值 | candidate（低优先级保留） |

模型只是顾问，写库决定权在代码。

---

## 5. 每轮召回引擎（hawala-memory 插件）

### 5.1 身份解析（本轮自愈）

插件按 `session.user_id` → `context.actor_id` → **单用户库唯一 actor 自愈**
的顺序解析作用域，解析不到就 fail-closed（什么都不注入）。公司多用户库保持
严格隔离。修复前 个人容器丢了 `context.actor_id`，召回静默失效——现在
插件打开库发现唯一 actor 时直接使用，无需配置。

### 5.2 评分公式（本轮升级）

```
score = 0.55×相关性 + 0.25×权威度 + 0.10×有效重要性 + 0.10×新鲜度

相关性 = 0.45×词面重叠 + 0.55×哈希向量余弦（本地确定性，无 embedding 依赖）
有效重要性 = min(1, importance/3 + 0.12×log2(1+retrieval_count))
新鲜度基准 = last_retrieved_at（从未召回才回退 observed_at）
新鲜度 = 0.3 + 0.7 × exp(-天数/半衰期)          ← 0.3 软地板，永不归零
半衰期 = max(7, 30×(1-0.6×durability)) 天
durability ≥ 0.8 → 新鲜度恒为 1.0（不衰减）
```

设计依据（调研结论）：

- **Mem0 Memory Decay**：衰减只是检索时软重排（0.3×–1.5×），绝不删除；
- **Claude Code / Mem0**：新鲜度以「最后被用到」为准，不是创建时间；
- **memory-decay-core / Ebbinghaus**：分类差异化半衰期 + 检索即强化
  （testing effect）；
- **Zep**：状态类事实用 `valid_to` 有效期，不用全局衰减。

### 5.3 召回行为

- 硬过滤在前：scope + status=approved + 有效期，然后才排序；
- 注入预算默认 ≤2400 字符，超预算截断；
- 每次命中 `retrieval_count+1`、刷新 `last_retrieved_at`——用得越多的记忆
  越靠前（实测 retrieval_count=171 的老记忆压过更新的未用记忆）。

---

## 6. Memory 页面

- 数据源：worker bridge → 容器内 `personal_import memories --data-dir`；
- 分类 chips（All / Facts / Preferences / Decisions / Projects / Other）
  读 metadata.kind；
- ★ 1-3 读 importance；"Imported archive" 读 source_type；
- 查看来源读 source_anchor → archive.db 原会话；
- 排序 `importance DESC, observed_at DESC`（时间戳修复后生效）；
- 编辑 / 删除 / 隐藏走 `update-memory` / `delete-memory`（审计入
  curation_events）；superseded 默认不显示；
- API 已返回 `retrieval_count / last_retrieved_at / created_at`，UI 可后续
  加 "used N×" 角标。

---

## 7. 安全与隐私

- 所有蒸馏数据只在用户自己的容器 `/opt/data/knowyourself/`，**不进 Supabase**
  （Supabase 只有 job 状态与计数）；
- 凭据双重防护（secretfilter 清洗 + gate 拒绝），永不落库；
- 敏感内容策略由用户在导入弹窗选择（strict 默认）；
- 蒸馏走 model-gateway（公司 Codex 凭据或用户自己的 DeepSeek key），请求体
  不落日志；
- 容器 rootfs 只读，唯一可写数据目录是 /opt/data。

---

## 8. 运维命令（容器内，uid 10000）

```bash
# 修复存量空时间戳
python3 -m personal_import backfill-observed-at --data-dir /opt/data/knowyourself

# 并入旧插件库检索统计（一次性）
python3 -m personal_import merge-usage-stats \
  --data-dir /opt/data/knowyourself --from-db /opt/data/context-memory/memory.db

# 手动跑矛盾取代
python3 -m personal_import supersede --data-dir /opt/data/knowyourself \
  --job-id <job_id> --engine openai --model <model>

# 重建 DISTILLED-INDEX.md
python3 -m personal_import sync-memory --data-dir /opt/data/knowyourself \
  --index-file /opt/data/knowyourself/DISTILLED-INDEX.md

# 查记忆 / 搜原始会话
python3 -m personal_import memories --data-dir /opt/data/knowyourself
python3 -m personal_import search --data-dir /opt/data/knowyourself "EAD"
```

导入任务会自动：install package → archive → distill → **supersede** →
sync-memory（见 `personal_import_job.py`）。

---

## 9. 配置与容量

| 项 | 值 |
|---|---|
| MEMORY.md / USER.md 限额 | 4000 / 2500 字符（baseline 写入，防 reconciler 回滚） |
| 召回注入预算 | ≤2400 字符 / 请求 |
| 蒸馏模型 | 用户 DeepSeek key → 公司 Codex 最便宜档兜底 |
| 蒸馏超时 / 并行 | 6h / 4 线程 |
| 门槛 | confidence ≥ 0.80 且 durability ≥ 0.75 |

---

## 10. 2026-08-10 会话内完成的修复清单

1. **统一记忆库**：knowyourself/memory.db 单库，schema 幂等迁移；
2. **真实时间戳**：distill 写 observed_at + 存量回填（所有者 502/503，
   第二位员工 248/249）；
3. **durability 持久化**：进 metadata，参与衰减；
4. **召回评分升级**：last_retrieved 新鲜度 + 0.3 软地板 + retrieval_count
   强化 + durability 调制；
5. **supersede pass**：Zep 式有效期，导入后自动执行；
6. **actor 自愈**：单用户库唯一 actor 自动绑定（修复了召回静默失效）；
7. **provision 模板**：新用户默认启用插件 + context.engine；
8. **顺带修复**：坏会话 400 问题（见下）。

## 11. 坏会话 400 问题（同会话内修复）

**症状**：`hub-smoke-personal` 会话持续 6 小时报
`Invalid 'input[1].id': '<uuid>'. Expected an ID that begins with 'msg'`。

**根因**：所有会话的 `codex_message_items` 里持久化了上游（早期只有 DeepSeek
路由）返回的 **UUID 消息 id**（共 58 个会话 / 1038 条）。网关升级到真实
Codex 路由后，回放这些 UUID id 被 OpenAI API 以 400 拒绝——会话越多、
越长的越容易踩。

**修复（三层）**：

1. 数据层：三个容器 state.db 全量清洗非法 id（已备份
   `state.db.bak-badids-*`），现有会话立即可恢复；
2. 代码层（hermes-agent `codex_responses_adapter.py`）：写库与回放都只认
   `msg_` 前缀的合法 id，UUID/base64 一律丢弃，API 自动补发新 id；
   **已构建并部署**：宿主仓库提交 `c3459b32`，镜像 `hermes-agent:c3459b32`
   已替换三个运行时容器（所有者个人 / 第二位员工个人 / 公司），
   容器内已验证 `_valid_replay_message_id` 生效；
3. 烟雾测试层（`smoke-test.py`）：稳定探针会话每次运行前先 DELETE 重置，
   不再累积跨上游的旧轮次（commit `0f6390a`，已同步宿主）。

---

*持续演进中：页面 retrieval 角标、new-vs-new 矛盾检测、`valid_to` 到期提示
是已知的下一步候选。*
