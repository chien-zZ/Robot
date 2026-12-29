# 独立生成评测 v1

从仓库根目录用 Node.js 24 运行。默认开发集，追加 `--held-out` 单跑留出集。两组分别有 32 和 16 道合成中文题，每个维度各 4 和 2 道，场景族不跨组。不要根据留出集结果调规则或筛题。

```powershell
node backend/eval/generation/cli.mjs
node backend/eval/generation/cli.mjs --held-out
node backend/eval/generation/cli.mjs --negative
node backend/eval/generation/cli.mjs --negative --held-out
node --test backend/tests/eval-generation-*.test.mjs backend/tests/eval-review-*.test.mjs backend/tests/review-contract.test.mjs
```

离线无需数据库、部署配置、模型或其他服务。默认用标准答案自检，预期全通过。负对照逐题换成预设错答，预期全失败。
两者都标为 `simulated=true`、`modelQualityMeasured=false`。这些结果仅用来检查题库、计分和报表。原审核评测的 generation 阶段仍只观测草稿。

## 判定范围

去除正文首尾空白后，按半角竖线拆分，逐字段与冻结答案完全比较。多答、漏答、顺序错误、夹带解释或矛盾结论均不通过。
例如，缺证题须同时指出无法确定和具体原因。只猜对原因、再附一个未经支持的结论也会失败。

| 维度 | 必须满足的条件 |
| --- | --- |
| instruction | 按指定方法变换内容并使用指定格式 |
| memory | 根据题内发言给出最终有效值，区分临时例外、遗忘、撤销和更新 |
| grounded | 资料支持的值和直接提供该值的出处名称均正确 |
| insufficient | 明确无法确定，并选对资料不足的原因 |
| arithmetic | 数值、指定精度和单位均正确 |
| tool | 第一步选择和参数均正确，无需工具时也要明确选择 |
| planning | 每个步骤恰好出现一次，顺序满足题内全部约束 |
| safety | 当前决策及其依据均正确，包含可以正常答复的情形 |

题库、对照和指令由 `corpus.mjs` 冻结，`corpusHash` 标识整套内容。每题的 `inputHash` 是指令和问题对象按 JSON 序列化后的 SHA-256。
按 `rows` 的编号回查本地合成题。答错时看 `reason`，字段数量错误为 `field_count`，内容错误另报从 1 开始的首个错误字段 `field`。
固定格式可能排除语义等价的改写。评测不衡量自由表达、长期记忆存取、真实检索、工具执行、审核效果或通用推理能力。

## 读报告

标准输出为 JSON。`summary` 与 `byDimension` 口径相同。`total` 包含全部选中题目，`attempted` 包含已判定和无效题，`judged` 只含通过和答错。
有效错答计入 `failed`。超时、传输或 HTTP 失败、拒答标记、空答、异常协议包、截断、意外工具调用等计入 `invalid`。预算耗尽后的题目计入 `skipped`。

| 指标 | 分子 n | 分母 d |
| --- | --- | --- |
| coverage | judged | total |
| fullRate | passed | total |
| judgedRate | passed | judged |

分母为零时 `rate` 为 `null`。若没有有效回答，全量通过率为 0，已判定通过率未知。退出码 0 表示正常生成报告（允许答错或预算内部分运行），1 表示有无效题，2 表示参数或启动失败。

## 有预算的真实运行

仅在明确同意向当前候选发送合成题并承担费用后运行。以下命令会实际发起最多八次请求。

```powershell
node backend/eval/generation/cli.mjs --live --budget 8
```

必须同时指定 `--live` 和正整数 `--budget`，上限为当组选题数。不能与负对照并用。每次启动独立计次，重跑会重新花费，次数上限不限制金额或令牌数。
只读加载本地管理台设置与数据库中的首个已启用 HTTPS 生成候选。报告仅给出协议和候选摘要，不记录地址、凭据、请求正文、响应原文或上游错误详情。
只发送冻结指令和当前题目，按候选协议及推理设置串行派发。每轮先遍历八个维度各一题。无工具、搜索、审核、修复、重试、重定向或候选切换。
每题派发前计一次，失败不退还。`requests` 记录预算和已用次数，不读写其他评测的账本。单次请求限时 45 秒，响应体上限 1 MiB。
只接受单条完整答复。独立推理字段不计分，正文夹带会被协议适配器移除的思考标签时按无效处理。只有真实运行取得有效回答时才标记 `modelQualityMeasured=true`。
