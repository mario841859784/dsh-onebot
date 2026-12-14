# 0.12.0 发版前 PM 检查点（T7 就绪度判定）

- 检查人：高级项目经理（发版前 PM 检查点，三环门禁最后一环；前两环=编排者终审、独立评审均已过）
- 日期：2026-12-14
- 检查对象：dsh-onebot 工作树未提交改动（HEAD=29966ea 0.11.3，6 文件），判定是否就绪进入 T7 发版
- 方法：纯只读对账（git status/diff/log + package.json 现场回读 + DEVLOG 现场核验 + 证据文档逐项比对），未重跑 build/tsc/vitest（终态全绿已由编排者与独立评审双重验证），未修改任何仓库文件；本文件为唯一写产物
- 红线复核：现场 `git status --porcelain` = 6 个预期修改文件 + 未跟踪项（.expert-routing/、.lib-backup-20261104-100157.tar.gz、dsh-onebot-snowluma.lock、docs/design/030-compat-plan.md、docs/release-0120-evidence/），与 T6 终核及评审记录完全一致；**未发现其他会话遗留改动**；本检查点未执行任何 git checkout/restore/clean

---

## 检查项 1：计划 §3 T1–T6 验收标准逐条对照实际证据

**结论：T1–T6 验收标准全部闭环，无未闭环项。**

| 任务 | 验收对照 | 证据 |
|------|---------|------|
| T1 验证门 | 6 条全过：①link-host 成功（实测 20 包全链 0.3.0 宿主；LINK_PKGS=20 vs 计划 22 为已记录事实偏差，全部存在、build 成功，不影响验收）；②tsc EXIT=0 零错误；③vitest 191 文件 3575 passed+15 skipped；④semver M1 失配坐实（旧六分支对 0.3.0-alpha.1 EXIT=1）/M2 覆盖坐实（EXIT=0）/M3 D1 事实（EXIT=1）；⑤摘要落 evidence；⑥判定=全绿→路径 A | t1-summary.md、t1-build.log、t1-tsc.log（0 字节）、t1-vitest.log、t1-semver-matrix.log |
| T2 声明扩展 | 4 条全过：本检查点现场回读 package.json——version=0.12.0；engines.dsh 七分支（旧六分支逐字保留、顺序不变，新分支 `>=0.3.0-alpha.1 <0.4.0-0` 追加在末尾）；dsh-agent 第六分支、其余 6 个 dsh-* peer 各第五分支；@deepseek-ai/schemastery 第三分支 `>=3.20.0-alpha.4 <3.21.0-0`；cordis `^4.0.2` 与直接依赖 schemastery `^3.18.0` 未动；dependencies 块原样（无新运行时依赖）；矩阵实测值与 t2 日志逐行一致（评审 §2 对账） | 本检查点 node 现场回读；review-independent.md §1/§2；t2-semver-matrix.log、t2-semver-schemastery.log |
| T3 README 双语 | 3 条全过：README.md:45 / README.en.md:46 dsh 行均含 0.3.0 线且中英语义一致；各 2+/2- 行精确替换（diff 实证） | review-independent.md §3；git diff --stat（README 各 2/2） |
| T4 semver-matrix | 3 条全过：81 行纯插入（81+/0-，0.5.0 及更早节原样、文末追加）；实测值与 t1/t2 日志一致；计划期望「3.19.x=false」笔误已在文档注明以实测为准（3.19.0=true） | docs/semver-matrix.md:120-200（新节）；review-independent.md §2 |
| T5 DEVLOG | 2 条全过：五段式齐全（DEVLOG.md:1087 头条，含实测数字与 D1 结论）；`<0.3.0-0` 在 src/ 零命中（评审独立复核） | DEVLOG.md:1087-1093；review-independent.md §3/§5 |
| T6 回归复核 | 4 条全过：①三项复跑 EXIT=0（终跑 191 文件 3575+15，初跑失败根因=version 断言机械连带、经编排者 m00230 授权修复，先例链考证完备）；②npm pack --dry-run 95 文件、非 lib/ 仅 LICENSE+README×2+cordis.patch.yml+package.json、无 *.bak-*、无 dsh.plugin.json；③git status 终核与预期完全一致（本检查点现场复核仍一致）；④装载冒烟结论明确=留待 live（与计划可选项及 0.5.0 先例一致） | t6-summary.md、t6-build.log、t6-tsc.log（0 字节）、t6-vitest-final.log:8170-8172、t6-pack.log、t6-vitest-commands.log |

## 检查项 2：计划 §1/§9 分支决策与红线执行情况

**结论：全部合规。**

- **路径 A 零 src/ 触碰**：T1 全绿判定成立；git status 无任何 src/ 文件，`grep '<0.3.0-0'` src/ 零命中（评审复核）；lib/ 未手改。tests/commands.spec.ts 2 行属 T2 version bump 的机械连带，先例链（a0fbdf0→29966ea 六笔 release commit 均 2+/2-）与授权链（编排者 m00230）完备，合规。
- **D1 未实测不扩 cordis**：cordis `^4.0.2` 原样未动（本检查点现场回读实证）；semver 事实已采（4.2.0-alpha.4 对 `^4.0.2` 不满足，M3）；安装门实测明确留待发版阶段 live，DEVLOG 如实记录——处置与计划 §1 D1 第 4 条一致。
- **R2 取舍已记录**：`>=0.3.0-alpha.1` 覆盖同元组后续未实测预发布（0.3.0-beta/rc）与 0.3.x stable，已在 semver-matrix.md 新节与 DEVLOG 如实记录，与 0.5.0 先例（`>=0.2.0-rc.1` 同构取舍）一致。
- **准入下限原则**：下限=实测覆盖的 0.3.0-alpha.1（排除 alpha.0）、上界 `<0.4.0-0` 挡 0.4.0 线——现场回读与计划 §2 建议值全文逐字吻合。
- **红线**：3 个无关未跟踪项原样未动；未发现其他会话遗留改动；cordis.patch.yml 未动；docs/ 既有验收证据未触碰；无后台进程/服务器；3 项事实偏差（LINK_PKGS 20、dsh.plugin.json 现状六分支非开放下限、计划矩阵 3.19.0 笔误）均已记录且不影响验收。

## 检查项 3：T7 六步前置条件完备性

**结论：前置条件完备，无缺失依赖；两个 commit 时决事项需编排者定夺（不阻塞）。**

| # | 步骤 | 前置完备性 |
|---|------|-----------|
| 1 | git commit（单笔 `chore(release): 0.12.0`，需用户批准） | 检查清单（编排者职责）：复跑三项（DSH_ROOT=0.3.0-alpha.1 下 build + `npx tsc --noEmit` + `npx vitest run` 零漂移）+ git diff 终审——**必经步骤，尚未发生，属 T7 执行时动作而非缺口**；minor-1 悬空引用已闭环（本检查点现场核实 DEVLOG.md:1092 现措辞、`见下条 T6` 零命中），不会固化进 commit；Conventional Commits、不带 (T1)/(T2) 标记。**决事项①**：docs/design/030-compat-plan.md（计划书，未跟踪）不在计划 §7 commit 清单内，commit 时需明确纳入（建议纳入，作规划记录归档）或显式排除。**决事项②**：可选 minor-2（package-lock.json 同步，0.11.0 先例 b035cbc 曾同步）评审判不阻塞，若折入随本笔 commit。 |
| 2 | npm publish（需用户批准） | token 环境变量流程已明确（`.secrets/dsh-release-tokens.env` → `$NPM_TOKEN`，临时 .npmrc 引 `${NPM_TOKEN}`，发布后即删、不落盘不入库，照 DEVLOG.md:705 惯例）；依赖：宿主存在该 token 文件、npm 发布权限。 |
| 3 | 发布核验 | 依赖：npm registry 网络可达；CDN 复制延迟 ~80s 后 `npm view --prefer-online dsh-onebot-qq` 核验 latest=0.12.0、engines.dsh 与 8 peer 均含新分支。 |
| 4 | live 升级（需用户批准） | 命令明确：`dsh plugin --profile web add dsh-onebot-qq@0.12.0`（宿主不重启）；宿主依赖点：目标宿主为 0.3.0-alpha.1（实测宿主即 /vol2/@appdata/Harness/server/0.3.0-alpha.1）、dsh CLI 可用、--profile web 配置存在、宿主在线；验收锚点=add 输出无 incompatible 提示（免豁免达成）+ bundle 不被跳过（装载冒烟，F6 语义）。 |
| 5 | 去豁免清理（需用户批准） | 依赖：该宿主此前是否对 0.11.x 用过豁免（计划预留 `dsh plugin revoke-version dsh-onebot-qq@0.11.3 --dsh-version 0.3.0-alpha.1` + compatibility.json 复核；若未用过则为空操作，记录即可）。 |
| 6 | 证据归档 | 依赖：无；落 docs/release-0120-evidence/（照 docs/release-050-live-evidence/ 先例形态）。 |

## 检查项 4：残余风险清单与建议

**结论：3 项残余风险，均有明确观测点与补救路径，恰由 T7 live 步骤承载；无不可控项。**

1. **R-D1（cordis 安装门行为待 live 实测）**：宿主 cordis 4.2.0-alpha.4 不满足插件声明 `^4.0.2`（M3 已坐实）。反向佐证：0.11.3 曾装于此宿主（步骤 5 预留其豁免撤销），若 dsh-market 门对 cordis peer 强校验则当时即应被拒——倾向不参与门控或宿主解析层重定向（README.md:76-78 机制），但未证实。**观测点=T7 步骤 4**；若实测被拒：补救=追加 `|| >=4.2.0-alpha.4 <5.0.0-0`（纯声明改动，计划 §1 D1 已预授权范围）→ 重切版本号再 publish，成本可控、路径明确。
2. **R-R2（新分支覆盖同元组未实测预发布）**：0.3.0-beta.1/rc.1 与 0.3.0/0.3.1 stable 未实测即被声明覆盖——与 0.5.0 先例同一取舍、已如实记录。**建议**（记录性，不扩当前范围）：宿主升级 0.3.0 stable 时复跑三项验证门作回归确认。
3. **装载冒烟留待 live**：免豁免的直接验收（bundle 不被跳过）只能在步骤 4 live 观测（本环境不启动宿主进程，计划红线 6）——与计划 T6 可选项及 0.5.0 先例一致，非缺口。

## 检查项 5：就绪判定

**结论：放行 T7 请批。**

判定依据：T1–T6 验收标准全部闭环（检查项 1）；分支决策与红线全部合规（检查项 2）；独立评审=有条件放行（无 critical/major），条件 minor-1 已闭环并经编排者验收（本检查点现场复核 DEVLOG.md:1092 现状证实）；3 项事实偏差均已记录且不影响验收；残余风险均有观测点与补救路径（检查项 4）。T7 六步每步需用户批准、commit 前检查由编排者执行（复跑三项 + git diff 终审）——均为 T7 执行时既定动作，非前置缺口。

**附带提交编排者（commit 时决，不阻塞）**：①docs/design/030-compat-plan.md 是否纳入发版 commit；②可选 minor-2（package-lock.json 同步）是否折入；③R2 的 stable 回归验证建议留档。

**置信度：高。** 存疑处点名：①t2 两条 semver 日志未带命令头（nit-3），「输出确由所述范围产生」依赖输出形态与文档表吻合的间接判断（评审同款局限，可 30 秒复现验证）；②T1 轮 vitest Duration 160s 未直接对账（评审同款；用例数 3575/15 两轮一致，风险极低）；③本检查点未重跑 build/tsc/vitest（任务书边界=只读对账），commit 前编排者复跑仍是计划 §7 分工的必经步骤。

## 证据索引

- 计划基准：docs/design/030-compat-plan.md（§1 分支决策、§2 建议值、§3 T1–T6 验收标准、§7 发版六步、§9 红线与风险）
- 实施证据：docs/release-0120-evidence/t1-summary.md、t2-semver-matrix.log、t2-semver-schemastery.log、t6-summary.md、t6-build.log、t6-tsc.log、t6-vitest-final.log、t6-vitest-commands.log、t6-pack.log、t1-* 四件日志
- 独立评审：docs/release-0120-evidence/review-independent.md（含 minor-1 处置记录，devlog-fix 2026-12-14）
- 本检查点现场核实：git status/log/diff --stat、package.json 字段回读（version/engines.dsh/8 peer/dependencies）、DEVLOG.md:1092、grep `见下条 T6` 零命中
- 本检查点产物：docs/release-0120-evidence/pm-checkpoint.md

---

*检查人：高级项目经理　2026-12-14。本检查点为只读对账产物，未重跑构建/测试，未修改任何仓库文件。*
