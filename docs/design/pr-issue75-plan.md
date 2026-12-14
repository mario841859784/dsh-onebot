# 3 个开放 PR + issue #75 处理实施计划（只规划，不执行）

> 撰写：高级项目经理 · 2026-12-14
> 状态：计划（待用户批准后由执行专家实施）
> 本计划的全部事实均经只读核实（git status / git log / git fetch PR refs / git merge-tree / GitHub API）；未改动任何工作树文件。

## 0. 只读核实记录

**基线与工作树（已核实）**
- 本地 HEAD 与 origin/main 均为 `29966ea`（`chore(release): 0.11.3 (T3)`）；0.12.0 发版 commit（T7）尚未入库，正由另一会话并行进行。
- 工作树现有**其他会话的未提交改动**（核实 `git status`，只报告不触碰）：
  - 已修改：`DEVLOG.md`、`README.md`、`README.en.md`、`docs/semver-matrix.md`、`package.json`、`tests/commands.spec.ts`
  - 未跟踪：`docs/design/030-compat-plan.md`、`docs/release-0120-evidence/`、`.expert-routing/`、`.lib-backup-20261104-100157.tar.gz`、`dsh-onebot-snowluma.lock`
- 本次核实通过 `git fetch origin refs/pull/{73,74,76}/head:refs/remotes/origin/pr/*` 引入了 3 个远程跟踪引用（仅写 `.git` 引用，未动工作树/未建本地分支）。

**PR 元数据（已核实，GitHub API）**
| PR | 标题 | 作者 | head | 声明 Fixes/Refs |
|---|---|---|---|---|
| #76 | feat(inbound): make burst merge max wait cap configurable | zeshuochen（有已合并 PR #71） | `feat/inbox-queue-max-wait` | 向后兼容声明（默认 3000 不变） |
| #74 | fix(registry): saveMapping 写前合并磁盘条目并在外部修改时告警备份 | fansID512 | `fix/registry-save-mapping-merge` | Fixes #56 |
| #73 | fix(registry): 区分 write-handle 占用等非瞬时 resume 失败，不误 retire 并向会话发限频提示 | fansID512 | `fix/write-handle-owned-no-retire` | Refs #62 |

三个 PR 的 base 均为 `29966ea`，与计划假设一致。

**冲突预测（已用 `git merge-tree` 实测，非推测）**
- #73 × #74：同改 `src/registry.ts`、`lib/registry.js`、`lib/types/registry.d.ts` —— **0 个冲突标记**（改动区域不重叠，文本可自动合并）。
- #73 × #76：同改 `src/bridge.ts`、`lib/bridge.js`、`lib/types/bridge.d.ts` —— **0 个冲突标记**。
- #74 × #76：无任何共同改动文件。
- 结论：**任意顺序都可干净合并**，顺序不是硬约束，由评审价值决定（见 §2）。但每合并一个 PR 后必须 `./scripts/build.sh` + 全量测试（AGENTS.md 硬性要求；第二个 PR 的 lib/ 是文本合并产物，须重建校验）。

**作者声明核验结果（diff 实测 vs PR 正文）**
- **#76 声明全部属实**：改动文件与正文清单一致（含 `tests/{client-settings,settings-remote,t5-port,t7-port}.spec.ts`、`tests/helpers/bridge-harness.ts`）；`inboxQueueMaxWaitMs` 默认 `3000`（`SCHEMA_DEFAULTS`、`z.number().default(3000)`、`NUMBER_RANGE [0, undefined]`）；`mergeMaxWaitMs === 0` 时不封顶语义已实现（`src/inbound-queue.ts` `push()`：`wait = mergeMaxWaitMs > 0 ? Math.max(0, Math.min(mergeWindowMs, mergeMaxWaitMs - elapsed)) : mergeWindowMs`）；桥接缺省透传（`deps.config.inboxQueueMaxWaitMs !== undefined ? { mergeMaxWaitMs: … } : {}`）→ 向后兼容成立；新增/改动 `it` 6 处（含「自定义 mergeMaxWaitMs 及 0=不封顶模式」「schema 默认值一致」「负数被拒」）；lib 镜像 19 处 `inboxQueueMaxWaitMs`，与 src 一致。
- **#74 声明属实**：`lastSyncedMapping`/`lastSyncedMappingRaw` 快照、`mergeWithDiskMapping()`（写前读盘、外部修改检测、warn 日志列保留/冲突键、复用 `COPYFILE_EXCL` 惯例留 `.bak`）、按 chatId 合并（磁盘独有保留、双方变更内存脏键优先）均已落地；新增 `it` 2 处（`tests/issue56-mapping-merge.spec.ts`）；lib 镜像 `mergeWithDiskMapping`×3、`.bak`×11。PR 正文末尾被截断处（测试数声明）以实测为准。
- **#73 声明属实**：`isWriteHandleOwnedError()` + `SessionWriteHandleOwnedError`（`src/registry.ts`）、命中时保留 `evictedChats` 不 retire、`src/bridge.ts` 用户侧中文提示 `WRITE_HANDLE_OWNED_NOTICE = '当前会话正被另一个实例占用，为避免丢失上下文未新建会话，请重启 DSH 宿主后再试。'`（发送失败仅 warn，不影响主流程）；新增 `it` 1 处（`tests/issue62-write-handle-owned.spec.ts`：「启动和首条消息遇 write-handle 占用时不 retire、不新建，且 5 分钟内只提示一次」）；lib 镜像 `registry.js`×3 `isWriteHandleOwnedError`、`bridge.js` 含 `SessionWriteHandleOwnedError` 导入与判断。

**遗留核验缺口（诚实声明）**：本计划为只读核实，未在 PR 分支上实际运行 build/测试；合并前执行者必须按下述 worktree 流程跑通。

## 1. PR 分支验证方式建议（避免污染主工作树）

每个 PR 合并前，在**临时 detached worktree** 中验证（不建常驻分支、不动主工作树的未提交改动）：

```sh
# 例：PR #74（在仓库根执行；<tmp> 换成仓库外的临时目录）
git worktree add <tmp>/dsh-pr74 origin/pr/74 --detach
cd <tmp>/dsh-pr74 && npm install && ./scripts/build.sh && npx vitest run
# 重点单测：
#   #74 → npx vitest run tests/issue56-mapping-merge.spec.ts
#   #73 → npx vitest run tests/issue62-write-handle-owned.spec.ts
#   #76 → npx vitest run tests/settings-remote.spec.ts tests/client-settings.spec.ts tests/t7-port.spec.ts
# 验完清理：
git worktree remove <tmp>/dsh-pr74
```

注意：主工作树在 T7 发版落库前不干净，**不要**在主工作树里切分支验证；也不要 `git restore/clean`。

## 2. 合并顺序与理由

**建议顺序：#74 → #73 → #76。**

理由：
1. **先落数据安全修复**：#74（防手改 mapping 被静默覆盖）与 #73（防健康会话被误 retire）都是用户数据保护类 fix，价值高、面小、易评审，先合入使下一个补丁版尽早携带。
2. **feat 放最后**：#76 面最大（5 个 src 文件 + 设置面板 UI 文案 + 4 个测试文件），放最后让它在其余改动稳定的基础上做最终全量验证；且若前两个 PR 引发微调，#76 作者只需在最终 rebase 一次（merge-tree 预测 0 冲突，预计无需 rebase）。
3. **无硬约束兜底**：实测三对 merge-tree 均 0 冲突标记，任何顺序皆可，此顺序仅为价值优先级。
4. **合并方式沿用仓库惯例**：仓库历史为 merge commit（`87c560d Merge pull request #71…`、`c26721a Merge PR #67…`），建议沿用 GitHub「Merge commit」，不用 squash（保留作者署名与分支历史）。

**每个 PR 的评审要点 / 验证命令 / 合并后动作**

### PR #74（fix(registry)，Fixes #56）
- 评审要点：
  - [ ] `mergeWithDiskMapping` 冲突优先级与 PR 正文一致：磁盘独有保留；仅磁盘变→保留手改；双方变→内存脏键优先 + warn（原值已留 `.bak`）；
  - [ ] 「插件主动删除」语义不回退（`healSessionCollision`/`resetChat` 的删除不被 merge 复活）——这是 #56 讨论的核心风险点；
  - [ ] `.bak` 命名/目录与 `quarantineCorruptMapping` 的 `COPYFILE_EXCL` 惯例一致，不产生 `.bak.bak` 叠加；
  - [ ] `lastSyncedMapping` 快照在 loadMapping 成功与每次 saveMapping 成功后都更新（防下一次误判「外部修改」）；
  - [ ] lib/types/registry.d.ts 与 src 同步。
- 验证命令：worktree 流程 + `npx vitest run tests/issue56-mapping-merge.spec.ts` + 全量。
- 合并后动作：中文回评致谢 + 告知合入版本；DEVLOG.md 记一行（形态：`fix(registry): … (PR #74, fixes #56)`——**等 T7 发版 commit 入库、DEVLOG 冲突解除后再写**，当前 DEVLOG.md 有并行会话未提交改动）；仓库无 CHANGELOG.md，不新建。

### PR #73（fix(registry)，Refs #62）
- 评审要点：
  - [ ] `isWriteHandleOwnedError` 只匹配 `already owned by an active write handle`，不把瞬时 IO 错误误分类为非瞬时（误分类 = 该 retire 的不 retire，反向回归）；
  - [ ] `SessionWriteHandleOwnedError` 从 `createChat` 重试分支抛出后，上层不会再走到新建会话路径；
  - [ ] `bridge.ts` 提示发送失败静默降级（仅 warn），不阻塞消息主流程；
  - [ ] 「5 分钟内只提示一次」的限频状态生命周期（会话级/进程级？热重载后是否重置）——测试名已覆盖，评审确认实现；
  - [ ] 与 #74 的 `src/registry.ts` 改动区域确实不重叠（merge-tree 已证 0 冲突，合并后 build 须过）。
- 验证命令：worktree 流程 + `npx vitest run tests/issue62-write-handle-owned.spec.ts` + 全量。
- 合并后动作：中文回评致 fansID512（#73/#74 同作者，可各自回评、各说各的验证结果）；DEVLOG.md 记一行（同上，等 T7 落库后写）。

### PR #76（feat(inbound)，向后兼容声明）
- 评审要点：
  - [ ] 默认行为逐点不变：不配置时 `inboxQueueMaxWaitMs` 走 schema 默认 3000；`inboxQueueDelayMs` 默认 600 与封顶 3000 的关系文案一致；
  - [ ] `0 = 不封顶`：`push()` 重置为完整 `mergeWindowMs`（实测已实现）——确认不产生 `setTimeout(…, 0)` 即时投递的边界 bug；
  - [ ] 设置面板：`behavior` 组键序、`showIf: { inboxQueueEnabled: true }`、`NUMBER_RANGE [0, undefined]`（无上界，评审确认接受）、中英文文案；
  - [ ] `tests/t7-port.spec.ts` 的 T7 既有断言未被破坏（该文件同被修改）；
  - [ ] 无新运行时依赖（实测 diff 未新增 package.json 依赖）。
- 验证命令：worktree 流程 + `npx vitest run tests/settings-remote.spec.ts tests/client-settings.spec.ts tests/t7-port.spec.ts tests/t5-port.spec.ts` + 全量。
- 合并后动作：中文回评致谢 zeshuochen（其 PR #71 已有合作先例）；DEVLOG.md 记一行（等 T7 落库后写）；feat 属语义化 minor，见 §5 发版联动。

## 3. issue #75 分诊：实施任务拆解

**现状核实（已读 src 实测，非凭 issue 转述）**
- 引用路径确实丢上下文：`expandQuote`（`src/inbound.ts:751-801`）经 `segmentText`（`src/cq.ts:493`）→ `parseMessage`（`src/cq.ts:435-452`）把 forward 段只产出 `[合并转发]` 占位文本；`parseMessage` 虽已捕获 `forwardId`，但 `segmentText` 把它丢弃。issue 主张①属实。
- 嵌套转发确实不展开：`nodeContentText`（`src/inbound.ts:1040-1067`）只递归节点内的 `type:'node'`（假合并节点）；节点内的 `type:'forward'`（真实嵌套转发，带 resId）落入 `[非文本]`。issue 主张②属实。
- get_forward_msg 空包：入站正文路径 `expandForward`（`src/inbound.ts:927-971`）**已有**降级——空返回 → `forwardFailedText(forwardId,'empty-response')`，抛错 → `'api-error'`，并有 50 行/8000 字符截断（`truncateForwardLines`，`src/inbound.ts:1008-1030`）与 `get_forward_msg` 自助复查标记。SnowLuma「payload 未就绪返空包抛错」在**正文路径**已被兜住；**引用路径**（本次要新建的调用）需复用同一降级模式。issue 主张③部分已解，残余在引用路径与重试策略。

**需求拆解（两批实施，均先只动 `src/inbound.ts`/`src/cq.ts`，不引入新依赖）**

批次 A —— PR A：`fix(inbound): 引用合并转发展开为实际内容（引用路径接 expandForward）`
- expandQuote 不再只用 `segmentText`：改用 `parseMessage` 结果拿到被引用消息的 `forwardId`；
- 命中 forwardId 时调用现有 `expandForward(forwardId)`，把展开文本与 `imageNotes` 并列拼进 `[引用]`/plain 引用段；
- 降级策略（硬性验收项）：接口失败/空响应/无文本节点一律走 `forwardFailedText` 原因码占位（`[合并转发 id=… 未展开: api-error|empty-response|no-text-nodes]`），**绝不阻塞引用主路径、绝不抛出到消息层**；
- SnowLuma 空包抛错场景：复用 expandForward 的 try/catch 兜底即可；可选加一次延迟重试（若加，参数遵循现有退避惯例，不新调数值——AGENTS.md 约束）。
- 验收标准：
  1. 引用一条合并转发，模型上下文出现 `[合并转发 id=…]` + 节点文本（非纯占位符）；
  2. mock `get_forward_msg` 抛错/返回空，引用仍正常渲染且带原因码占位；
  3. 引用带图片的既有行为（`[引用里的图片:path]`）不回退；
  4. `./scripts/build.sh` + 全量测试通过；新增 spec 覆盖正/反两条路径。
- 涉及文件预判：`src/inbound.ts`（expandQuote）、`src/cq.ts`（`segmentText` 出参或新导出）、`tests/inbound.spec.ts`（或新建 spec）、`lib/`。
- 规模预估：实现 ~1-1.5h + 测试 ~0.5-1h。

批次 B —— PR B：`fix(inbound): 嵌套合并转发递归展开`
- `nodeContentText` 增加 `type:'forward'` 分支：两阶段改造（先递归收集嵌套 resId，再由 expandForward 异步展开），或将其改 async；
- **限深**（建议 ≤2 层，超限产出一行占位提示），复用 `FORWARD_MAX_LINES/FORWARD_MAX_CHARS` 截断；
- get_forward_msg 健壮性打磨：确认 SnowLuma 空包已由降级兜住后，本批**不**新增重试机制（避免范围蔓延），在 PR 描述里引用 issue 原文说明处置。
- 验收标准：
  1. 节点内嵌套转发文本出现在展开结果，不出现 `[非文本]`；
  2. 超深度有占位提示、不死循环（resId 自引用需防环）；
  3. 截断标记与 `get_forward_msg` 自查提示仍生效；
  4. build + 全量测试通过。
- 涉及文件预判：`src/inbound.ts`（`nodeContentText`/`expandForward`）、`tests/`、`lib/`。
- 规模预估：实现 ~1.5h + 测试 ~1h。

**拆分建议**：拆两批、各一个 PR（AGENTS.md「一个 PR 只做一件事」）。两批均 `Refs #75`，最后合入的一批用 `Fixes #75`。若维护者倾向单 PR，可合并为一个主题「引用/嵌套转发上下文完整性」，但评审面变大，不推荐。优先级：A 高（直接回应 issue 主诉），B 中。

## 4. 风险清单

| # | 风险 | 处置 |
|---|---|---|
| 1 | 作者声明与实际不符 | 实测三个 PR 声明与 diff 一致；残余风险是「未实际运行测试」→ 合并前强制 worktree build+全量测试（§1）；若测试失败：不在 PR 里代改，中文回评指出失败用例，等作者修或经用户同意后代改并署名说明 |
| 2 | lib/ 与 src 不一致 | 三个 PR 的 lib 镜像实测均含对应符号；合并第二个起 lib 为文本合并产物 → 每次合并后 `./scripts/build.sh` 重建并 diff 确认无意外改动 |
| 3 | 合并顺序引发回归 | merge-tree 全 0 冲突；每合并一个跑全量测试，不攒三个一起验 |
| 4 | 并行 T7 会话冲突 | 工作树现存未提交改动（DEVLOG/README/package.json/semver-matrix/commands.spec + 2 个未跟踪 docs 项）**一律不碰**；PR 处理开窗等 T7 落库、工作树干净后进行；DEVLOG 记录延后 |
| 5 | 0.12.0 已发布后需不需要补丁版 | 见 §5 建议（需用户批准） |
| 6 | 上游互动礼仪 | 全中文回复；逐 PR 致谢（#74/#73 同作者 fansID512，提及关联 issue #56/#62）；说明合入版本号；不复述 PR 全文，只给验证结论 |
| 7 | issue #75 依赖真实适配器行为（NapCat/SnowLuma 差异） | 单测全部用 mock 段/响应；真机验证放验收阶段；不因适配器差异扩 scope |
| 8 | #76 `NUMBER_RANGE` 无上界 | 评审确认；如需上界属 scope 变更，回评作者讨论而非代改 |

## 5. 发版联动建议（需用户批准后执行）

- 三个 PR 合并后，main 将领先 0.12.0 发版 commit 三个功能/修复 → **建议发布 0.12.1**（fix #73 + fix #74 + feat #76）。
- 严格 semver 下 #76 是 feat → 0.13.0；但 0.x 阶段 + 向后兼容（默认不变、纯新增配置），随 0.12.1 patch 发布亦为常见实践。仓库未见对 feat→minor 的硬性成文约定（`docs/semver-matrix.md` 是 peer range 主题，被 T7 会话修改中）。**给维护者的选项**：a) 0.12.1（快，推荐）；b) 0.13.0（严格 semver）。**两者都需用户明确批准**。
- issue #75 的修复（批次 A/B）在其后独立 PR 合入，随再下一个版本发布，不与上述三个 PR 捆绑发版。
- 若用户批准补丁版：发版 commit 按仓库惯例 `chore(release): 0.12.1`，DEVLOG.md + package.json version + `docs/` 验收证据按既有发版流程（参照 29966ea 的 0.11.3 形态）。

## 6. 执行检查单（给执行专家的收口动作）

1. 等 T7 发版 commit 入库、工作树干净（红线：不碰他人未提交改动，禁 `git restore/clean/checkout --`）。
2. 按 §2 顺序逐 PR：worktree 验证（§1）→ 通过后在 GitHub 中文回评确认验证结果 → Merge commit 合入 → 主工作树 pull → `./scripts/build.sh` + `npx vitest run` → 通过后合并下一个。
3. 全部合入后：DEVLOG.md 补三行记录（等 T7 落库后）；按 §5 与用户确认补丁版决策。
4. issue #75：按 §3 批次 A 开工（新 PR，`Refs #75`），完成后批次 B（`Fixes #75`）。
