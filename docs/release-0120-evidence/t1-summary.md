# T1 验证门证据 — DSH_ROOT=0.3.0-alpha.1 实链实测（2026-12-14）

- 仓库：/vol2/@appshare/Harness/workspace/project1/dsh-onebot（main，HEAD 29966ea chore(release): 0.11.3）
- 执行前 git status --porcelain 复核：仅 3 个无关未跟踪项（.expert-routing/、.lib-backup-20261104-100157.tar.gz、dsh-onebot-snowluma.lock）+ 本计划书 docs/design/030-compat-plan.md（任务输入，PM 编制）；无任何已跟踪文件改动。

## 判定：全绿 → 路径 A（纯声明改动），继续 T2

## 实测结果

| 项 | 命令 | 结果 |
|----|------|------|
| 1. link-host + build | `DSH_ROOT=/vol2/@appdata/Harness/server/0.3.0-alpha.1/node_modules ./scripts/build.sh` | EXIT=0，src→lib 构建成功 |
| 2. link-host 清单 | `ls node_modules/@deepseek-ai/` | **20 包**（LINK_PKGS 数组实测 20 项：cordis、cosmokit、schemastery、dsh-agent、dsh-brand、dsh-llm、dsh-scope、dsh-session、dsh-session-format(-catalog/-v0-to-v1…v3-to-v4)、dsh-system-prompt、dsh-timeout、dsh-tools、dsh-typert-protocol、dsh-user-approval、dsh-util-values），全部符号链接指向 0.3.0-alpha.1 宿主。**事实偏差：计划书 §0.2/F4 写"22 包"，实测 LINK_PKGS=20 项**；不影响验收（全部存在、build 成功） |
| 3. tsc | `npx tsc --noEmit` | EXIT=0，零错误（日志 0 行） |
| 4. vitest | `npx vitest run` | EXIT=0：**191 个测试文件全通过，3575 通过 + 15 skipped（共 3590）**；Duration 160.23s。注：vitest 一并发现了 .agents/worktrees/ 下 worktree 副本内的测试（该目录不在 git status 未跟踪项中，属仓库既有状态，未触碰） |
| 5. semver M1 失配坐实 | `npx semver 0.3.0-alpha.1 -r '<旧六分支并集>'` | **空输出，EXIT=1** → 0.3.0-alpha.1 不在现声明范围（失配坐实） |
| 6. semver M2 覆盖坐实 | `npx semver 0.3.0-alpha.1 -r '>=0.3.0-alpha.1 <0.4.0-0'` | **回显 0.3.0-alpha.1，EXIT=0** → 新分支覆盖 |
| 7. D1 cordis 事实 | `npx semver 4.2.0-alpha.4 -r '^4.0.2'` | **空输出，EXIT=1** → 宿主 cordis 4.2.0-alpha.4 不满足插件声明 ^4.0.2（node-semver 预发布规则下严格 satisfies=false） |
| 8. R4 实链版本复核 | `node -e require(...schemastery/package.json).version` | **3.20.0-alpha.4**（与计划 §2 下限一致，无需调整）；cordis 实链 **4.2.0-alpha.4** |

## D1 结论（如实记录，本轮 cordis 不动）

semver 事实已采：4.2.0-alpha.4 对 `^4.0.2` 不满足（M3 空）。安装门实测（npm pack/install 门控行为）**待发版阶段实链验证**；本轮 **cordis peer 不扩**，DEVLOG 如实记录「semver 事实已采、安装门实测待发版阶段、cordis 未扩」。

## 原始日志

- t1-build.log / t1-tsc.log / t1-vitest.log / t1-semver-matrix.log（本目录）

## 宿主环境

- DSH_ROOT=/vol2/@appdata/Harness/server/0.3.0-alpha.1/node_modules；宿主 0.3.0-alpha.1；node_modules 符号链接重链属 link-host 设计行为（不入库）。
