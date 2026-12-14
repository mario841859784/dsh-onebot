# DSH 0.3.0 线兼容分支扩范围 — 实施计划（仅规划，未执行）

- 编制：高级项目经理（委派任务书 2026-12-12）
- 状态：**计划文档。本文档本身是本任务唯一产物；文中所有实施动作均未执行。**
- 目标仓库：`/vol2/@appshare/Harness/workspace/project1/dsh-onebot`（main，当前版本 0.11.3，工作树干净）
- 实测宿主：`/vol2/@appdata/Harness/server/0.3.0-alpha.1/node_modules`
- 任务目标：让 engines.dsh 与 8 个 peer 声明覆盖 0.3.0 线（含 0.3.0-alpha.1），使插件在 0.3.0 宿主上**免豁免**装载（宿主 dsh-app-boot 对 engines.dsh 失配且未豁免的插件跳过整个 bundle，见 F6）。

---

## 0. 只读核实结果（本计划的全部事实依据，2026-12-12 核实）

| # | 事实 | 证据 |
|---|------|------|
| F1 | version 0.11.3；`engines.dsh` 为六分支并集，上限全部 `<0.3.0-0`，0.3.0 线（含 0.3.0-alpha.1）不被声明支持——**有意设计，非遗漏** | `package.json:3`、`package.json:50`；`docs/semver-matrix.md:95`、`:117`（实测 0.3.0-alpha.1=false） |
| F2 | 8 个 `@deepseek-ai/*` peer：7 个 dsh-* peer 上限 `<0.3.0-0`；`@deepseek-ai/schemastery` 为 `^3.18.0 \|\| >=3.18.6-alpha.1 <3.19.0-0`，对宿主实际版本 **3.20.0-alpha.4 同样失配**（新发现，任务书口径的"8 peer"含它） | `package.json:75-86`；宿主盘点（见 §0.2） |
| F3 | 0.5.0 先例全流程可复制：engines.dsh + 8 peer 追加分支、README×2 兼容表 dsh 行、semver-matrix 追加矩阵节、DEVLOG 条目、两笔 commit、npm publish 环境变量 token、`npm view --prefer-online` 核验、live 升级去豁免 | `DEVLOG.md:694-709`（grep「第四分支」定位） |
| F4 | 构建期 peer 解析自宿主安装：`build.sh` 先跑 `link-host.sh`（把 22 个 `@deepseek-ai/*` 包软链入插件 node_modules）；宿主定位支持 `DSH_ROOT` 逃生门（最高优先级，专为无 dsh 在 PATH 的环境） | `scripts/build.sh:13-30`、`scripts/link-host.sh:18-112` |
| F5 | dsh-market 兼容门按 peer 范围 semver 校验，失配即拒绝安装；engines 为提示性字段但宿主装载期强校验 | `docs/semver-matrix.md:5-8`、`:59-60`；F6 |
| F6 | **宿主 dsh-app-boot 对插件 engines.dsh 失配且未豁免时跳过整个 bundle**：`evaluatePluginCompatibility(bundleManifest, exemptions)` 结果非 exempted 即 `throw`（bundle 不进 layers）。豁免命令 `dsh plugin allow-version`（0.5.0 先例用 compatibility.json 白名单 + `dsh plugin revoke-version` 撤销） | `dsh-app-boot/lib/index.js:9608-9625`（本会话只读复核）；`README.md:85-86`；`DEVLOG.md:707` |
| F7 | README 双语兼容表位置与现状：`README.md:45` dsh 行（「0.1.5/0.1.6/0.1.7 全线 + 0.2.0 线 ≥0.2.0-rc.1」）、`:51` 最后验证行、`:85-86` 安装兼容门指引；`README.en.md:46`、`:52`、`:90-91` 对应英文 | `README.md:41-51,85-86`；`README.en.md:42-52,90-91` |
| F8 | 工作树干净：仅 3 个与本任务无关的未跟踪项（`.expert-routing/`、`.lib-backup-20261104-100157.tar.gz`、`dsh-onebot-snowluma.lock`），**一律不动** | git status 只读复核（2026-12-12） |

### 0.1 dsh-app-boot 失配跳过逻辑复核摘录

`@deepseek-ai/dsh-app-boot/lib/index.js`（0.3.0-alpha.1 宿主）:

```js
9618:  const issue = evaluatePluginCompatibility(bundleManifest, exemptions);
9619:  if (issue !== void 0 && !issue.exempted) throw new Error(pluginCompatibilityWarning(issue));
```

throw 发生在每个 bundle 的 try 循环内 → 失配且未豁免的插件 bundle 不进入 layers，即**整体跳过**。这就是「扩声明以免豁免」的动机与验收锚点（扩范围后同一装载路径不再 throw）。

### 0.2 实测宿主包版本盘点（2026-12-12 只读）

- `@deepseek-ai/dsh`、`dsh-agent`、`dsh-llm`、`dsh-session`、`dsh-system-prompt`、`dsh-tools`、`dsh-typert-protocol`、`dsh-util-values`、`dsh-session-format(-catalog/-v0-to-v1…v3-to-v4)`、`dsh-scope`、`dsh-timeout`、`dsh-user-approval`、`dsh-brand` 等 dsh-app-boot 之外全部 `@deepseek-ai/dsh-*`：**0.3.0-alpha.1**
- `@deepseek-ai/cordis`：**4.2.0-alpha.4**（插件 peer 声明 `^4.0.2`）
- `@deepseek-ai/schemastery`：**3.20.0-alpha.4**（插件 peer 声明不含此版本）
- `link-host.sh` 的 LINK_PKGS 清单（22 包）在 0.3.0 宿主树内**全部存在**，链宿主可成功

---

## 1. 关键分支决策（先实测，后定路径）

**闸门 = T1**：对实链 0.3.0-alpha.1 宿主包跑 `tsc --noEmit` + 全量 vitest。

| 判定 | 路径 | 范围 |
|------|------|------|
| **全绿**（build 通过 + `npx tsc --noEmit` 0 错误 + `npx vitest run` 全绿） | **路径 A：纯声明改动** | 只动 `package.json`（version + engines.dsh + 8 peer）、`README.md`、`README.en.md`、`docs/semver-matrix.md`、`DEVLOG.md`。**零 src/ 改动。** 本计划主体（§3–§7）。 |
| **任一失败** | **路径 B：真实 API 适配** | 另行规划（§8 只给入口与止步动作，不在本计划展开）。src/ 改动只允许出现在此路径。 |

**准入下限原则（照 0.5.0 先例，DEVLOG.md:697）**：分支下限 = 实测覆盖的版本。本次 = `0.3.0-alpha.1`（实测宿主）；更早的 `0.3.0-alpha.0` 及未实测预发布不纳入。上界 `<0.4.0-0` 挡未来 0.4.0 线（含其一切预发布）。

**决策点 D1（cordis，存疑处，实测定）**：宿主 cordis 为 4.2.0-alpha.4，对插件声明 `^4.0.2` 在 node-semver 预发布规则下不满足（严格 satisfies=false）。0.5.0 先例明确 cordis 未动（当时宿主 cordis 为 4.0.x stable，满足）。本轮处理：

1. T1 采集事实：`npx semver 4.2.0-alpha.4 -r '^4.0.2'`（预期空）+ T6/T7 安装门实测是否因 cordis peer 告警/拒绝；
2. 若实测证明 cordis peer 参与门控且拒绝安装 → 追加 `|| >=4.2.0-alpha.4 <5.0.0-0`（仍属纯声明改动，计入 T2）；
3. 若证明不参与门控（宿主解析层拦截重定向，`README.md:76-78` 所述机制）→ 维持不动，DEVLOG 如实记录结论。
4. **未实测前不得扩 cordis**。

**关于任务书「追加第五分支」口径**：按 0.5.0 先例口径理解为「为第五条宿主线（0.1.5 → 0.1.6 → 0.1.7 → 0.2.0 → 0.3.0）追加分支」。各字段现有分支数不同（engines.dsh 已是六分支），追加后的实际分支序号以 §2 表为准。

---

## 2. 范围声明建议值（路径 A 的全部"实质"改动，一表收口）

| 字段 | 现值（证据行） | 建议值 | 追加后分支序号 |
|------|--------------|--------|--------------|
| `version` | `0.11.3`（package.json:3） | **`0.12.0`**（理由见 §6） | — |
| `engines.dsh` | 六分支（package.json:50） | 现值末尾追加 **`\|\| >=0.3.0-alpha.1 <0.4.0-0`** | 第七分支 |
| peer `@deepseek-ai/dsh-agent` | 五分支（package.json:77） | 追加 **`\|\| >=0.3.0-alpha.1 <0.4.0-0`** | 第六分支 |
| peer `dsh-llm` / `dsh-session` / `dsh-system-prompt` / `dsh-tools` / `dsh-typert-protocol` / `dsh-util-values` | 各四分支（package.json:78-83） | 各追加 **`\|\| >=0.3.0-alpha.1 <0.4.0-0`** | 各第五分支 |
| peer `@deepseek-ai/schemastery` | `^3.18.0 \|\| >=3.18.6-alpha.1 <3.19.0-0`（package.json:84） | 追加 **`\|\| >=3.20.0-alpha.4 <3.21.0-0`**（下限=宿主实测版本；执行时以 T1 实链版本复核） | 第三分支 |
| peer `@deepseek-ai/cordis` | `^4.0.2`（package.json:76） | **不动**（决策点 D1，实测定） | — |
| 直接依赖/peer `schemastery`（非 @deepseek-ai） | `^3.18.0`（package.json:85、:90） | **不动**（先例同款，无预发布问题） | — |

追加后的 `engines.dsh` 全文（建议值）：

```
>=0.1.5-rc.1 <0.1.6-0 || >=0.1.6-alpha.1 <0.1.7-0 || >=0.1.7-alpha.1 <0.2.0-0 || >=0.2.0-rc.1 <0.3.0-0 || >=0.2.1-0 <0.3.0-0 || >=0.2.2-0 <0.2.3-0 || >=0.3.0-alpha.1 <0.4.0-0
```

---

## 3. 子任务清单（路径 A）

### T1 验证门：0.3.0-alpha.1 实链实测（不改任何仓库文件）

**描述**：以 `DSH_ROOT` 逃生门指向 0.3.0-alpha.1 宿主 node_modules，完成链宿主 + 编译 + 类型检查 + 全量测试 + semver 矩阵实测 + D1 事实采集。执行前 `git status --porcelain` 复核树干净（预期仅 3 个无关未跟踪项）。

**命令骨架（执行时照抄，全部前台命令、不带 `&`、不启动服务器）**：

```sh
git status --porcelain   # 预期仅 3 个无关未跟踪项
DSH_ROOT=/vol2/@appdata/Harness/server/0.3.0-alpha.1/node_modules ./scripts/build.sh
npx tsc --noEmit
npx vitest run
# 失配坐实：现六分支范围对 0.3.0-alpha.1 应为空
npx semver 0.3.0-alpha.1 -r '>=0.1.5-rc.1 <0.1.6-0 || >=0.1.6-alpha.1 <0.1.7-0 || >=0.1.7-alpha.1 <0.2.0-0 || >=0.2.0-rc.1 <0.3.0-0 || >=0.2.1-0 <0.3.0-0 || >=0.2.2-0 <0.2.3-0'
# 覆盖坐实：新分支建议值对 0.3.0-alpha.1 应回显
npx semver 0.3.0-alpha.1 -r '>=0.3.0-alpha.1 <0.4.0-0'
# D1 事实：cordis 4.2.0-alpha.4 对 ^4.0.2 预期空（不满足）
npx semver 4.2.0-alpha.4 -r '^4.0.2'
```

- 说明：`semver` 非本包依赖，走 `npx semver` CLI 即可，**不新增依赖**（先例同款，`docs/semver-matrix.md:99`）。link-host 会重建 `node_modules/@deepseek-ai/*` 符号链接（rm -rf + ln -sfn），属构建机制设计行为，仅涉不入库的 node_modules，不是工作树源码改动。

**验收标准**：
1. `link-host` 成功（22 包全在，见 §0.2）；
2. `npx tsc --noEmit` 退出码 0、零错误；
3. `npx vitest run` 全绿，记录实测文件数/用例数基线（0.9.0 批次为 30+ 文件 532 用例，执行时以实测为准）；
4. semver 矩阵输出与预期一致（失配/覆盖坐实）；
5. 输出摘要（错误数、用例数、矩阵表、D1 结果）留作 T5/T4 素材，落 `docs/release-0120-evidence/`（新增目录，不碰 docs/ 既有验收证据——AGENTS.md 禁区）；
6. **判定输出**：全绿 → 路径 A 继续 T2；任一失败 → 路径 B，止步并汇报编排者，不写任何仓库文件。

**需要创建/修改的文件**：无
**对应规格**：任务书分支决策条款；先例 DEVLOG.md:696-699
**规模**：30–45 分钟　**blocked_by**：无

### T2 package.json 声明扩展

**描述**：按 §2 表改 `package.json`：version 0.11.3 → 0.12.0；engines.dsh 追加第七分支；8 个 peer 各追加分支（7 个 dsh-* 同款 `>=0.3.0-alpha.1 <0.4.0-0`，@deepseek-ai/schemastery 用 `>=3.20.0-alpha.4 <3.21.0-0`）。cordis / 直接依赖 schemastery 不动（除非 D1 判定需要扩 cordis，届时仍属本任务）。若 T1 发现实链 schemastery 版本与 3.20.0-alpha.4 不符，下限以实链为准。

**验收标准**：
1. `node -e "JSON.parse(require('fs').readFileSync('package.json','utf8'))"` 通过；
2. `npm pkg get version engines.dsh peerDependencies` 回读与 §2 表逐项一致；
3. `git diff --stat` 仅 `package.json`；旧六分支原样保留、顺序不变；
4. 新范围 semver 矩阵实测（T4 表全绿值）：0.3.0-alpha.1=true，0.2.x 回归点 true，0.4.0-alpha.1=false。

**需要创建/修改的文件**：`package.json`
**对应规格**：任务书「engines.dsh + 8 peer + 版本号」；先例 DEVLOG.md:697 ①②
**规模**：30 分钟　**blocked_by**：T1（且判定=路径 A）

### T3 README 双语兼容性表同步

**描述**：
- `README.md:45` dsh 行：在「0.2.0 线 ≥0.2.0-rc.1」后增补「**+ 0.3.0 线 ≥0.3.0-alpha.1**」，保持现有行式样（`@deepseek-ai/* peer 依赖同范围` 措辞不动）；
- `README.en.md:46` 对应英文行同步（"full 0.1.5/0.1.6/0.1.7 lines + 0.2.0 line ≥0.2.0-rc.1 + 0.3.0 line ≥0.3.0-alpha.1"）；
- `README.md:51` / `README.en.md:52`「最后验证 / Last verified」行更新为本轮验证日期与实测数据（tsc 0 错误、vitest N 用例全绿、0.3.0-alpha.1 实链）；
- `README.md:85-86` / `README.en.md:90-91` 安装兼容门指引核对——文案与版本无关，预期不改，核对即可（0.3.0 线纳入声明后正常安装无需豁免）。

**验收标准**：
1. 两表 dsh 行均含 0.3.0 线，中英文语义一致；
2. `grep -n '0.3.0-alpha.1' README.md README.en.md` 命中预期行；
3. `git diff --stat` 仅这两个文件。

**需要创建/修改的文件**：`README.md`、`README.en.md`
**对应规格**：先例 DEVLOG.md:697 ③；F7
**规模**：15–30 分钟　**blocked_by**：T2

### T4 docs/semver-matrix.md 追加 0.3.0 矩阵节

**描述**：照 0.5.0 节结构（`docs/semver-matrix.md:81-119`：标题 + 背景 + 验证矩阵命令 + 期望/实测表）在文件末尾追加「**## 0.3.0 线追加分支（0.12.0）**」：

- 背景：宿主 dsh 0.3.0-alpha.1 下现范围不满足（F3/F6 失配机理），目标免豁免；下限=实测覆盖的 0.3.0-alpha.1，排除未实测的 0.3.0-alpha.0；`<0.4.0-0` 挡未来 0.4.0 线；
- 验证矩阵命令（照 `:101-105` 的 `npx semver` CLI 形态）与期望/实测表，建议覆盖行：

| 版本 | 期望 | 说明 |
|------|------|------|
| 0.2.0-rc.1 / 0.2.1 / 0.2.2-0 / 0.1.7-rc.2 | true | 旧分支回归点 |
| 0.3.0-alpha.0 | false | 排除未实测 |
| 0.3.0-alpha.1 | true | 实测宿主，覆盖坐实 |
| 0.3.0-beta.1 / 0.3.0-rc.1 | true | ≥alpha.1 同元组预发布（见 R2 说明） |
| 0.3.0 / 0.3.1 | true | 0.3.0 线 stable/patch |
| 0.4.0-0 / 0.4.0-alpha.1 | false | 上界挡未来线 |

- 另附 @deepseek-ai/schemastery 分支矩阵（3.20.0-alpha.4=true、3.20.0-alpha.3=false、3.19.x=false、3.21.0-0=false）与 D1 cordis 结论。

**验收标准**：
1. 表内实测值与 T1/T2 实际命令输出一致（不允许抄期望值冒充实测）；
2. 0.5.0 及更早矩阵节原样保留、只在文末追加；
3. `git diff --stat` 仅该文件。

**需要创建/修改的文件**：`docs/semver-matrix.md`
**对应规格**：先例 DEVLOG.md:697 ④
**规模**：30 分钟　**blocked_by**：T2

### T5 DEVLOG.md 条目

**描述**：照 0.5.0 条目五段式（`DEVLOG.md:694-700`）追加本轮条目：①动机（0.3.0-alpha.1 宿主失配、dsh-app-boot 失配跳过 bundle 机理与免豁免目标，引 F6）；②变更清单（仅版本声明与文档、零代码改动；engines.dsh 第七分支 + 8 peer + 版本号 + README×2 + semver-matrix 节 + 本条；cordis/schemastery(direct) 处置与 D1 结论；dsh.plugin.json 若 engines 仍为开放下限则不动——执行时先核实该文件现状）；③矩阵结论（新范围 true/false 关键行 + 旧范围失配坐实）；④验证链路（DSH_ROOT=0.3.0-alpha.1 link-host → build → tsc --noEmit 0 错误 → vitest 全绿 N 用例）；⑤发版说明（本条止步声明+文档，commit/publish/live 流程见发版子任务）。

**验收标准**：
1. 五段齐全，含实测数字与 D1 结论；
2. `grep -rn '<0.3.0-0' --exclude-dir=node_modules .`（排除 lib）复核：仅剩历史文档记录（DEVLOG 旧条目、semver-matrix 旧矩阵节），无活代码/活声明硬编码——照先例 DEVLOG.md:697 尾做法。

**需要创建/修改的文件**：`DEVLOG.md`
**对应规格**：先例 DEVLOG.md:697 ⑤
**规模**：15–30 分钟　**blocked_by**：T3、T4

### T6 全量回归与一致性复核

**描述**：声明改动收口后的独立复核轮：重跑 `DSH_ROOT=/vol2/@appdata/Harness/server/0.3.0-alpha.1/node_modules ./scripts/build.sh` + `npx tsc --noEmit` + `npx vitest run`（改动后仍全绿）；`npm pack --dry-run` 复核打包内容（`files` 只含 `lib/`（排除 `*.bak-*`）+ `cordis.patch.yml`）；`git status` 复核改动仅限 T2–T5 五个文件、3 个无关未跟踪项未动；（可选，需宿主可启停配合）用打包件在 0.3.0-alpha.1 宿主做装载冒烟——**不带 allow-version 直接装载成功、bundle 不再被跳过**（F6 语义，即「免豁免」目标的直接验收）；宿主不便启停则标注留待 T7 live 验证（先例 0.5.0 即发版后 live 升级时验证，DEVLOG.md:706-707）。

**验收标准**：
1. build/tsc/vitest 三项全绿且证据落 `docs/release-0120-evidence/`；
2. `npm pack --dry-run` 内容清单正确；
3. `git status --porcelain` 与预期改动清单完全一致（无意外漂移）；
4. 装载冒烟结论（已验或留待 live）明确记录。

**需要创建/修改的文件**：`docs/release-0120-evidence/`（新增证据目录）
**对应规格**：先例 DEVLOG.md:699、:704
**规模**：30–45 分钟　**blocked_by**：T5

### T7 发版（**需用户批准**，单列，步骤展开见 §7）

**描述**：git commit + npm publish + live 升级去豁免。**全部步骤标注需用户批准，未经批准不得执行；git commit 前检查由编排者执行（任务书分工）。**
**规模**：约 1 小时（含核验等待）　**blocked_by**：T6

### T8 路径 B：真实 API 适配（条件触发，另行规划）

**描述**：仅当 T1 判定失败时进入。本计划**不展开**（任务书明确另行规划）。止步动作：不写任何仓库文件，把失败输出（tsc 错误清单 / vitest 失败用例 / 具体失配 API）作为适配范围第一手输入汇报编排者。先例形态参考：0.5.0 = 19 文件适配批 + 版本声明收口同批（DEVLOG.md:696），commit 拆 feat + chore(release) 两笔保回滚粒度（DEVLOG.md:704）；路径 B 下版本号建议仍为 0.12.0（feat 适配与声明同批）。

**规模**：另行规划，不预估　**blocked_by**：T1（判定=路径 B）

---

## 4. 依赖关系（blocked_by 汇总）

| 任务 | blocked_by |
|------|-----------|
| T1 验证门 | 无 |
| T2 package.json | T1（路径 A 判定） |
| T3 README×2 | T2 |
| T4 semver-matrix | T2（可与 T3 并行） |
| T5 DEVLOG | T3、T4 |
| T6 回归复核 | T5 |
| T7 发版（需批准） | T6 |
| T8 路径 B | T1（路径 B 判定；与 T2–T7 互斥） |

```
T1 ──全绿──▶ T2 ──▶ T3 ──┐
  │            └──▶ T4 ──┴──▶ T5 ──▶ T6 ──▶ T7（需用户批准）
  └─失败───▶ T8（另行规划，止步汇报）
```

## 5. 规模与顺序建议

- 路径 A 总规模 ≈ **3.5–4 小时**（T1 45 + T2 30 + T3 20 + T4 30 + T5 20 + T6 45 分钟），T7 发版另计约 1 小时；
- 严格顺序：**T1 是闸门，未过闸不动任何文件（含版本号）**；T3/T4 可并行；T5 收口引用两者；T6 独立复核后 T7；
- 全部任务单会话可完成；建议每完成一个任务即落盘证据（任务书：每完成一阶段落盘一次）。

## 6. 版本号建议

**0.11.3 → 0.12.0（minor）**。理由：
1. 先例同构：0.5.0 = 新增宿主 0.2.0 线支持 → minor（0.4.9→0.5.0，DEVLOG.md:694/697）；
2. 纯声明兼容性扩展、无破坏性变更 → 不应 major；新兼容面属功能级 → 不应 patch（0.11.4 留给缺陷修复，照 0.5.1 先例 DEVLOG.md:718）；
3. 路径 B 下适配批为 feat 变更，版本号仍 0.12.0（先例：适配代码与声明收口同版）。

## 7. 发版步骤（T7 展开——**每步均需用户批准**）

| # | 步骤 | 批准 | 说明与先例 |
|---|------|------|-----------|
| 1 | git commit：路径 A 无代码改动 → **单笔** `chore(release): 0.12.0`（package.json、README.md、README.en.md、docs/semver-matrix.md、DEVLOG.md、docs/release-0120-evidence/） | **需用户批准** | 先例拆两笔是因有代码适配批（DEVLOG.md:704）；本轮无代码改动，单笔即可整体回滚。commit 前检查（复跑 tsc/vitest/build 零漂移 + git diff 终审）**由编排者执行**。Conventional Commits、不带 (T1)/(T2) 标记（AGENTS.md）。 |
| 2 | npm publish | **需用户批准** | token 仅经环境变量（`.secrets/dsh-release-tokens.env` → `$NPM_TOKEN`，临时 .npmrc 引用 `${NPM_TOKEN}`，发布后即删、不落盘不入库），照 DEVLOG.md:705 惯例。 |
| 3 | 发布核验 | 批准后执行 | CDN 复制延迟 ~80s 后 `npm view --prefer-online dsh-onebot-qq` 核验 latest=0.12.0、engines.dsh 与 8 peer 均含新分支（照 DEVLOG.md:705）。 |
| 4 | live 升级 | **需用户批准** | `dsh plugin --profile web add dsh-onebot-qq@0.12.0`（宿主不重启）；安装期 compat 校验零告警（add 输出无 incompatible 提示）即为「免豁免」达成（照 DEVLOG.md:706-707）。若目标 0.3.0 宿主为测试环境，至少完成本步的安装门实测。 |
| 5 | 去豁免清理 | **需用户批准** | 若该宿主此前对 0.11.x 用过豁免：`dsh plugin revoke-version dsh-onebot-qq@0.11.3 --dsh-version 0.3.0-alpha.1` 撤销陈旧条目 + compatibility.json 复核不再含 dsh-onebot-qq（照 DEVLOG.md:707）。 |
| 6 | 证据归档 | 批准后执行 | 完整证据落 `docs/release-0120-evidence/`（照 `docs/release-050-live-evidence/` 先例形态）。 |

## 8. 路径 B 概要（T1 验证失败时才进入，另行规划）

- **触发条件**：T1 任一项失败（link-host 失败 / tsc 报错 / vitest 失败）。
- **止步动作**：不写任何仓库文件；失败输出原样归档为适配范围第一手输入，汇报编排者后等待另行规划。
- **升级要点**（供后续规划参考，非本计划承诺）：先例 0.5.0 的适配形态为 source kind 迁移 + declare module 增广等 19 文件 + 版本声明收口同批（DEVLOG.md:696-697）；路径 B 代价与范围以实测失败清单为准，预估前不承诺。
- **版本号**：仍 0.12.0；commit 拆 feat（适配）+ chore(release)（声明与文档）两笔。

## 9. 红线与风险

**红线（任务书与 AGENTS.md）**：
1. 不动 3 个无关未跟踪项（`.expert-routing/`、`.lib-backup-20261104-100157.tar.gz`、`dsh-onebot-snowluma.lock`）及 scripts/ 内任何未跟踪文件；**禁止 `git checkout --` / `git restore` / `git clean`**，发现他人未提交改动即报告；
2. 路径 A 禁碰 `src/` 与 `lib/`（构建产物不手改）；src/ 改动只出现在路径 B；
3. 不引入新运行时依赖（semver 走 npx CLI；确需新增依赖先停下等 review——AGENTS.md）；
4. 不动 `cordis.patch.yml`（本轮不需要它；机器级配置为禁区）；不动 docs/ 既有验收证据；
5. 所有命令前台执行、不带 `&`、不启动服务器；npm publish 与 git commit 需用户批准；
6. 验证门只做静态链接 + 本地编译/测试，**不启动宿主进程**；未扩声明前不在 0.3.0 宿主做装载类验证（会触发 F6 跳过，除非用户显式豁免）——T1 设计已避开。

**风险**：
- R1（存疑处）：D1 cordis peer 门控行为未知——已列为决策点，实测定，未实测不扩；
- R2：`>=0.3.0-alpha.1` 会覆盖同元组后续未实测预发布（0.3.0-beta/rc/0.3.1 patch）——与先例同一取舍（`>=0.2.0-rc.1` 分支同样覆盖了当时未实测的 0.2.0 stable），DEVLOG 如实记录；
- R3：link-host 会把 node_modules 符号链接重链到 0.3.0 宿主；后续若需切回旧宿主开发，重跑 `./scripts/link-host.sh`（或带对应 DSH_ROOT）即可，机制本身设计；
- R4：@deepseek-ai/schemastery 下限以 T1 实链版本复核（盘点为 3.20.0-alpha.4，若实链不同按实链取下限）。

## 10. 质量要求 checklist（执行者逐项核对）

- [ ] 提交前：DSH_ROOT=0.3.0-alpha.1 下 build + `npx tsc --noEmit` + `npx vitest run` 全绿
- [ ] 本轮无 UI 改动（移动端适配/FluxUI 无涉）；用户可见文案中文、与现有 README/DEVLOG 风格一致
- [ ] 不新增运行时依赖；不写后台进程；不启动服务器
- [ ] Conventional Commits；agent 提交不带 (T1)/(T2) 标记
- [ ] 证据只新增 `docs/release-0120-evidence/`，不改既有验收证据
- [ ] 发版步骤全部经用户批准后才执行；commit 前检查由编排者执行

## 11. 完成定义对照（任务书六要素）

| 要素 | 落点 |
|------|------|
| 子任务清单 | §3（T1–T8） |
| blocked_by 依赖 | §4（表 + 图） |
| 每项验收标准 | §3 各任务「验收标准」 |
| 分支决策（全绿/失败两路径） | §1 + §8（路径 A/路径 B） |
| 版本号建议 | §6（0.12.0） |
| 发版子任务（标注需用户批准） | §3 T7 + §7（六步逐项标注） |

---

*编制：高级项目经理　2026-12-12。本计划基于 2026-12-12 只读核实的事实（§0）；执行前若工作树或宿主环境已变化，先重新核实 §0 各项再动工。*
