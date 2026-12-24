# semver 矩阵：peer 预发布分支验证（0.4.6）

## 背景

node-semver 只允许预发布版本命中「与该版本 major.minor.patch 元组完全一致且自身带
预发布标签」的比较符。旧 peer 范围 `>=0.1.5-rc.1`（无显式预发布分支）会静默排除
harness 预发布版本——实测 `0.1.7-alpha.2` 对旧范围 `semver.satisfies = false`，
即 dsh-market 兼容门会拒绝在 0.1.7 宿主安装本包。

## 新范围

对所有 `@deepseek-ai/*` 带 `>=0.1.5-rc.1` 形态的 peer
（dsh-agent / dsh-llm / dsh-session / dsh-system-prompt / dsh-tools /
dsh-typert-protocol / dsh-util-values / @deepseek-ai/schemastery）改为：

```
>=0.1.5-rc.1 <0.1.6-0 || >=0.1.6-alpha.1 <0.1.7-0 || >=0.1.7-alpha.1 <0.2.0-0
```

三条 `||` 分支分别覆盖 0.1.5 / 0.1.6 / 0.1.7 线，每条分支在其元组上带显式预发布
标签；`<X.Y.Z-0` 上界把未来大版本（0.2.0 及其一切预发布）挡在门外。

`@deepseek-ai/cordis ^4.0.2` 与 `schemastery ^3.18.0` 无预发布问题，未改动。

## 验证矩阵

工具：`server/node_modules/semver`（semver.satisfies）。命令：

```sh
node -e '
const semver = require("<server>/node_modules/semver");
const range = ">=0.1.5-rc.1 <0.1.6-0 || >=0.1.6-alpha.1 <0.1.7-0 || >=0.1.7-alpha.1 <0.2.0-0";
for (const v of ["0.1.5-rc.1","0.1.5-rc.2","0.1.6-alpha.1","0.1.6-alpha.2",
                 "0.1.7-alpha.1","0.1.7-alpha.2","0.1.7-rc.1","0.1.7-rc.2",
                 "0.2.0-0","0.2.0"])
  console.log(v, "=>", semver.satisfies(v, range));
'
```

输出（2026-09-25 实测）：

| 版本          | 期望  | 实测  |
| ------------- | ----- | ----- |
| 0.1.5-rc.1    | true  | true  |
| 0.1.5-rc.2    | true  | true  |
| 0.1.6-alpha.1 | true  | true  |
| 0.1.6-alpha.2 | true  | true  |
| 0.1.7-alpha.1 | true  | true  |
| 0.1.7-alpha.2 | true  | true  |
| 0.1.7-rc.1    | true  | true  |
| 0.1.7-rc.2    | true  | true  |
| 0.2.0-0       | false | false |
| 0.2.0         | false | false |

对照（旧范围 `>=0.1.5-rc.1`）：`0.1.7-alpha.2 => false`（修复前缺陷坐实）。

## 附注（0.4.7 已补齐）

`engines.dsh: ">=0.1.5-rc.1"` 同为无预发布分支形态；engines 为提示性字段（npm 仅
警告不阻断）。0.4.7 起已对齐 peer 三分支形态。

## engines.dsh 矩阵（0.4.7，同法实测）

范围：`>=0.1.5-rc.1 <0.1.6-0 || >=0.1.6-alpha.1 <0.1.7-0 || >=0.1.7-alpha.1 <0.2.0-0`

| 版本          | 期望  | 实测  |
| ------------- | ----- | ----- |
| 0.1.5-rc.1    | true  | true  |
| 0.1.5-rc.5    | true  | true  |
| 0.1.5         | true  | true  |
| 0.1.6-alpha.1 | true  | true  |
| 0.1.6-alpha.9 | true  | true  |
| 0.1.6         | true  | true  |
| 0.1.7-alpha.3 | true  | true  |
| 0.1.7-rc.2    | true  | true  |
| 0.1.7         | true  | true  |
| 0.2.0-alpha.1 | false | false |

对照（旧范围 `>=0.1.5-rc.1`）：`0.1.6-alpha.x / 0.1.7-alpha.x / 0.1.7-rc.x => false`（补前缺陷坐实）。

## 0.2.0 线追加分支（0.5.0）

## 背景

宿主 dsh 0.2.0-rc.1 下旧范围 `… <0.2.0-0` 不满足（semver 预发布排序中
0.2.0-rc.1 < 0.2.0-0，历史矩阵已实证 0.2.0 系全 false），宿主强豁免运行。
0.5.0 起 engines.dsh 与 8 个 `>=0.1.5-rc.1` 形态 peer 追加第四分支：

```
|| >=0.2.0-rc.1 <0.3.0-0
```

分支下限取 `0.2.0-rc.1`（本轮对实链 @deepseek-ai/* 0.2.0-rc.1 已 `tsc --noEmit`
零错误 + 测试全绿，准入下限 = 实测覆盖），排除未实测的 `0.2.0-alpha.x`；
`<0.3.0-0` 上界挡住未来 0.3.0 线。

## 验证矩阵

工具：`npx semver`（semver CLI satisfies；semver 非本包依赖，未新增）。命令：

```sh
for v in 0.1.7-rc.2 0.2.0-alpha.1 0.2.0-rc.1 0.2.0-beta.1 0.2.0 0.2.1 0.3.0-alpha.1; do
  npx semver "$v" -r '>=0.1.5-rc.1 <0.1.6-0 || >=0.1.6-alpha.1 <0.1.7-0 || >=0.1.7-alpha.1 <0.2.0-0 || >=0.2.0-rc.1 <0.3.0-0'
done
```

输出（2026-09-29 实测，命中回显版本、未命中为空）：

| 版本          | 期望  | 实测        |
| ------------- | ----- | ----------- |
| 0.1.7-rc.2    | true  | true        |
| 0.2.0-alpha.1 | false | false（空） |
| 0.2.0-rc.1    | true  | true        |
| 0.2.0-beta.1  | false | false（空） |
| 0.2.0         | true  | true        |
| 0.2.1         | true  | true        |
| 0.3.0-alpha.1 | false | false（空） |

对照：旧范围（前三分支）下 `0.2.0-rc.1 / 0.2.0 / 0.2.1` 均为 false（0.5.0 前缺陷坐实）。

## 0.3.0 线追加分支（0.12.0）

## 背景

宿主 dsh 0.3.0-alpha.1 下旧六分支范围不满足（预发布排序 0.3.0-alpha.1 < 0.3.0-0，
对照旧范围实测为空），且宿主 dsh-app-boot 对 engines.dsh 失配且未豁免的插件跳过
整个 bundle。0.12.0 起 engines.dsh 追加第七分支、7 个 dsh-* peer 各追加同款分支、
@deepseek-ai/schemastery 追加第三分支，目标 0.3.0 宿主免豁免装载：

```
|| >=0.3.0-alpha.1 <0.4.0-0
```

分支下限取 `0.3.0-alpha.1`（本轮对实链 0.3.0-alpha.1 宿主已 link-host + build +
`tsc --noEmit` 零错误 + vitest 3575 用例全绿，准入下限 = 实测覆盖），排除未实测的
`0.3.0-alpha.0`；`<0.4.0-0` 上界挡住未来 0.4.0 线。`>=0.3.0-alpha.1` 会覆盖同元组
后续预发布（0.3.0-beta/rc 与 0.3.x patch），与 0.5.0 先例同一取舍（`>=0.2.0-rc.1`
分支同样覆盖了当时未实测的 0.2.0 stable）。

@deepseek-ai/schemastery 追加分支（下限 = 宿主实链实测版本 3.20.0-alpha.4）：

```
|| >=3.20.0-alpha.4 <3.21.0-0
```

@deepseek-ai/cordis 未动（`^4.0.2` 保持，见文末 D1 结论）。

## 验证矩阵

工具：`npx semver`（semver CLI satisfies；semver 非本包依赖，未新增）。命令（engines.dsh 七分支全范围）：

```sh
npx semver 0.1.7-rc.2 0.2.0-rc.1 0.2.1 0.2.2-0 0.3.0-alpha.0 0.3.0-alpha.1 \
  0.3.0-beta.1 0.3.0-rc.1 0.3.0 0.3.1 0.4.0-0 0.4.0-alpha.1 \
  -r '>=0.1.5-rc.1 <0.1.6-0 || >=0.1.6-alpha.1 <0.1.7-0 || >=0.1.7-alpha.1 <0.2.0-0 || >=0.2.0-rc.1 <0.3.0-0 || >=0.2.1-0 <0.3.0-0 || >=0.2.2-0 <0.2.3-0 || >=0.3.0-alpha.1 <0.4.0-0'
```

输出（2026-12-14 实测，命中回显版本、未命中为空）：

| 版本           | 期望  | 实测        |
| -------------- | ----- | ----------- |
| 0.1.7-rc.2     | true  | true        |
| 0.2.0-rc.1     | true  | true        |
| 0.2.1          | true  | true        |
| 0.2.2-0        | true  | true        |
| 0.3.0-alpha.0  | false | false（空） |
| 0.3.0-alpha.1  | true  | true        |
| 0.3.0-beta.1   | true  | true        |
| 0.3.0-rc.1     | true  | true        |
| 0.3.0          | true  | true        |
| 0.3.1          | true  | true        |
| 0.4.0-0        | false | false（空） |
| 0.4.0-alpha.1  | false | false（空） |

对照：旧六分支范围（0.11.3）下 `0.3.0-alpha.1` 实测为空（0.12.0 前失配坐实）。

## @deepseek-ai/schemastery 分支矩阵（2026-12-14 实测）

```sh
npx semver 3.20.0-alpha.3 3.20.0-alpha.4 3.19.0 3.21.0-0 \
  -r '^3.18.0 || >=3.18.6-alpha.1 <3.19.0-0 || >=3.20.0-alpha.4 <3.21.0-0'
```

输出：回显 `3.19.0`、`3.20.0-alpha.4`（命中）；`3.20.0-alpha.3`、`3.21.0-0` 为空。

| 版本           | 期望  | 实测        | 说明 |
| -------------- | ----- | ----------- | ---- |
| 3.20.0-alpha.3 | false | false（空） | 新分支下限之下 |
| 3.20.0-alpha.4 | true  | true        | 宿主实链实测版本，新分支覆盖 |
| 3.19.0         | true  | true        | 既有 `^3.18.0` 分支本就覆盖 stable 3.19.x |
| 3.21.0-0       | false | false（空） | 上界挡未来 3.21 线 |

注：规划期望曾写「3.19.x=false」，实测 `3.19.0=true`——`^3.18.0`（>=3.18.0 <4.0.0-0）
本就覆盖 3.19.x stable，以实测为准。

## D1 结论（@deepseek-ai/cordis，2026-12-14）

`npx semver 4.2.0-alpha.4 -r '^4.0.2'` 实测为空：宿主实链 cordis 4.2.0-alpha.4 不满足
插件声明 `^4.0.2`（node-semver 预发布规则，严格 satisfies=false）。本轮 cordis 未扩；
安装门是否因 cordis peer 告警/拒绝，待发版阶段（npm pack / live 安装）实链验证后定。

## 0.4.0 线追加分支（0.14.0，2026-12-24 实测）

### 背景

宿主 dsh 0.4.0-alpha.1 下旧范围（0.3.0 分支上限 `<0.4.0-0`）不满足：semver 预发布
排序中 `0.4.0-alpha.1` 大于 `0.4.0-0`，旧范围实测为空（即上文 0.3.0 矩阵节记录的
`0.4.0-alpha.1=false`）；宿主 `dsh-app-boot` `evaluatePluginCompatibility` 对
`engines.dsh` 失配且未豁免的插件会跳过整个 bundle。2026-12-24 宿主实链盘点
（只读）：全部 `@deepseek-ai/dsh-*` = 0.4.0-alpha.1、`@deepseek-ai/cordis` =
4.2.2-alpha.3、`@deepseek-ai/schemastery` = 3.20.2-alpha.3。

0.14.0 起 `engines.dsh` 与 7 个 dsh-* peer（dsh-agent / dsh-llm / dsh-session /
dsh-system-prompt / dsh-tools / dsh-typert-protocol / dsh-util-values）追加：

```
|| >=0.4.0-alpha.1 <0.5.0-0
```

分支下限 = 实测覆盖的 `0.4.0-alpha.1`（本轮 build/tsc/vitest 全绿），排除未实测的
`0.4.0-alpha.0`；`<0.5.0-0` 上界挡住未来 0.5.0 线（含其一切预发布）。

`@deepseek-ai/schemastery` peer 追加 `|| >=3.20.2-alpha.3 <3.21.0-0`（宿主实链
版本；旧分支 `>=3.20.0-alpha.4 <3.21.0-0` 对 3.20.2-alpha.3 实测为 false——
node-semver 预发布元组必须同 major.minor.patch）。
`@deepseek-ai/cordis ^4.0.2` 未扩（沿用 0.12.0 的 D1 决策：对宿主 4.2.2-alpha.3
严格 satisfies=false，安装门实测待发版阶段实链验证）。

### 验证矩阵

工具：宿主 `<server>/node_modules/semver` 的 `semver.satisfies`（宿主
`evaluatePluginCompatibility` 传 `includePrerelease: true`；下表两种模式结论
一致）。命令：

```sh
node -e '
const semver = require("/vol2/@appdata/Harness/server/0.4.0-alpha.1/node_modules/semver");
const range = ">=0.1.5-rc.1 <0.1.6-0 || >=0.1.6-alpha.1 <0.1.7-0 || >=0.1.7-alpha.1 <0.2.0-0 || >=0.2.0-rc.1 <0.3.0-0 || >=0.2.1-0 <0.3.0-0 || >=0.2.2-0 <0.2.3-0 || >=0.3.0-alpha.1 <0.4.0-0 || >=0.4.0-alpha.1 <0.5.0-0";
for (const v of ["0.3.0-alpha.1","0.3.0-rc.4","0.4.0-alpha.0","0.4.0-alpha.1",
                 "0.4.0-beta.1","0.4.0","0.4.5","0.5.0-alpha.1"])
  console.log(v, "=>", semver.satisfies(v, range, { includePrerelease: true }));
'
```

| 版本 | 期望 | 实测 |
| --- | --- | --- |
| 0.3.0-alpha.1（旧分支回归点） | true | true |
| 0.3.0-rc.4（旧分支回归点） | true | true |
| 0.4.0-alpha.0 | false | false |
| 0.4.0-alpha.1 | true | true |
| 0.4.0-beta.1 | true | true |
| 0.4.0 | true | true |
| 0.4.5 | true | true |
| 0.5.0-alpha.1 | false | false |

schemastery 新范围
`^3.18.0 || >=3.18.6-alpha.1 <3.19.0-0 || >=3.20.0-alpha.4 <3.21.0-0 || >=3.20.2-alpha.3 <3.21.0-0`：

| 版本 | 期望 | 实测 |
| --- | --- | --- |
| 3.20.0-alpha.4 | true | true |
| 3.20.1-alpha.1 | false | false |
| 3.20.2-alpha.3（宿主实链） | true | true |
| 3.20.2 | true | true |
| 3.21.0-alpha.1 | false | false |

对照：旧范围（0.3.0 分支为上限）下 `0.4.0-alpha.1` 实测为空（失配坐实）。
