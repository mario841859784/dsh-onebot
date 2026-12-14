# T6 复核轮证据 — 2026-12-14

## 三项复跑（DSH_ROOT=/vol2/@appdata/Harness/server/0.3.0-alpha.1/node_modules）

| 项 | 结果 |
|----|------|
| build | EXIT=0 |
| npx tsc --noEmit | EXIT=0（零错误） |
| npx vitest run | 初跑 EXIT=1（1 失败，见下节）→ 断言连带修复并经授权后**终跑 EXIT=0：191 文件 3575 passed + 15 skipped，0 失败**（t6-vitest-final.log） |

## vitest 失败根因与处置（已闭环）

初跑失败：`FAIL tests/commands.spec.ts > commands > packageVersion resolves 0.11.3 under ESM (no "?")`，`AssertionError: expected '0.12.0' to be '0.11.3'`（tests/commands.spec.ts:19:30，it 描述 :18 同硬编码）。根因 = T2 version bump 的机械连带，非 flake、非 API 失配（T1 时 version 未动故全绿）。

**仓库先例考证（git 只读）**：a0fbdf0（0.9.19）起每次版本 bump commit 都同步更新该断言 2 行（it 描述 + toBe 各 1 行）——6c7c153（0.10.0，commit 信息明言「沿用 a0fbdf0 发版先例」）、b035cbc（0.11.0，另同步 package-lock.json）、aa3e830（0.11.1）、a6ab55b（0.11.2）、29966ea（0.11.3）。0.5.0 时代该测试尚不存在。计划 §2 表漏列此项。

**处置**：上报编排者后经 **lead 裁决授权（授权来源 = 编排者 m00230 决策消息）** 同步更新 tests/commands.spec.ts 两行（0.11.3→0.12.0，仅 it 描述 + toBe，无其他改动；git diff 实证 4 行精确替换）。改后复跑：`npx vitest run tests/commands.spec.ts` EXIT=0（138 passed，t6-vitest-commands.log）→ 全量 `npx vitest run` **EXIT=0：191 文件 3575 passed + 15 skipped，0 失败**，与 T1 基线一致（t6-vitest-final.log）。

## npm pack --dry-run（PACK_EXIT=0）

- dsh-onebot-qq-0.12.0.tgz：95 文件，unpacked 1.4 MB
- 非 lib/ 文件仅：LICENSE、README.en.md、README.md、**cordis.patch.yml**（2.0kB）、package.json ✓
- 无 *.bak-* 残留 ✓；**dsh.plugin.json 不在包内（0 命中）**→ 宿主装载 bundle manifest 只能取自发布包 package.json，dsh.plugin.json 不参与发布包校验（T5 差异点闭环）
- 原始日志：t6-pack.log

## git status --porcelain 终核（收口态）

```
 M DEVLOG.md   M README.en.md   M README.md   M docs/semver-matrix.md
 M package.json   M tests/commands.spec.ts（经编排者 m00230 授权的 version 断言连带）
?? .expert-routing/  ?? .lib-backup-20261104-100157.tar.gz  ?? dsh-onebot-snowluma.lock  （3 个无关未跟踪项，未动）
?? docs/design/030-compat-plan.md（计划书，任务输入）  ?? docs/release-0120-evidence/（本轮证据目录）
```

与授权后的预期改动清单完全一致（6 个修改文件 + evidence 目录）。

## 装载冒烟

留待发版阶段 live 升级实测（先例 0.5.0 同款：DEVLOG.md:706-707）——本环境不启动宿主进程（计划红线 6）。

## 原始日志

t6-build.log / t6-tsc.log / t6-vitest.log / t6-pack.log（本目录）
