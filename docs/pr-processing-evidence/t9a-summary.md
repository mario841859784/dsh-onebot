# T9a — issue #75 批次 A 实施证据（fix/issue75-quote-forward-expand）

- 日期：2026-12-14；执行者：issue75-a-exec（lead 委派子代理，最小变更工程师 persona）
- 任务书：docs/design/pr-issue75-plan.md §3 批次 A（实施前已读全文核对验收标准）
- 仓库：mario841859784/dsh-onebot

## 结论

- PR：<https://github.com/mario841859784/dsh-onebot/pull/77>（`Refs #75`，批次 A，按任务书未合并，待独立评审）
- commit：`22b2b4d` fix(inbound): 引用合并转发展开为实际内容（引用路径接 expandForward）
- 分支：`fix/issue75-quote-forward-expand`（基于 origin/main = `d65b974`，推送完成）
- issue 回评：<https://github.com/mario841859784/dsh-onebot/issues/75#issuecomment-7701777674>（中文，致谢报告人 mc0676，说明批次 B 跟进）

## 验证数字（worktree /tmp/dsh-issue75a）

- `DSH_ROOT=/vol2/@appdata/Harness/server/0.3.0-alpha.1/node_modules ./scripts/build.sh`：通过
- `npx tsc --noEmit`：通过
- `npx vitest run tests/issue75-quote-forward.spec.ts`：Test Files 1 passed (1)；Tests 3 passed (3)
- `npx vitest run` 全量：Test Files **67 passed (67)**；Tests **1204 passed | 5 skipped (1209)**
  - 第一轮曾 1 败：`tests/mapping-settings.spec.ts:467`（JSON 读盘竞态 flake，registry 域，与本改动无关）
  - 核实过程（全部只读）：基线 `d65b974` detached worktree（/tmp/dsh-baseline，node_modules 软链）复跑该文件 20/20 过；本分支隔离复跑 20/20 过；全量第二轮全绿。判定为并发时序 flake，非本 PR 引入（PR body 已备注）。

## 改动清单（4 文件，+268/−32，零新依赖，package-lock.json 零改动）

- `src/inbound.ts`：expandQuote 改用 `parseMessage(segments, raw)` 出参取被引用消息 `forwardId` → 调用现有 `expandForward(forwardId)`，展开文本（`[合并转发 id=…]` 头 + 节点原文）拼进 `[引用]`/plain 引用段替代纯占位；接口失败/空响应/无文本节点复用既有原因码占位降级（`[合并转发 id=… 未展开: api-error|empty-response|no-text-nodes]`），不阻塞引用主路径、不抛消息层；新增 `private quoteImageNote(url, file)`，引用消息自带图片与引用的合并转发嵌图共用一条落地管线（`[引用里的图片:path]`，GIF 分帧跟随主开关）
- `tests/issue75-quote-forward.spec.ts`：新增 3 用例——正路径（`[合并转发 id=qf-1]`+节点文本非纯占位）、反路径（三 reply 注入 api-error/empty-response/no-text-nodes）、图片路径（HTTP server 落地 PNG + `[引用里的图片:path]` 断言）
- `lib/inbound.js`、`lib/types/inbound.d.ts`：构建镜像（build 产出，未手改）
- 设计取舍（PR body 已说明）：未加延迟重试——expandForward 已有 try/catch 兜底降级，引用场景加重试只放大上下文组装延迟且失败仍落占位；批次 B 亦不加重试
- `src/cq.ts` 零改动：`parseMessage` 已导出且 `forwardId` 字段现成，无需 segmentText 出参扩展（较计划涉及面再收窄）

## 验收对照（§3 批次 A 原文）

1. [x] 引用合并转发，上下文出现 `[合并转发 id=…]` + 节点文本非纯占位（spec 用例 1）
2. [x] mock `get_forward_msg` 抛错/返回空，引用仍正常渲染带原因码占位（用例 2，三原因码逐一断言）
3. [x] 引用带图片既有行为（`[引用里的图片:path]`）不回退；引用的合并转发嵌图同样落地（用例 3）
4. [x] build + tsc + 全量测试通过；新增 spec 覆盖正/反两条路径（另加图片路径）

## 过程要点

- worktree 纪律：全部实施在 `/tmp/dsh-issue75a`（`git worktree add -b fix/issue75-quote-forward-expand origin/main`，基线先 `git fetch` 核实）；主工作树全程未触碰，实施前后 `git status --porcelain` 对照一致（M DEVLOG.md + 5 项未跟踪文件原样保留，T10 发版会话改动零接触）
- 依赖安装：`npm install --legacy-peer-deps`（dsh-llm peer cordis~4.0.4 与 cordis 4.1.0 冲突需该旗标，与主树同款装法；未引入任何新运行时依赖）
- flake 排查纪律：只读核实，未改 registry 任何代码，未清理任何他人改动
- 过程日志：同目录 `t9a-vitest-run1-flake.log`（第一轮全量，含 flake 现场）与 `t9a-vitest-run2-fullgreen.log`（第二轮全绿）
- 收尾：/tmp/dsh-baseline（排查用临时基线 worktree）与 /tmp/dsh-issue75a 均确认无未保存内容后 `git worktree remove` 清理
