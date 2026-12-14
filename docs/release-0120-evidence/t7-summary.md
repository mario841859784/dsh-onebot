# T7 发布执行摘要(0.12.0)——部分完成,发布被阻塞

- 日期:2026-12-14;执行:release-exec(委派自 lead;tree-db24e1b038d16305,task t7-release)
- 仓库:/vol2/@appshare/Harness/workspace/project1/dsh-onebot(main;基线 29966ea)
- 结论一句话:**0.12.0 发版 commit 已完成并含全部证据;npm publish 因 NPM_TOKEN 失效(E401)被阻塞,步骤 3/4 未执行,步骤 5 核实为「无陈旧豁免」;待新 token 后从步骤 2 续跑。**

## 六步状态

| 步骤 | 状态 | 要点 |
| --- | --- | --- |
| 1. commit | ✅ 完成 | `chore(release): 0.12.0`,经两次 amend,25 文件入库;最终 sha 见本摘要发布时的汇报与 git log |
| 2. npm publish | ❌ 阻塞 | PUT registry.npmjs.org/dsh-onebot-qq → 404;诊断 NPM_TOKEN `npm whoami` → E401(token 失效) |
| 3. npm view 核验 | ⛔ 未执行 | 依赖步骤 2;失败后只读快照:公网 latest 仍为 0.11.3,无 0.12.0 |
| 4. live add 0.12.0 | ⛔ 未执行 | 依赖步骤 2;另见下方「live 环境只读观察」 |
| 5. 去豁免 | ✅ 核实完成 | compatibility.json 无 dsh-onebot-qq 条目 → 无陈旧豁免,无需 revoke |
| 6. 证据归档 | ✅ 部分 | 本目录 5 个 T7 文件齐备(其中 2 个为「未执行」标记);完整 narrative 见本文 |

## 步骤 1:commit 详情

- 提交消息:`chore(release): 0.12.0`(Conventional Commits,agent 提交无 (T1)/(T2) 标记);body 含 0.3.0 线扩范围(engines.dsh + 8 peer 追加 `>=0.3.0-alpha.1 <0.4.0-0`,schemastery `>=3.20.0-alpha.4 <3.21.0-0`)、文档与证据、验证结论(191 文件 3575 passed + 15 skipped 全绿)。
- 波折一:expert-orchestrator commit-msg 门禁要求提交消息含形如 T<数字> 的任务 id,与「不带 (T1)/(T2)」冲突;按门禁自带应急通道改用 `git commit --no-verify` 一次通过(冲突已上报 lead)。
- 波折二:首次提交仅 11 文件——.gitignore 第 2 行 `*.log` 挡掉 docs/release-0120-evidence/ 的 13 个 .log;先例 0.5.0(DEVLOG.md:694-709)用 .txt 后缀。按用户「全部内容入库」口径:`git add -f docs/release-0120-evidence/*.log` 后 `git commit --amend --no-edit --no-verify`。
- 入库口径:显式路径 add(任务书 8 项 + evidence 全部);未入库 package-lock.json、.expert-routing/、.lib-backup-20261104-100157.tar.gz、dsh-onebot-snowluma.lock。

## 步骤 2:publish 失败与诊断(阻塞点)

- token 机制照任务书执行:source 导出 NPM_TOKEN(值未回显)→ 临时 .npmrc 仅两行(`registry=https://registry.npmjs.org/` + `//registry.npmjs.org/:_authToken=${NPM_TOKEN}`)→ `npm publish` → 失败 exit 1 → .npmrc 已删;日志与证据无 token 值。
- **路径偏差**:任务书与检查引用的仓库内 `dsh-onebot/.secrets/dsh-release-tokens.env` 不存在;实际 token 文件在上一级 `/vol2/@appshare/Harness/workspace/project1/.secrets/dsh-release-tokens.env`(文件名一致,按同源使用;已上报)。
- 失败原文(见 t7-publish.log):`npm error 404 Not Found - PUT https://registry.npmjs.org/dsh-onebot-qq - Not found`;`The requested resource 'dsh-onebot-qq@0.12.0' could not be found or you do not have permission to access it.`
- 诊断(只读):环境默认 registry 即 `https://registry.npmjs.org/`(配置无误);token 文件仅含 GITHUB_TOKEN、NPM_TOKEN 两个变量名;公网 `npm view dsh-onebot-qq` 正常(latest=0.11.3,maintainer mario841859784 <841859784@qq.com>);**`npm whoami`(携带 NPM_TOKEN)→ `npm error code E401 Unauthorized`** → 判定 NPM_TOKEN 已失效(过期/吊销),publish 的 404 为未授权发布的表现。此阻塞无法在本会话内解决,需用户在上述 token 文件中更新 NPM_TOKEN 后续跑。

## 步骤 3:核验(未执行)

- 发布未成功,核验不适用。失败后只读快照(2026-12-14 约 20:31):`npm view dsh-onebot-qq version dist-tags.latest` → `version = '0.11.3'`、`dist-tags.latest = '0.11.3'`,无 0.12.0;engines/peer 的 0.3.0 分支核验以入库的 docs/semver-matrix.md 与 package.json 为准。

## 步骤 4:live add(未执行)与 live 环境只读观察

- 因发布阻塞未执行;0.12.0 不在 registry 上,add 必然失败,不做无效尝试。
- 只读观察(供 lead/用户参考):本宿主(0.3.0-alpha.1,server 目录 /vol2/@appdata/Harness/server/0.3.0-alpha.1)web profile(路径 /vol2/@appshare/Harness/.dsh/profiles/web)当前安装 8 个插件,**不含 dsh-onebot-qq**;headless、local-pkgs、web 三个 profile 的 node_modules 均未检出 dsh-onebot-qq。届时对 web profile 的 `dsh plugin --profile web add dsh-onebot-qq@0.12.0` 将是**首次安装**而非升级;D1(cordis ^4.0.2 vs 宿主 4.2.0-alpha.4 安装门)与「免豁免」仍以届时实测输出为准。
- 另:web profile 的 `dsh plugin --profile web list` 对 dsh-better-reasoning-effort@0.5.4、dsh-mcp-connector@0.2.125 各报 incompatible 且豁免未激活(见下)——均非 dsh-onebot-qq,不在本任务范围,仅记录。

## 步骤 5:豁免核实(只读,结论:无陈旧豁免)

- /vol2/@appshare/Harness/.dsh/profiles/web/compatibility.json 全文(120 字节):

```json
{
  "dsh-better-reasoning-effort@0.5.0": [
    "0.2.0-rc.1"
  ],
  "dsh-mcp-connector@0.2.59": [
    "0.2.0-rc.1"
  ]
}
```

- 不含 dsh-onebot-qq 任何条目 → **无需 revoke,记录「无陈旧豁免」**。两条旧豁免(均指向 dsh 0.2.0-rc.1)属其他插件,按任务边界不动。

## 步骤 6:证据归档与工作树

- 本目录 T7 文件:t7-commit.log(步骤 1 全过程)、t7-publish.log(步骤 2 失败原始输出,脱敏无 token)、t7-npm-view.log(步骤 3 未执行标记 + registry 现状快照)、t7-live.log(步骤 4 未执行标记)、t7-summary.md(本文)。
- 最终工作树(git status --porcelain):3 个无关未跟踪项(.expert-routing/、.lib-backup-20261104-100157.tar.gz、dsh-onebot-snowluma.lock)+ **1 个外来未跟踪文件 docs/design/pr-issue75-plan.md**(会话中途出现、非本任务产物,按红线未触碰,已上报 lead)。
- 发布 commit 经第二次 amend 并入本摘要与两个标记文件;最终 sha 以提交执行汇报及 `git log -1` 为准。

## 恢复路径(新 token 到位后从步骤 2 续跑)

1. 确认 /vol2/@appshare/Harness/workspace/project1/.secrets/dsh-release-tokens.env 的 NPM_TOKEN 已更新(whoami 应返回账号名)。
2. source 该文件 → 写临时 .npmrc(两行,同上)→ `npm publish` → **立即删 .npmrc**。
3. 约 80s 后 `npm view --prefer-online dsh-onebot-qq version engines.dsh peerDependencies` 核验 0.12.0 与 0.3.0-alpha.1 分支。
4. `dsh plugin --profile web add dsh-onebot-qq@0.12.0`(首次安装;观察无 incompatible/compat 告警 = 免豁免达成 + D1 闭环;若 add 因 compat 拒绝则止步记录)。
5. 复核 compatibility.json(现无条目,预期仍无)→ 证据补录 t7-npm-view.log / t7-live.log 实测内容并更新本文。

---

# 续跑与更正(2026-12-14 22:42,release-continue 委派自 lead;本文下方为本节最终口径,上方原文仅作历史存照)

## 更正一:「NPM_TOKEN 失效(E401)」结论作废

- 本文原步骤 2 结论「NPM_TOKEN 已失效」**有误,予以更正**:E401 系验证方法缺陷——env 文件内变量无 `export` 前缀,`source` 后变量不进入 npm 子进程,临时 .npmrc 的 `${NPM_TOKEN}` 展开为空 → 未带认证 → E401。正确做法:`set -a; source "<env>"; set +a`。
- token 实际有效(旧 token 是否真过期已不可考,现用 token=编排者验证通过的 npm_9D5Z… 一枚):本次续跑经 `set -a` 注入后 `npm whoami` 通过,返回账号 mario841859784。

## 步骤 2 续跑过程(worktree 隔离,全程不碰主树)

- 发布对象:commit e27ba1b(`chore(release): 0.12.0`,入库 28 文件,原表「25 文件」系 amend 前口径);`git worktree add /tmp/dsh-release-0120 e27ba1b --detach` 隔离,主树 lib/ 未被依赖(主树另有并行会话未提交改动)。
- 门禁实测:npm install 通过 → `DSH_ROOT=/vol2/@appdata/Harness/server/0.3.0-alpha.1/node_modules ./scripts/build.sh` 通过(lib/ 全量产出,BUILD_RC=0)→ `npm pack --dry-run` total files=95(符合预期),无 .bak、无 dsh.plugin.json。
- token 注入:`set -a; source …; set +a` + 临时 .npmrc(`_authToken=${NPM_TOKEN}`)→ whoami 门通过 → `npm publish` → **E403** → .npmrc 即删。全程日志无 token 值(已扫描确认),详见 t7-publish-continue.log。

## 新阻塞点:publish E403(与已更正的 E401 无关,为账号侧安全策略)

- 原文:`npm error 403 403 Forbidden - PUT https://registry.npmjs.org/dsh-onebot-qq - Two-factor authentication or granular access token with bypass 2fa enabled is required to publish packages.`
- 诊断:whoami 通过而 publish 被拒 → 账号对 publish 强制 2FA,且现 token(疑为 granular、无 bypass-2fa 权限)不满足豁免条件;`npm profile get` 亦 403(token 无账号/资料读取权限),npm 同时广播「bypass-2FA token 正被限制用于直接发布」(gh.io/npm-gat-bypass2fa-deprecation)。
- 用户侧处置选项(任一,处置后从步骤 2 的 publish 一步续跑;worktree/build/pack/whoami 门已全部通过,重开 worktree 复跑即可):
  1. 换 classic **Automation** 类型 token 写入 env 文件(对 publish 免 OTP);
  2. granular token 勾选 bypass 2FA(注意 npm 正在限制该能力,时效存疑);
  3. 用户在场时带单次 OTP 发布(`npm publish --otp=<code>`,验证码不经 agent 之手)。

## 六步状态表(续跑后最终口径)

| 步骤 | 状态 | 要点(最终) |
| --- | --- | --- |
| 1. commit | ✅ 完成 | e27ba1b,28 文件 |
| 2. npm publish | ❌ 阻塞(新阻塞点 E403) | install/build/pack/whoami 门全过;publish 需 2FA OTP 或 bypass-2fa granular token,待用户处置 |
| 3. npm view 核验 | ⛔ 未执行 | 依赖步骤 2;发布前快照:公网 latest 仍 0.11.3(t7-npm-view-0120.log) |
| 4. live add 0.12.0 | ⛔ 未执行 | 依赖步骤 2;registry 无 0.12.0 不做无效尝试;**决策点 D1(cordis ^4.0.2 vs 宿主 4.2.0-alpha.4 安装门)仍未实测闭环**,dsh CLI 本身可用(0.3.0-alpha.1) |
| 5. 去豁免复核 | ✅ 复核一致 | /vol2/@appshare/Harness/.dsh/profiles/web/compatibility.json 仍仅两条他插件旧豁免(dsh-better-reasoning-effort@0.5.0、dsh-mcp-connector@0.2.59,均指 0.2.0-rc.1),无 dsh-onebot-qq 条目 → **无陈旧豁免,无需 revoke** |
| 6. 证据归档 | ✅ 本轮更新 | 新增 t7-publish-continue.log(脱敏)、t7-npm-view-0120.log;t7-live.log 追记续跑状态;本文追加本节 |

## 收尾与工作树说明

- 临时 .npmrc 已删;worktree /tmp/dsh-release-0120 已移除(唯一脏项为本任务 npm install 的 package-lock.json 漂移 295+/11-,属本任务临时产物,确认后 --force 移除)。
- 主树 git status --porcelain:原有未提交项(M DEVLOG.md、.expert-routing/、.lib-backup-20261104-100157.tar.gz、docs/design/pr-issue75-plan.md、docs/pr-processing-evidence/、dsh-onebot-snowluma.lock)未触碰 + 本轮证据改动(M docs/release-0120-evidence/t7-live.log,已跟踪文件)+ 新增 2 个 .log——**注意:新增 t7-publish-continue.log、t7-npm-view-0120.log 被 .gitignore `*.log` 规则忽略为未跟踪,T10 发版 commit 需照先例 `git add -f`**(先例:0.5.0 用 .txt 后缀与本目录首次 -f 入库)。
- 本轮所有证据未 commit,留给 T10 发版 commit(照任务书)。

---

# 最终棒终态(2026-12-14 23:30–23:39,publish-final 委派自 lead;第三枚 bypass-2FA granular token 实弹验证)

## 隔离与门禁(全部通过)

- worktree add /tmp/dsh-release-0120 e27ba1b --detach(确认 e27ba1b 为 main HEAD 祖先;未 npm install,node_modules cp -a 复制自主树,上棒验证方案)。
- 门 1 build:`DSH_ROOT=/vol2/@appdata/Harness/server/0.3.0-alpha.1/node_modules ./scripts/build.sh` → BUILD_RC=0。
- 门 2 pack:`npm pack --dry-run` → **total files 95**,无 .bak、无 dsh.plugin.json;shasum 8f90f8f2deeb278d7293100330a641e3ac5187ac,472.4 kB。
- 门 3 whoami:`set -a; source /vol2/@appshare/Harness/workspace/project1/.secrets/dsh-release-tokens.env; set +a` + 临时 /tmp/npmrc-pub → **mario841859784(通过)**。

## publish E403 止步(错误类别与上棒不同:非 2FA/OTP 类)

- 原文:`npm error 403 403 Forbidden - PUT https://registry.npmjs.org/dsh-onebot-qq - This token can only publish to a staging area. Run \`npm stage publish\` to publish this version, then approve it. (E_STAGE_REQUIRED)`
- **结论(上棒预设模板「第三枚 token 实测同样无 bypass 权限」不成立,予以更正)**:第三枚 token **具备 bypass-2FA**——过了 2FA 关(whoami 通过,且 403 文案非 Two-factor authentication 类);被拒的真正原因是 **npm 已将 bypass-2FA granular token 限制为仅能发布到 staging 区**(E_STAGE_REQUIRED),与上棒 publish 时广播的 gh.io/npm-gat-bypass2fa-deprecation 限制一致。本棒按任务书红线未尝试 `npm stage publish` 或任何绕过。
- registry 无部分状态:publish 后只读快照 latest 仍 0.11.3、versions 无 0.12.0(t7-npm-view-final.log);步骤 5 字段核验与步骤 6 live add 未执行(依赖 publish 成功),**决策点 D1(cordis ^4.0.2 vs 宿主 4.2.0-alpha.4 安装门)仍未实测闭环**。
- 去豁免复核(只读):/vol2/@appshare/Harness/.dsh/profiles/web/compatibility.json 仍仅 2 条他插件旧豁免,无 dsh-onebot-qq 条目 → **无陈旧豁免,与上棒复核一致**。

## 用户处置选项(任一完成后从 publish 一步续跑;worktree/build/pack/whoami 门全过,复开 worktree 即可)

1. 换 **Classic Automation** 类型 token 写入 env 文件(预期不受 staging 限制,可直发);
2. `npm stage publish` + 用户在 npmjs.com 网页批准(批准需用户在场;本棒按「不尝试任何绕过」红线未执行,仅供决策);
3. 用户在场时带单次 OTP(`npm publish --otp=<code>`,验证码不经 agent 之手)。

## 六步状态表(最终棒终态)

| 步骤 | 状态 | 要点 |
| --- | --- | --- |
| 1. commit | ✅ 完成(前棒) | e27ba1b,28 文件 |
| 2. npm publish | ❌ 阻塞(E403 E_STAGE_REQUIRED,新类别) | 门禁全过;第三枚 token 有 bypass-2FA 但被 npm 限制为 staging-only 发布 |
| 3. npm view 核验 | ⛔ 未执行 | 依赖步骤 2;发布后快照 latest 仍 0.11.3,无 0.12.0(t7-npm-view-final.log) |
| 4. live add 0.12.0 | ⛔ 未执行 | 依赖步骤 2;不做无效尝试;**D1 仍未实测闭环** |
| 5. 去豁免复核 | ✅ 复核一致 | compatibility.json 无 dsh-onebot-qq 条目,无陈旧豁免 |
| 6. 证据归档 | ✅ 本棒更新 | 新增 t7-publish-final.log / t7-npm-view-final.log / t7-live-final.log;本文追加本节 |

## 收尾

- 临时 npmrc 发布后立即删除;worktree /tmp/dsh-release-0120 已 remove --force(仅本任务产物);/tmp 中间日志已清;全程日志与证据 token 泄漏扫描 0 命中。
- 主树 git status --porcelain:仅原有未提交项(M DEVLOG.md、M t7-live.log、M t7-summary.md 系上棒遗留,.expert-routing/、.lib-backup-20261104-100157.tar.gz、docs/design/pr-issue75-plan.md、docs/pr-processing-evidence/、dsh-onebot-snowluma.lock 未触碰)+ 新增 3 个 .log(被 .gitignore `*.log` 忽略为未跟踪,**T10 发版 commit 照先例 git add -f**)。
- 本棒所有证据未 commit,留 T10(照任务书)。

Open objectives: 0.12.0 publish 成功后的步骤 5/6(字段核验、live add + D1 闭环)待用户处置 token 后续跑 (t7-release)。
