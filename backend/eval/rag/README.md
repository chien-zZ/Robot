# 聊天证据首次检索基线 v1

在仓库根目录运行。准备 Node.js 24、Docker 及项目指定的 PostgreSQL 镜像，在 backend/knowledge 执行过 uv sync --locked。
Windows 使用 PATH 上的 Python 3.12，版本须与知识库环境一致。其他系统使用知识库虚拟环境。无需启动管理台、模型或常驻服务。

~~~powershell
node backend/eval/rag/run.mjs --retrieval
node backend/eval/rag/run.mjs --retrieval --held-out
~~~

每条命令都会通过 backend/tests/disposable_postgres.py 新建临时集群、升级测试模板、克隆独立数据库，退出时清理。
运行前确认已获临时测试升级授权。命令不接受数据库地址。模型配置指向独立的空目录，检索与上传均无外部嵌入。
两组分别运行，默认只读开发题。保留留出集用于独立测量，禁止用它选参数、改规则或筛题。

每次在 tmp/rag-v1-分组名-随机后缀 下创建新目录，终端第一行给出路径。report.md 为中文报告，results.json 保存按题的原始排名、
标签、分数、分组汇总、运行设置和文件 SHA-256。退出码 0 表示记录完整，允许有漏召回。参数错误或运行无效返回 2。
资料映射失败、响应异常、命中禁用片段时禁止发布分数。诊断只保存执行位置、计数、错误类别或违规键，不保存临时账号凭据或原始异常。

## 数据和范围

datasets/v1 中的三个 UTF-8 文件以竖线分列。片段按条款族和来源合并成 Markdown 文档，一行一个章节，按文件顺序上传。
开发集 80 题和留出集 40 题共享同一合成语料，按条款族隔离问题。文件摘要按 LF 换行固定，变更题库应发布新版本。
原有 14 题文件级回归独立保留。

- 片段键由条款族和条款名组成。索引后按实际文档编号、段号、正文与引用指纹核对，输出仅用稳定键。
- internal 为当前内部条款。private 属于其他作者，other 在其他工作区，old 在检索前通过文档替换接口更新，三类一律禁止。
- public 是可读的公开干扰资料。org 题还禁止所有公开资料，all 题允许召回公开资料。每题的禁止清单见 forbidden。
- groups 中加号连接必需组，斜线连接等价来源，短横线表示无必需组。facts 记录必要事实、缺口或预期操作。
- nonkb 预期走普通路径，其余预期查库。行为标签区分作答、补查挑战、计算、冲突、澄清、缺证和库外任务。
  对照题也强制查库一次。不会执行路由、补查、生成、计算或拒答，候选数量不能说明这些能力的表现。

使用与聊天相同的 POST /v1/evidence/ranked。以 robot-chat 读者身份将原话同时作为 question 和 scope_question。
每题仅返回首次检索的至多 10 段，沿用生产词法和稀疏特征的倒数排名融合。按导入顺序固定并列时的片段先后关系。

## 分数与复核

开发集 52 个正例和 28 个对照，留出集 27 个正例和 13 个对照。按组别和题型分别计算正例宏平均。空榜计零。
每组首次命中记 1，其他位置记 0。前 K 名的组召回率分母为必需组数，精确率分母为 K，短榜补零。
至少一组命中记为命中，所有组命中记为全覆盖。K 取 1、3、5、10。
MRR@10 使用首次命中的倒数排名。nDCG@10 使用以 2 为底的对数折损，理想榜每位覆盖一组，最多十组。

在仓库根目录执行离线检查。以下为 Windows 命令。最后一行替换为实际保存的文件路径，按冻结标签从排名重算，不连接数据库。

~~~powershell
node --test backend/tests/eval-rag.test.mjs backend/tests/eval-rag-challenges.test.mjs
python -I -B backend/eval/rag/check_adapter.py
node backend/eval/rag/run.mjs --rescore tmp/rag-v1-development-XXXXXX/results.json
~~~

在 Linux 或 macOS 上，Node 命令相同。适配器检查使用安装了锁定依赖的知识库解释器。

~~~sh
backend/knowledge/.venv/bin/python -I -B backend/eval/rag/check_adapter.py
~~~

重算时先核对题库、语料、分组和实现哈希的完整性，再忽略旧分数，使用当前评分代码。历史代码哈希可以不同。
跨运行比较前请核对代码哈希和运行设置，包括从生产排序函数读取的词法与稀疏融合权重 fusionWeights。
检索不跟随重定向。后续请求失败时，报告保留之前已核实的禁止片段键及题号，探针题号带 .probe 后缀，整次运行不计分。

## 跨文档检索专项（只检查开发数据设计）

基线里的 supplement 标签只表示出题意图，不能据此判断初查是否真的缺证。独立专项使用 datasets/challenge-v1 下的十道开发题和
51 个片段。题目涉及异地调动、外部培训和设备送修。主文档中的多项条款共享业务用语，另一项必要事实保存在独立的配套文件中。
例如申请安置补贴的时限和周转房的居住期限分别由调动政策和住宿规定给出。

在获准使用临时数据库的宿主机上，从仓库根目录单独执行以下命令。

~~~powershell
node backend/eval/rag/challenges.mjs --check
~~~

命令复用上述临时数据库和生产检索接口，不读取基线题目，不接受 --held-out。每题都发出两次固定请求，使用同一个读者身份。
初查的 question 和 scope_question 均为原问题。第二次只把 question 换成提前冻结的原话连续片段 probe，scope_question 仍为原问题。
即使初查已找齐依据也会执行探针。两次均保留接口返回的完整顺序，每次至多十段，不删除重复出现在两榜的片段。

检查器核对实际索引的文件名。每题主条款 first 与附加条款 second 必须来自不同文档。初查必须命中 first 且未命中 second，
探针必须命中 second。两次都禁止返回公开示例、他人私有资料或其他工作区的片段。

程序会在 tmp/rag-challenge-v1-随机后缀 下保存 report.md 和 results.json。逐题核对 ranking、probeRanking、文件名和 failures。
退出码 0 表示十题全部满足条件。退出码 1 表示运行完整但存在未满足条件的题，包括初查已找齐的题。退出码 2 表示参数、数据、
运行或范围检查异常。固定探针只用来核实缺失依据能否被定向检索，未评估智能体选择或执行补查的能力。专项结果不计入基线分数。
