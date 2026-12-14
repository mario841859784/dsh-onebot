# T9b — issue #75 批次 B：嵌套合并转发递归展开（实施总结）

- 执行：issue75-b-exec · 2026-12-14
- PR：https://github.com/mario841859784/dsh-onebot/pull/78（**Fixes #75**，批次 B 最后合入批，未合并）
- 分支：`fix/issue75-nested-forward-expand`（commit `55d003e`）
- 基线：`origin/main` = `5e6cfcc`（含 PR #77 批次 A merge commit，fetch 后核实）
- 实施方式：仓库外临时 worktree `/tmp/dsh-issue75b`（`git worktree add … origin/main`），主工作树未触碰（其 DEVLOG.md 修改与未跟踪文件属 T10 发版会话，原样保留）

## 改动

| 文件 | 内容 |
|---|---|
| `src/inbound.ts` | `nodeContentText` 改 async + 新增 `type:'forward'` 分支（取 `data.id ?? data.resId`，与 parseMessage fallback 一致）；`expandForward` 加 `depth`/`visited` 参数（默认值不变，既有调用方零改动）；新增 `FORWARD_MAX_DEPTH = 2` |
| `lib/inbound.js`、`lib/types/inbound.d.ts` | build 重新产出（`DSH_ROOT=/vol2/@appdata/Harness/server/0.3.0-alpha.1/node_modules ./scripts/build.sh`） |
| `tests/issue75-nested-forward.spec.ts` | 新增 5 例 |

## 关键取舍

- **async 化而非两阶段**：`nodeContentText` 仅被 `expandForward`（本就 async）与其自身递归调用，async 化波及面最小；两阶段会把嵌套内容挪到消息尾部、脱离所在节点语序。嵌套展开产出逐行并入外层 `lines`，截断与自查提示自动生效。
- **限深 ≤2 层 + visited 防环**：第 3 层起不发起 API 调用，产一行占位；resId 自引用/跨层环（A→B→A）第二次出现即占位，不死循环。
- **不加重试**（计划明确）：SnowLuma 空包（issue 原文「payload 未就绪直接返回空包抛错」）已由 `expandForward` 既有 try/catch + 原因码占位兜住，PR body 已引用说明。

## 验证（worktree 内实测）

```
./scripts/build.sh            # 通过，lib/ 镜像重新产出
npx tsc --noEmit              # 通过
npx vitest run                # Test Files 68 passed (68)；Tests 1209 passed | 5 skipped
npx vitest run tests/issue75-nested-forward.spec.ts
                              # 1 file / 5 tests passed
```

- 68 文件口径 = #77 后基线 67 文件 + 本批 1 新 spec；首轮开发中 `tests/mapping-settings.spec.ts` 曾有读盘竞态 flake 前科（#77 备注同款，registry 域），本次全量一轮全绿未复现。
- 主树 `.agents/worktrees/` 两个遗留副本（dsh-da4aa451/dsh-f107cbd9）不属本任务口径，未触碰；191/193 的旧口径系该污染所致，忽略。

## 验收对照（计划 §3 批次 B 原文 4 条）

1. ✅ 节点内嵌套转发文本出现在展开结果，不出现 `[非文本]`（spec 正路径断言 + `not.toContain('[非文本]')`）
2. ✅ 超深度一行占位、不死循环（`FORWARD_MAX_DEPTH=2`；spec 覆盖自引用与 A→B→A，get_forward_msg 调用次数断言）
3. ✅ 截断标记与 get_forward_msg 自查提示仍生效（spec 嵌套 20 节点×500 字符触发字符截断，断言 `(已截断，剩余 5 节点，可用 get_forward_msg 自查)`）
4. ✅ build + tsc + 全量测试通过（数字见上）

## 收尾

- worktree `/tmp/dsh-issue75b` 已 `git worktree remove` 清理；本地分支保留（PR 评审用），远端分支已推送。
- 未合并 PR（合并由编排者在独立评审后安排）；合并 #78 后 issue #75 自动关闭。
