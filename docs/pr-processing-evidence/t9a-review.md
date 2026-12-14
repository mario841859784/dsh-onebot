# T9A — PR #77 独立评审报告（issue #75 批次 A）

- 评审人：代码审查员
- 日期：2026-12-14
- 对象：PR #77 `fix/issue75-quote-forward-expand` @ `22b2b4d`（单提交，基于 origin/main `d65b974`，Refs #75）
- 权威规格：docs/design/pr-issue75-plan.md §3 批次 A（验收 4 条 + 降级硬性验收项）
- 评审方式：独立 detached worktree `/tmp/dsh-review77`（`git worktree add 22b2b4d --detach`）全流程复跑；主工作树只读，未触碰任何并行会话未提交改动（DEVLOG.md、docs/ 证据等原样）；零 `checkout/restore/clean` 类操作
- 结论：**放行**（无阻塞项；3 个 💭 小项均为后续清理建议，不构成合入条件）

---

## 1. 计划验收 4 条逐条对照

| # | 验收标准 | 结论 | 证据 |
|---|---|---|---|
| ① | 引用合并转发，上下文出现 `[合并转发 id=…]` + 节点文本非纯占位 | ✅ | 实现走 `parseMessage` 出参取 `forwardId`（src/inbound.ts:767,787-799）→ `expandForward` 产出带 id 头+节点原文；spec 用例 1 断言 `[引用]小红: [合并转发 id=qf-1]\n小明: 转发内容` 且 `not.toMatch(/\[合并转发\]/)`（正则不会误匹配带 id 的头） |
| ② | mock `get_forward_msg` 抛错/返回空，引用仍渲染带原因码占位 | ✅ | spec 用例 2 三条 reply 分别注入 throw/空 messages/无文本节点，逐一断言 `[合并转发 id=qf-err 未展开: api-error]`、`empty-response`、`no-text-nodes`；三码齐全 |
| ③ | 引用带图片既有行为（`[引用里的图片:path]`）不回退 | ✅ | 既有图片落地逻辑逐字搬入 `quoteImageNote`（含 GIF 分帧跟随主开关、单图失败静默），行为零变化；spec 用例 3 经本地 HTTP server 落 PNG 并读盘核字节，还额外验证了「引用的合并转发嵌图走同管线」这一增强 |
| ④ | build + 全量测试过；新 spec 覆盖正/反路径 | ✅ | 本评审独立复跑（见 §5 真实数字）；tests/issue75-quote-forward.spec.ts 3 用例覆盖正/反/图片 |

## 2. 降级路径完备性（重点项）

**结论：三类失败全覆盖，不阻塞、不上抛；非 forward 引用逐字零回归。**

- `expandForward`（src/inbound.ts:966-1010）内部 try/catch：抛错→`api-error`（:1005-1008）、空 nodes→`empty-response`、有 nodes 无文本→`no-text-nodes`（:996-999），一律返回占位文本，**绝不上抛**；
- `expandQuote` 外层再兜一层 try/catch（:760-816），任何残余异常降级为空引用 + debug 日志 + trace，不到消息层；
- 非 forward 引用不回归的等价性证明：`segmentText` 本就是 `parseMessage(segments, raw).text` 的薄包装（src/cq.ts:493-495），`cqUnescape(parseMessage(...).text)` 与旧代码逐字等价；`plain` 样式分支（:807-810）同样吃到展开文本与 plain 版原因码文案（forwardFailedText :1014-1017）；
- **「不加延迟重试」取舍——表态：同意。** 理由：①expandForward 失败占位符自带 resId，模型可经白名单 `get_forward_msg` 工具自助复查补救，重试的收益被部分覆盖；②AGENTS.md 禁随手调退避参数，正文路径同样无重试，行为一致性优先；③引用路径是上下文组装的同步段，加重试线性放大首字延迟。残余风险敞口=SnowLuma payload 未就绪窗口内一次失败即落占位（该轮上下文无节点文本），属可接受且批次 B 有 `get_forward_msg` 健壮性打磨承接。

## 3. quoteImageNote 质量与重复度

- 质量良好：TSDoc 注释完整说明空串约定与静默降级；与被替换的内联逻辑逐字一致，无行为漂移；抽取后引用消息自带图与转发嵌图共用单一落地管线，消除了本次改造本可能产生的复制粘贴。
- 重复度：与正文路径的 resolve+get_image 样板（src/inbound.ts:690-692）仍存 ~8 行形似代码，但两者输出形态不同（正文 `[图片]` 占位+OCR ref vs 引用 `[引用里的图片:path]` 注记），不宜在本 PR 强行合并；💭 可留待后续抽共享 helper。

## 4. 执行者声明核实（cq.ts 零改动）

✅ 属实。`git diff --name-only d65b974..22b2b4d` 仅 4 文件：`src/inbound.ts`、`lib/inbound.js`、`lib/types/inbound.d.ts`、`tests/issue75-quote-forward.spec.ts`。`parseMessage` 确已导出 `forwardId`（src/cq.ts:33-40 接口字段、:449 赋值、:489 返回），无需改 cq.ts——较计划预判的涉及面进一步收窄，是合理的简化而非偷懒。

## 5. 全量测试真实数字（必查项，独立复跑）

**本评审在干净 detached worktree 完整复跑 `npx vitest run`：exit 0，Test Files 67 passed (67)，Tests 1204 passed | 5 skipped (1209)。与执行者声明逐字一致。**

- 「67 vs 193 文件」差异判定：**22b2b4d 分支的 tests/ 目录恰好就是 67 个 spec 文件**（主树当前 66 个 + 本 PR 新增 1 个 = 67，实测统计），执行者数字即本分支全量真实口径，绝非收集范围被砍或半截运行；编排者 T8 记录的「约 193 文件 3579 过」与本仓库 tests/ 规模（66-67 个 spec）对不上，疑为另一仓库/口径的数字（无法复原 T8 现场求证，存疑处如实点名）。**该差异不动摇「全量测试过」的验收。**
- 环境诊断附带发现：干净 worktree 裸跑 `npm install` 会因 npm 11 严格 peer 解析 ERESOLVE（dsh 系宿主包 peer cordis 版本矩阵互斥，本评审复现同一报错），须 `--legacy-peer-deps`（与执行者/主树同款装法）。此为环境因素，非 PR 缺陷；建议 README 或 AGENTS.md 有朝一日记录该旗标。
- flake 复核：`tests/mapping-settings.spec.ts:467` 在本次全量中未复现（全绿），执行者 run1 现场日志（t9a-vitest-run1-flake.log）与其 run2 全绿日志均存档，支持「并发时序 flake、非本 PR 引入」判定。

## 6. 工程规约核对

- lib/ 镜像：评审 worktree 用 `./scripts/build.sh`（DSH_ROOT 指向宿主 0.3.0-alpha.1）重新构建后 `git diff` **0 行**——提交内 lib/ 与 src/ 构建产物逐字节一致，未手改 ✅
- 无新运行时依赖：package-lock.json 零改动、dependencies 未变 ✅
- 提交规范：`fix(inbound): …` 单提交、尾部无 agent 标记（符合惯例）、正文中文、`Refs #75`（批次 A 用 Refs、不合 Fixes，与计划 §3 拆分约定一致）、一个 PR 只做一件事（未夹带嵌套展开等批次 B 内容）✅
- 禁区：cordis.patch.yml 等机器级配置未触碰 ✅

## 7. 小改进（💭，均不阻塞合入）

1. src/inbound.ts:774-775 的 `url`/`file` 局部常量在改造后已无引用（:777-778 重新内联三元计算），属死代码，建议后续 PR 顺手删（tsconfig 未开 noUnusedLocals，tsc 不报）。
2. 一条被引用消息含**多个** forward 段时：parseMessage 对每段 push 一个 `[合并转发]` 占位且 `forwardId` 覆盖为最后一个，本实现只剥首个占位、只展开最后一个 id——既有行为本就是纯占位，本 PR 属净改善，完整多转发展开留批次 B 即可。
3. 被引用消息的字面文本恰含 `[合并转发]` 且同时带 forward 段时，`:798` 的 `replace` 会误剥首个字面占位（纯上下文文本层面、无注入面，概率极低）。

## 8. 结论

**放行。** 验收 4 条全过且有测试钉住；降级路径完备、非 forward 引用逐字零回归；重试取舍合理；执行者全部声明（改动面、cq.ts 零改、测试数字、flake 定性、lib 镜像）经独立复跑逐项属实。

评审环境痕迹：/tmp/dsh-review77（评审 worktree，已清理）、/tmp/review77-{src,lib}.diff 与 /tmp/review77-{build,tsc,vitest}.log（原始日志存档）。

—— 代码审查员
