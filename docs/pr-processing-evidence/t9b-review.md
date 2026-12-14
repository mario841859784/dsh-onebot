# T9b 评审报告：PR #78 fix(inbound): 嵌套合并转发递归展开（Fixes #75）

- 评审人：code-reviewer-2（独立评审，代码审查员 persona）
- 日期：2026-12-14 22:41
- 评审对象：PR #78，head `55d003e`（分支 fix/issue75-nested-forward-expand），基线 `5e6cfcc`（origin/main，含已合并 #77 批次 A）
- 权威规格：docs/design/pr-issue75-plan.md §3 批次 B（已读全文）
- 方式：全部结论经只读核实 + 干净临时 worktree 独立复跑，不采信执行者声明本身

## 0. 红线合规记录

- 主工作树存在其他会话未提交改动：`M DEVLOG.md`，未跟踪 `.expert-routing/`、`.lib-backup-20261104-100157.tar.gz`、`docs/design/pr-issue75-plan.md`、`docs/pr-processing-evidence/`、`dsh-onebot-snowluma.lock`——全程未触碰，未使用 git restore/clean/checkout --，未 commit/push/merge。
- 验证在 `/tmp/review-78`（`git worktree add /tmp/review-78 55d003e --detach`）进行，未 npm install，复制主树 node_modules（224M）进 worktree 后以 `DSH_ROOT` 逃生门构建；验证后 `git worktree remove` 已清理（git worktree list 中剩余 worktree 属其他会话，未动）。
- 本报告是本次任务唯一对主工作树的写入（新文件，未覆盖他人文件）。

## 1. diff 范围核实

`git diff 5e6cfcc...55d003e`：仅 4 个文件，+336/−43 —— `src/inbound.ts`、`lib/inbound.js`、`lib/types/inbound.d.ts`、新增 `tests/issue75-nested-forward.spec.ts`（5 例）。与 GitHub API 实测 PR 元数据（commits=1，additions=336，deletions=43，changed_files=4，mergeable_state=clean）逐项一致。无 package.json 改动（零新依赖 ✓）、无 cordis.patch.yml 改动、一个 PR 只做一件事 ✓。

## 2. 逐验收条结论（计划 §3 批次 B 四条）

### ① 嵌套转发文本出现在展开结果，不再落 [非文本] —— ✅

- `nodeContentText` 新增 `type:'forward'` 分支：取 `data.id ?? data.resId`（与 parseMessage fallback 一致），经回调 `expandNested` 递归 `expandForward`；嵌套产出逐行并入外层 lines（src/inbound.ts `for (const line of expansion.text.split('\n')) lines.push(line)`）。
- 测试 1 同时覆盖 NapCat `data.id` 与 go-cqhttp `data.resId` 两字段，断言结果含 `[合并转发 id=fwd-nest-2]\n小刚: 嵌套转发内容` 与 `[合并转发 id=fwd-res]\n小丽: resId也能展开`，且 `not.toContain('[非文本]')`；并断言调用序列恰为 `['fwd-nest','fwd-nest-2','fwd-res']`。

### ② 超深度占位提示 + resId 自引用不死循环 —— ✅

- 防环：`expandForward` 默认参数 `visited: Set<string> = new Set([forwardId])`，贯穿整条递归链共享；`visited.add(resId)` 先于 `await expandNested(resId)`，节点段处理为顺序 for 循环（无并发分支），无竞态。`visited.has(resId)` → 一行占位 `[嵌套合并转发 id=… 已展开过，跳过以防循环]`。
- 限深：`FORWARD_MAX_DEPTH = 2`（src/inbound.ts:1061），顶层为第 1 层，嵌套最多展开到第 2 层；`depth + 1 > FORWARD_MAX_DEPTH` → 占位 `[嵌套合并转发 id=… 已达展开深度上限，可用 get_forward_msg 自查]` 且**不发起 API 调用**。伪嵌套（`type:'node'`）递归传同 depth/visited，不消耗深度预算——语义正确。
- 测试 2：自引用（fwd-loop 内含自身）与跨层环（fwd-chain→fwd-back→fwd-chain）均截停，调用序列恰为 `['fwd-loop','fwd-chain','fwd-back']`，无死循环、无重复展开。
- 测试 3：第 3 层不发起调用（序列恰为 `['fwd-deep','fwd-mid']`），产出深度占位。
- visited key 评估：key 仅为 resId；visited 每次顶层调用新建（默认参数逐调用求值），跨消息不会串；同一链内同 resId 第二次出现走「已展开过」占位而非重复展开——resId 即转发内容标识，属按设计去重且 id 可见可自助，不构成误伤。
- 文案合规：两处占位均中文、含 id、深度占位带 `可用 get_forward_msg 自查` 补救提示（AGENTS.md 中文文案 ✓）。

### ③ 截断标记与 get_forward_msg 自查提示对嵌套产出仍生效 —— ✅

- 嵌套行并入外层 lines 后统一过 `truncateForwardLines`（FORWARD_MAX_LINES=50 / FORWARD_MAX_CHARS=8000），返回头 `[合并转发 id=…]`（plain 句式同义）不变。
- 测试 5：嵌套 20 节点 × 500 字符触发字符截断，结果含 `(已截断，剩余 5 节点，可用 get_forward_msg 自查)`。

### ④ build + 全量测试通过 —— ✅（独立复跑，非采信）

干净 detached worktree `/tmp/review-78` @ `55d003e`，复制主树 node_modules（未 npm install），`DSH_ROOT=/vol2/@appdata/Harness/server/0.3.0-alpha.1/node_modules`：

| 步骤 | 结果 |
|---|---|
| `DSH_ROOT=… ./scripts/build.sh` | 通过（src→lib 编译成功） |
| `npx tsc --noEmit` | 干净（0 错误） |
| `npx vitest run`（全量） | **Test Files 68 passed (68)；Tests 1209 passed \| 5 skipped (1214)**；52.58s |
| `npx vitest run tests/issue75-nested-forward.spec.ts` | 1 文件 / 5 用例全过 |

复跑数字与 PR 正文声明（68 文件 / 1209 passed | 5 skipped）逐字一致。

**lib 镜像一致性（强于抽查）**：在 worktree 由 src/ 重新构建出的 lib/ 与 PR 提交入库的 lib/ `git diff` 为空——lib 镜像与 src 可证明同步（含 `lib/inbound.js` 754/830/865/906-918 行与 src 逻辑逐符号对应、`lib/types/inbound.d.ts` 签名 `expandForward(forwardId: string, depth?: number, visited?: Set<string>)` 已更新）。

## 3. 风险清单（按严重度；均为低/信息级，无阻塞项）

| # | 严重度 | 项 | 核实结论 |
|---|---|---|---|
| 1 | 低 | async 化 nodeContentText 漏 await | grep 全量：调用点仅 2 处——expandForward 内（src/inbound.ts:1000）与自递归（:1126），均已 `await`；无其他调用方，Promise 误当字符串不存在 |
| 2 | 低 | 既有调用方回归 | expandForward 调用方仅 2 处：inbound 主路径（:480）、expandQuote（:788，批次 A 新接），均单参调用走默认参数（depth=1、visited=新 Set）= 原 III 行为，零回归；本 diff 未触及这两处及 bridge/cq |
| 3 | 低 | 嵌套错误路径 | `expandForward` 全体包 try/catch，绝不抛出；嵌套失败→`[合并转发 id=… 未展开: api-error]`、空包→`empty-response`（批次 A 原因码），测试 4 断言外层「小明: 前面还在」不受阻塞。本批未加重试，与计划「不扩 scope」一致，PR 正文引用 issue 原文说明处置 ✓ |
| 4 | 信息 | 同链内同 resId 出现两次 | 第二次产「已展开过」占位而非重复内容——按设计去重，id 可见可自助；如需逐实例重复展示属未来增强，非缺陷 |
| 5 | 信息 | 嵌套 media 路径 | `media.push(...expansion.media)` 使嵌套图片并入外层 media；图片分支代码与原实现一致，但测试未显式覆盖嵌套图片（机制承自批次 A 已测路径，风险极低） |
| 6 | 信息 | 无 id 的 forward 段 | 降级 `[非文本]`——无 id 无法展开，合理兜底 |
| 7 | 信息 | 纯嵌套节点的署名 | 节点只含嵌套转发时不产生空「name: 」行（text==='' 不 push），嵌套行自带子展开头，属主昵称不重复叠加——观感可接受 |

## 4. PR #78 正文核实（GitHub API 实测）

- 含 **`Fixes #75`**（批次 B 最后合入批声明，#77 批次 A 已合入）✓
- 取舍说明完备：async 化 vs 两阶段收集的取舍及理由（两阶段会把嵌套内容挪离节点语序）；不加重试的理由并引用 issue 的 SnowLuma 空包原文 ✓
- 验证数字：单 spec 5 passed；全量 68 文件 / 1209 passed | 5 skipped ✓（与本次独立复跑一致）
- head sha `55d003e51df71b9694a215f013d7fe5207061f7e`、base `5e6cfcc` 与本地 fetch 实测一致；mergeable_state=clean

## 5. 最终结论

**放行合并。** 四条验收全过、五类风险点逐条核实无阻塞项、干净 worktree 独立复跑全量全绿且数字与 PR 声明一致、lib 镜像可证明同步、零新依赖零回归。无最小修改项要求。

（置信度：高——唯一残余不确定性为真机 NapCat/SnowLuma 差异下的行为，按计划该验证放验收阶段，不阻塞本 PR。）
