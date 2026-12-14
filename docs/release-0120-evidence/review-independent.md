# 0.12.0 发版前独立评审（review-independent）

- 评审人：代码审查员（独立评审，评审者≠实现者）
- 日期：2026-12-14
- 评审对象：dsh-onebot 工作树未提交改动（HEAD=29966ea 0.11.3），共 6 文件：package.json、README.md、README.en.md、docs/semver-matrix.md、DEVLOG.md、tests/commands.spec.ts
- 评审基准：docs/design/030-compat-plan.md（§0 F1–F8、§2–§7）；0.5.0 先例 DEVLOG.md:694-709；仓库根 AGENTS.md
- 证据目录：docs/release-0120-evidence/（15 件）
- 方法：纯只读对账（git status/diff/show + 文档与日志逐项比对），未运行 build/tsc/vitest，未修改任何仓库文件；本文件为唯一写产物

## 总览

| 分级 | 数量 | 摘要 |
|------|------|------|
| critical | 0 | 无 |
| major | 0 | 无 |
| minor | 2 | DEVLOG 悬空引用"见下条 T6"；package-lock.json 未随声明同步（有先例分歧、已文档化） |
| nit | 2 | t2 日志未记录所用命令；计划 §2 漏列 tests 连带（已授权闭环，记录性） |

六项清单全部通过；不发现任何 src/ 改动、新运行时依赖、红线违反或文档值与日志不符。

## 清单逐项结论

### 1. semver 语义正确性 — ✅ 通过

- 新第七分支 `>=0.3.0-alpha.1 <0.4.0-0`（package.json:50）：下限=实测覆盖的 0.3.0-alpha.1（排除未实测的 0.3.0-alpha.0，符合计划 §1 准入下限原则与 0.5.0 先例 DEVLOG.md:697）；上界 `<0.4.0-0` 挡住 0.4.0 线及其一切预发布（0.4.0-0 为最小 0.4.0 预发布）。
- 旧六分支逐字保留、顺序不变、仅在末尾追加（git diff package.json 实证，hunk 为纯行替换+追加）。
- 7 个 dsh-* peer 各追加同款分支：dsh-agent 由五分支→第六分支，其余 6 个由四分支→各第五分支（package.json:77-83），与计划 §2 表（docs/design/030-compat-plan.md:71-74）逐项一致。
- `@deepseek-ai/schemastery` 追加第三分支 `>=3.20.0-alpha.4 <3.21.0-0`（下限=宿主实链实测版本，package.json:84）；cordis `^4.0.2` 未动（D1）；直接依赖 schemastery `^3.18.0` 未动。
- R2 取舍（`>=0.3.0-alpha.1` 覆盖同元组后续预发布 0.3.0-beta/rc 与 0.3.x stable patch）已在 semver-matrix.md 新节与 DEVLOG 如实记录，与 0.5.0 先例（`>=0.2.0-rc.1` 覆盖当时未实测的 0.2.0 stable）同一取舍。

### 2. 实测真实性（文档值 vs 日志对账）— ✅ 通过

- engines 全范围 12 行矩阵（docs/semver-matrix.md:120-200 新节）：true 行 0.1.7-rc.2 / 0.2.0-rc.1 / 0.2.1 / 0.2.2-0 / 0.3.0-alpha.1 / 0.3.0-beta.1 / 0.3.0-rc.1 / 0.3.0 / 0.3.1 与 t2-semver-matrix.log:1-9 的 9 行回显逐行一致；false 行 0.3.0-alpha.0 / 0.4.0-0 / 0.4.0-alpha.1 在日志中无回显（空）=false，一致。
- 失配/覆盖/D1 坐实：t1-semver-matrix.log:1-8 —— M1 旧六分支对 0.3.0-alpha.1 EXIT=1（空）；M2 新分支回显 0.3.0-alpha.1 EXIT=0；M3 cordis 4.2.0-alpha.4 对 `^4.0.2` EXIT=1（空）。
- schemastery 矩阵（semver-matrix.md 新节）：3.19.0 / 3.20.0-alpha.4=true 与 t2-semver-schemastery.log:1-2 的 2 行回显一致；3.20.0-alpha.3 / 3.21.0-0 无回显=false，一致。
- **3.19.0=true 与计划期望差异的注明到位**：计划 §3 T4（:168）曾写「3.19.x=false」，semver-matrix.md 新节末注明确写出「规划期望曾写『3.19.x=false』，实测 3.19.0=true——`^3.18.0`（>=3.18.0 <4.0.0-0）本就覆盖 3.19.x stable，以实测为准」。该偏差是计划侧笔误，文档以实测为准且注明，处置正确。

### 3. 文档一致性 — ✅ 通过（含 1 项 minor）

- README.md:45 与 README.en.md:46 dsh 行：中英语义一致（「+ 0.3.0 线 ≥0.3.0-alpha.1」/ "+ 0.3.0 line ≥0.3.0-alpha.1"），在既有行式样内追加、措辞沿用（"@deepseek-ai/* peer 依赖同范围"为计划 T3 明确要求保持的既有措辞；schemastery peer 版本线与 dsh 线本就不同源，属先例继承的简化表述，未视为本轮缺陷）。
- 最后验证行 README.md:51 / README.en.md:52：双语均 2026-12-14、DSH_ROOT=0.3.0-alpha.1 实链构建、tsc 零错误、vitest 3575 用例全绿（15 skipped）、semver 矩阵引用——数字与 t6-vitest-final.log:8170-8172（`Test Files 191 passed (191)`、`Tests 3575 passed | 15 skipped (3590)`）精确一致。
- DEVLOG.md:1083-1090 新条目五段式齐全（动机/变更清单/semver 矩阵结论/验证链路/发版说明），与 0.5.0 先例 DEVLOG.md:694-700 形态一致；数字准确；D1 结论如实（cordis `^4.0.2` 未扩、安装门实测待发版阶段 live）；dsh.plugin.json 现状核实与处置（pack 清单不含该文件、宿主 manifest 取自发布包 package.json）有实证。
- 🔸 minor-1：DEVLOG.md:1089 验证链路段尾写「独立复核轮…**见下条 T6** 与 docs/release-0120-evidence/」，但本轮 DEVLOG 未新增第二条 T6 条目（diff 仅 8 行=单条目）；T6 结果实际记录于 docs/release-0120-evidence/t6-summary.md。悬空前向引用将随 commit 固化为不准确记录。**建议在发版 commit 前把「见下条 T6 与」改为「见 docs/release-0120-evidence/（t6-summary.md）与」**（或补一条 T6 条目）。不阻塞发版。

### 4. 连带改动合规性（tests/commands.spec.ts）— ✅ 通过

- 本轮改动仅 2 行：tests/commands.spec.ts:18（it 描述 0.11.3→0.12.0）+ :19（toBe 断言），git diff 实证 2+/2-。
- 先例链核实（git show --stat）：a0fbdf0（0.9.19）/ 6c7c153（0.10.0）/ b035cbc（0.11.0）/ aa3e830（0.11.1）/ a6ab55b（0.11.2）/ 29966ea（0.11.3）六笔 release commit 均对该文件 2+/2-，形态完全一致。
- 根因与授权链清晰：t6-summary.md:13-17 记录初跑失败根因（T2 version bump 机械连带，T1 时 version 未动故全绿）与先例考证，经编排者（m00230）裁决授权后更新并复跑全绿。
- 记录性 nit-4：计划 §2 表（:66-76）漏列此项连带（t6-summary.md:15 已自证「计划 §2 表漏列此项」）；属计划侧遗漏而非实现越权，处置合规。可选在计划文档补注，不要求。

### 5. 红线遵守 — ✅ 通过

- git status --porcelain 终核（本评审现场复核）：修改仅 6 个预期文件；未跟踪项 = 3 个无关项（.expert-routing/、.lib-backup-20261104-100157.tar.gz、dsh-onebot-snowluma.lock）原样未动 + docs/design/030-compat-plan.md（计划书）+ docs/release-0120-evidence/（证据目录），与 F8/计划红线完全一致；未发现其他会话遗留改动。
- src/ 零改动（不在 status）；`grep '<0.3.0-0'` 在 src/ 零命中（本评审独立复核）。
- 无新增运行时依赖：package.json diff 仅 version（:3）+ engines（:50）+ 8 行 peer（:77-84），dependencies 块原样。
- cordis.patch.yml 未动（不在 status）；docs/ 既有验收证据未触碰；本评审未执行任何 git checkout/restore/clean。

### 6. 遗漏排查（对照计划 §2–§7）— ✅ 无实质漏项

- §2 建议值全部落地且无越范围改动；§3 T1 闸门全绿→路径 A 判定成立（t1-build.log / t1-tsc.log 0 字节 / t1-vitest.log + t1-summary.md）；T6 三项复跑 EXIT=0（t6-build.log / t6-tsc.log 0 字节 / t6-vitest-final.log）+ npm pack 清单（t6-pack.log:2-7,98-107：非 lib/ 仅 LICENSE、README×2、cordis.patch.yml、package.json，无 *.bak-*、无 dsh.plugin.json）+ git status 终核（t6-summary.md:26-35）。
- 装载冒烟留待 live（t6-summary.md:37-39），与计划 T6 可选项及 0.5.0 先例（DEVLOG.md:706-707）一致，已如实标注。
- README 安装门指引（README.md:85-86 / README.en.md:90-91）：两 README 各仅 2 行变更（diff 实证），指引文案按计划预期未改。
- dsh.plugin.json 处置：DEVLOG 变更清单记录现状核实（engines 为同款六分支形态，与计划编制假设有偏差并已上报）+ pack 实证不发布 → 本轮不动，闭环合规。
- T7 发版未执行（需用户批准），工作树不提交为预期状态——与计划 §7 一致。
- 🔸 minor-2（记录性）：package-lock.json 仍记录旧 engines/peer 声明，本轮未同步。DEVLOG 已文档化理由（npm 元数据、宿主校验不消费 lock）；但 0.11.0 先例（b035cbc）曾同步 lock，先例存在分歧。发版 commit 时顺手同步 lock（或下次 npm install 自然收敛）可消除漂移；不阻塞。
- 🔸 nit-3（证据自足性）：t2-semver-matrix.log / t2-semver-schemastery.log 仅含回显结果、未记录所用命令/范围（对照 t1 日志的 === 分节头）。输出与文档表完全吻合且可独立复现（命令已写入 semver-matrix.md 新节），仅为归档完备性建议。

## 最终结论

**有条件放行**：semver 语义、实测对账、双语文档、连带改动、红线、遗漏排查六项全部通过，无 critical/major；放行条件为发版 commit 前修正 DEVLOG.md:1089 的悬空引用（minor-1，一行措辞），minor-2/nit-3/4 为可选顺手项，均不阻塞 npm publish 与 live 流程。

**置信度：高。** 存疑处点名：①T1 轮 vitest 的 Duration 160s 未直接对账（DEVLOG 引 T1 轮，本评审只核了 T6 终跑 158.02s；用例数 3575/15 两轮一致、t6-summary.md:17 自证「与 T1 基线一致」，风险极低）；②t2 两条 semver 日志未带命令头，"日志确由所述范围产生"依赖输出形态与文档吻合的间接判断（可 30 秒复现验证）。

## 证据索引

- 声明 diff：package.json:3,50,76-84；tests/commands.spec.ts:18-19
- 文档 diff：README.md:45,51；README.en.md:46,52；docs/semver-matrix.md:120-200（新节）；DEVLOG.md:1083-1090（新条目）
- 实测日志：docs/release-0120-evidence/t1-semver-matrix.log（M1/M2/M3）、t2-semver-matrix.log、t2-semver-schemastery.log、t6-vitest-final.log:8170-8172、t6-pack.log、t6-summary.md
- 基准与先例：docs/design/030-compat-plan.md（§1:53 准入下限、§2:66-83 建议值、§3:86-203、§9:268-277 红线）；DEVLOG.md:694-700（0.5.0 五段式先例）、:697（准入下限与 grep 复核先例）
- 本评审产物：docs/release-0120-evidence/review-independent.md

## 编排者处置记录：minor-1 已闭环（2026-12-14）

处置人：devlog-fix（最小变更工程师 persona，负责 minor-1 发版前阻塞项闭环）。

- 修正前（DEVLOG.md:1092，0.12.0 条目「验证链路」段末）：
  ……声明改动后的独立复核轮（build/tsc/vitest 复跑 + npm pack 清单 + git status 终核）**见下条 T6 与 docs/release-0120-evidence/**。
- 修正后（DEVLOG.md:1092，行内唯一替换）：
  ……声明改动后的独立复核轮（build/tsc/vitest 复跑 + npm pack 清单 + git status 终核）**记录于 docs/release-0120-evidence/t6-summary.md 与同目录 t6-*.log**。
- 依据（只读核实）：DEVLOG.md 共 1093 行，纯追加日志，0.12.0 条目头条在 1087 行、为文末最后一条，不存在「下条」；实际复核内容已核实存在于 docs/release-0120-evidence/t6-summary.md 及同目录 t6-build.log、t6-tsc.log、t6-vitest-final.log、t6-pack.log（ls 核实在列）。段内其余文字与 1093 行「发版说明」未动。
- 验证输出：
  - `grep -n '见下条 T6' DEVLOG.md` → 零命中（修正前仅 DEVLOG.md:1092 一处）。
  - `git diff --numstat` 改后：`8 0 DEVLOG.md`，与改前基线 `git diff --stat`（DEVLOG.md 8 插入 0 删除）一致——本轮为行内替换、零行数漂移；README.en.md 2/2、README.md 2/2、docs/semver-matrix.md 81/0、package.json 10/10、tests/commands.spec.ts 2/2 与基线逐一相同。
  - 基线既有未提交改动（本轮之前已存在，未触碰、未清理、未使用 git restore/checkout/clean）：M DEVLOG.md / README.en.md / README.md / docs/semver-matrix.md / package.json / tests/commands.spec.ts；未跟踪 ?? .expert-routing/、.lib-backup-20261104-100157.tar.gz、docs/design/030-compat-plan.md、docs/release-0120-evidence/、dsh-onebot-snowluma.lock。
- 本轮写入范围：仅 DEVLOG.md:1092 一处措辞 + 本处置记录追加（review-independent.md 末尾）。未做 nit-3/nit-4（评审判可选不阻塞）。
- 置信度：高。minor-1 闭环。

—— devlog-fix
