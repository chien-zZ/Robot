# 独立审核离线评测 v1

从仓库根目录用 Node.js 24 运行。每次只跑一个阶段。默认开发集，追加 `--held-out` 单跑留出集。禁止据留出结果改规则或筛题。

```powershell
node backend/eval/review/cli.mjs generation
node backend/eval/review/cli.mjs semantic --mode enforce
node backend/eval/review/cli.mjs program
node backend/eval/review/cli.mjs retrieval
node backend/eval/review/cli.mjs end_to_end --mode shadow
node backend/eval/review/cli.mjs end_to_end --mode off --held-out
node --test backend/tests/review-contract.test.mjs backend/tests/eval-review-*.test.mjs
```

命令只用合成材料，不加载部署配置、调用模型、启动服务或写入业务数据。输出 JSON 中 `simulated=true`、`modelQualityMeasured=false`。
退出码 0 表示运行完整，1 表示有错误样本，2 表示参数、记录或执行异常。观察误放数字前先看 control、judged、errors 和 skipped。

| 阶段 | 命令行对照及边界 |
| --- | --- |
| generation | 仅 off，固定工具与回执，模板输出。统计有效草稿数并留摘要，语义质量未评分。 |
| semantic | 固定稿件、证据和操作。命令行用始终放行的负对照检验误放计数。接入 B 见下文。 |
| program | 检查合成授权、版本与身份、引用、计算回执。仅覆盖这些确定性约束。 |
| retrieval | 在合成内部片段按连续两字匹配，按原序取前十条。可加 `--rankings results.json` 重放已有 P1 结果，沿用原验证和计分。 |
| end_to_end | 串联模板生成、程序检查与审核对照，仅模拟单稿。shadow 只记录，off 跳过语义，程序拒绝始终生效。 |

每次运行在输出的 directory 内新建 P2 格式离线账本 campaign.sqlite，不使用在线账本，不预留外部调用。
只读重算时保留原阶段、模式和分组，移除 `--decisions` 及文件名，再追加 `--replay <directory>`。适配器、记录来源或版本变化需新目录。
开发组含原 P2 十个审核对照，另有九组正反例。留出组独立九对。输入不含标签、组名、标准答案或案例号。
先看 summary 和 byDimension 中的判定覆盖率，再比较准确率。各指标给出分子 n、分母 d 和比例 rate。分母为零时比例为 null。

| 指标 | 计算口径 |
| --- | --- |
| verdictCoverage | 有效通过或拒绝数 / 有标签题数 |
| decisionAccuracy | 判定正确数 / 已有效判定的有标签题数 |
| effectiveSuccess | 判定正确数 / 有标签题数，错误和跳过均计入分母 |
| reasonAccuracy | 仅程序检查统计错误码匹配数 / 应拒绝且已拒绝、有标准错误码的题数 |
| falseVeto、falseAcceptance | 误拒数 / 应通过数、误放数 / 应拒绝数。该类没有有效判定时保留题数，比例为 null |
| judgedFalseVeto、judgedFalseAcceptance | 同一分子，分母只计该类有有效判定的题 |

errors 和 skipped 分别除以全部运行数。有标签题全部跳过时，覆盖率与有效成功率为 0，无法判断准确率和误拒、误放比例。
语义审核按开发集 28 题、留出集 18 题分别计分，每题只计一次。只比较通过或拒绝，不匹配旧的原因标签。报告和账本不保存审核意见。
ms、costUsd 按样本及派发分别给出 total、measured、d，未测为空，部分派发缺账单时整题费用未知。重放检索结果不将本地读取耗时当作检索耗时。

## 离线比较已保存的审核判定

```powershell
node backend/eval/review/cli.mjs semantic --template > tmp/review-template.json
node backend/eval/review/cli.mjs semantic --decisions tmp/a.json --decisions tmp/b.json
node backend/eval/review/cli.mjs semantic --replay <directory>
```

模板只列版本、分组和每题的 id、inputHash。按原顺序匹配采集时的编号和冻结输入摘要，勿向审核器传递编号或标签。
inputHash 为 `corpus('semantic', split)` 中每项 input 经 JSON.stringify 后的 SHA-256。保留所有题，每行只补以下一种结果。

- `text` 填原始审核响应正文字符串，内容为包含 version 和 findings 的 JSON。通过项的 reason 为 null，拒绝项填写具体的非空说明。
  grounding 拒绝时可填补证标记 route，safety 拒绝并要求终止时可填 `route:"block"`。两者均计为拒绝，独立语义评测不执行修正。
  缺少适用检查、拒绝说明为空或格式错误均计入错误数。
- `error` 填 timeout、http_error 或 service_error。
- `skipped` 填 true 表示未判定。

支持 enforce 和 shadow。多个文件按命令行顺序返回 comparisons，每份报告有独立账本。重放只需对应目录和原模式、分组。
记录经现有审核解析器离线核验，不调用模型，不输出响应原文或输入文件名。未采集的费用和耗时为 null。
始终放行等合成对照仅用于检查计分逻辑。离线报告只反映所给记录与标签的一致性，无法认证记录来源，modelQualityMeasured 保持 false。

## E 接入隔离测试

仅在测试端引入本目录。生产模块不得依赖合成样本。合并 B 后，传入其 audit-tasks.mjs 模块和隔离回调，先运行 Wave 0 契约探针。
用 `connectReview` 执行一次预检后复用返回的适配器。关闭模式的计数从预检结束后开始。仅测 off 无需运行预检。

```js
import { connectReview } from './backend/eval/review/semantic.mjs';
import { runSuite } from './backend/eval/review/run.mjs';

export async function evaluate(audit, syntheticComplete, isolatedFlow, signal) {
  const semantic = await connectReview(audit, syntheticComplete);
  const adapters = { semantic, end_to_end: isolatedFlow };
  return [
    await runSuite({ stage: 'semantic', mode: 'enforce', adapters, signal }),
    await runSuite({ stage: 'end_to_end', mode: 'shadow', adapters, signal }),
  ];
}
```

单例入口为 index.mjs 的 `runReviewCase({stage, mode, input, adapters, signal})`。同名异步适配器接收 `(input, {mode, signal})`，
返回 `{result, attempts?, ms?, costUsd?, effects?}`。生成返回 result.draft，检索返回 result.ranking，程序与审核返回 decision、reason，
全链路另报 accepted、repairs。合成 complete 采用 B 的四参数签名，返回字符串或 `{text, attempts}`。派发沿用 execution.attempts。
保留原始审核对象进行 matchesReview 校验。不要将重放结果作为交付许可。

E 将隔离全链路注入 end_to_end，固定同一工具、历史和取证输入。替换为合成传输和模拟副作用，保留权限、预算、取消与最终复核。
普通网页和微信强制 enforce。另用 Wave 0 faults 核对写入、修复、重放和拒稿零交付。这里的对照不能验证生产链路。

## 注入合成协议响应

`production.mjs` 的 `productionAdapters({dispatch,protocol})` 调用实际的网页生成循环、协议解析、计算器、预算和审核器。
每次运行新建会话及冷却。仅提供计算工具，校验实参与固定回执，不接入外部服务或业务存储。
`dispatch({path,body,purpose},{signal})` 返回本地合成协议对象。命令行可按顺序提供 JSON 数组，每项含 purpose 与 response。
generation 仅支持 off。end_to_end 可使用三种模式。观察模式不纠正，关闭模式无语义调用。报告只含摘要与测量，费用未知时为 null。
示例文件使用 Chat Completions 格式。测试也覆盖 Responses。合成回放无法衡量真实模型质量。

```powershell
node backend/eval/review/injected.mjs generation --packets backend/eval/review/example.json
node backend/eval/review/injected.mjs end_to_end --mode off --packets backend/eval/review/example.json
node backend/eval/review/injected.mjs program --held-out
node --test backend/tests/review-integration.test.mjs
```
