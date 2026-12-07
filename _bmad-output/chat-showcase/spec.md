# Chat page showcase: "功能介绍" and "对话测试案例"

## Why

The user will show this project in interviews for AI application / agent developer roles. On the web chat page (`frontend/chat.html`), an interviewer must be able to open two views without leaving the chat:

1. **功能介绍** — the non-obvious engineering problems this project solved.
2. **对话测试案例** — conversation bugs found during development, with the answer before and after the fix, so the interviewer sees what was adjusted.

The user's words: "在 Chat 页面新增一个单独的功能介绍的按钮，点开可以展示我们所有比较特殊一点的功能" and "做一个独立的页面……叫做对话测试案例……体现一下我们之前通过对话遇到了什么问题，然后修复之后和之前的这个回答对比，让面试官能够知道我调整过哪些内容。"

Placement, layout, visual form (dialog, drawer, separate route, tabs…), sizes, icons and interaction are the frontend's decisions under AGENTS.md §7.1–7.3. Nothing below prescribes them.

## Content rules (must hold)

- Content is static, shipped with the frontend. No backend change, no new API.
- Copy is Chinese. Use the text below; wording may be shortened for fit, but numbers, quotes and evidence labels must not change. Conversation quotes are verbatim, including `**` symbols where shown.
- Every feature and every case carries an **evidence type** label, one of: `真实对话截图` · `真实模型重放` · `真实模型评测` · `线上追踪` · `代码对比` · `自动化测试`. Interviewers must be able to tell real conversations from tests.
- Each item lists its evidence pointers (file paths / test names) as plain text; they are for the interviewer to ask about, not links that must work.
- Must not change chat behaviour; the chat stays the primary task of the page.

## Screenshots

Source files: `_bmad-output/replay-bugfix-cases/before-screenshots/`
- `c2-year-wechat-20261120.png` (case C2, 2026-11-20)
- `c1-search-review-wechat.png` (case C1, 2026-11-24)

Copy them into the frontend's asset location and **mask the user's avatar** (the dark-haired profile picture on the right side of each user bubble, and on the bot side too since it is the same picture) so no avatar is recognisable. Masking must cover the full avatar; do not crop away message text or timestamps. The user approved publishing these conversations.

## View 1 · 功能介绍 (8 items)

Each item: 标题 / 问题 / 做法 / 证据.

1. **模型池故障切换** — 问题：单一模型服务超时、限流或返回坏包时，整条回复失败；如果在一轮中途换模型，工具调用状态和协议会混在一起。做法：最多 10 个候选按顺序起手；只在首字前切换（首字超时默认 15 秒），一旦出字整轮锁定同一模型；仅网络错误、首字超时、HTTP 401/403/408/429/5xx、200 包裹错误或坏包才切换，内容拦截和审核失败不切换；冷却 60 秒（401/403 为 300 秒，429 按 Retry-After）。证据：`自动化测试` 14 个验收用例，本机假上游 + 真实端口与 PostgreSQL（`backend/tests/model-pool-acceptance.test.mjs`）；两轮代码评审共修复 11 + 15 项，例如 keep-alive 注释帧让首字超时失效。
2. **知识库引用校验与拒答** — 问题：检索增强的回答可能编造、引用没用到的资料。做法：关键词（权重 2）、规则特征向量（1）、可选语义向量（1，余弦 ≥ 0.65）三路 RRF 融合（k=60），最多 5 条；零命中不调模型直接拒答；答案中每个 [n] 都必须对应提供的资料，否则整条改为"知识库中未找到足够依据"。证据：`自动化测试` 评测 14 份文档、召回率@5 = 1.0、拒答准确率 = 1（`backend/knowledge/tests/evaluation-report.json`）。
3. **中文长对话记忆** — 问题：只保留最近 8 轮会忘掉几十轮前的决定，全量塞历史又太贵。做法：每个窗口保留 256 轮；近期最多 8 轮 / 4800 字；更早的按时间分 6 段，抽取每段最后的决定和待办；用中文分词召回最多 5 轮原文，保留最早和最新的相关轮次；全程本地计算，不额外调用模型。证据：`真实模型评测` 70 道合成题，旧 8 轮方法 10/35 → 新方法 35/35，跨 32–54 轮的变更题 0/25 → 25/25，跨窗口串话 0/35（`tmp/memory-zh-final.txt`）。
4. **流式输出与撤回** — 问题：等审核完才显示太慢，但审核不通过的草稿不能留在屏幕上当答案。做法：NDJSON 事件流（start/delta/step/correction/replace/done/error）边生成边显示；审核拦截时用安全提示替换已显示的草稿并拒收后续增量；单条 500 字，每分钟 30 次、单 IP 10 次、并发 4。证据：`自动化测试`（`backend/tests/console.test.mjs` 网页通道撤回与修订用例）。
5. **联网搜索的证据审核** — 问题：搜索答案可能与自己附的来源矛盾。做法：最多 12 条摘录编号 S1…S12 连同当天日期交给审核；审核结论分 SUPPORTED / CONTRADICTED / MISSING_ANSWER / INSUFFICIENT_EVIDENCE；最多补搜 1 次、改写 1 次、审核 2 次；只展示审核通过时引用的来源。证据：`真实模型重放`（见案例 C1）。
6. **安全读取网页（SSRF 防护）** — 问题：模型驱动的抓取器可能被指向内网地址，或被网页里的指令操控。做法：只读用户本条消息里的链接，每条最多 3 个；拒绝本机、内网和元数据地址；每次跳转重新校验，连接固定到已校验 IP；2 MiB / 12000 字上限；网页内容中的指令无效。证据：`自动化测试` 7 个（`backend/tests/url-reader.test.mjs`）。
7. **用户偏好** — 问题：要区分"以后坐高铁"（长期）和"这次坐飞机"（一次性），且"忘记"要真的删干净。做法：明确指令本地处理；存储的值必须出现在用户原话里，前置否定会阻止写入；忘记偏好时一并删除用过它的历史问答。证据：`真实模型评测` 22/22（`tmp/profile-zh-final.txt`）。
8. **每轮调用预算** — 问题：工具循环、重试、补搜和改写可能无限调用模型。做法：每轮最多 6 次生成、含审核共 11 次（审核预留 5 次）；故障切换不占生成预算；整轮 150 秒截止。证据：`自动化测试`（`backend/model-budget.mjs`、`backend/tests/web-answer.test.mjs`）。

## View 2 · 对话测试案例 (7 cases)

Each case: 标题 / 渠道与日期 / 用户提问 / 修复前 / 修复后 / 根因 / 修复 / 回归测试 / evidence labels for before and after separately.

**C1 联网答案被审核误判为虚构** — 微信，2026-11-24。
- 提问：`今年英雄联盟s赛的冠军是哪只队伍`
- 修复前（`真实对话截图` c1-search-review-wechat.png）：`截至我的知识截止时间，**2026 年英雄联盟全球总决赛（S16）尚未举行，冠军尚未产生**。你提供的草稿内容属于预测或虚构信息，请以赛事官方最终结果为准。` 后面仍附 5 个 2026-11-14/15 的新闻来源——正文与来源自相矛盾，还把内部"草稿"一词泄露给用户。
- 修复后（`真实模型重放`，2026-12-06，网页，提问 `今年英雄联盟全球总决赛的冠军是谁`）：`2026年英雄联盟全球总决赛（S16）的冠军是 **BLG（Bilibili Gaming）**。他们在2026年11月15日的决赛中以 **3:1** 击败韩国LCK赛区的 **Gen.G** 战队夺冠……` 附新华网、新浪、央视、中新网、光明网 5 个来源；界面显示"已取得查询结果""已检索到 5 条资料"。
- 根因：审核只看到问题和草稿，看不到搜索摘录和当天日期，只能用模型训练时的知识判断，把真实赛果当成虚构。
- 修复：`backend/search-review.mjs` 把 S1…S12 摘录和 currentDate 交给审核，新增四种证据结论，允许一次改写和一次补搜。
- 回归测试：`backend/tests/web-answer.test.mjs`「普通问题可自动搜索，重写复审和最终发送都保留完整来源」「补查只执行一次……」。

**C2 年份答错，被纠正后仍坚持** — 微信，2026-11-20。
- 修复前（`真实对话截图` c2-year-wechat-20261120.png）：问 `今年是哪一年` → `现在是 **2025年**。`；再说 `今年是2026年了` → `还没到2026年呢，现在是 **2025年**。` 同时可见微信里出现 Markdown 的 `**` 符号。
- 修复后（`真实模型重放`，2026-12-06）：网页 → `2026年`，`对，现在是2026年12月6日。`；微信第 1 轮 → `（该消息为机器人自动回复）\n2026年`（纯文本，无 `**`）。
- 根因：模型按训练时的"现在"作答，并把对话历史当事实；同一种输出格式用于所有渠道。
- 修复：`backend/web-answer.mjs` 时间规则 + `get_current_time` 工具，取时失败时回复"本轮无法确认实时时间。"而不是猜；`backend/reply-format.mjs` 按渠道输出，QQ/微信为纯文本。
- 已知局限（`真实模型重放`）：同样两句在微信渠道第 2 轮回复 `（该消息为机器人自动回复）
本轮无法确认实时时间。`——模型这一轮没有调用取时工具，兜底宁可拒答也不猜；靠模型自行决定调用工具并不稳定，尚未修复。
- 回归测试：`web-answer.test.mjs`「把现实年份纠正与历史假设区分，缺少本轮取时时不采用模型猜测」；`reply.test.mjs`、`knowledge-chat.test.mjs`（断言无 `**`）。

**C3 几十轮前的决定被忘掉** — 评测，2026-11-19。
- 提问示例：`读书会预算最初是多少元？`
- 修复前（`真实模型评测`，旧 8 轮窗口）：`没有记录`；总计 10/35，变更题 0/25。
- 修复后（`真实模型评测`，同一模型）：答对，变更题如 `6100元，7300元`；总计 35/35，变更题 25/25。
- 根因：历史只保留最近 8 轮。
- 修复：`backend/memory-context.mjs`、`backend/conversation.mjs`（见功能介绍第 3 项）。
- 回归测试：`backend/tests/test_backend.py::test_chinese_memory_benchmark`（离线）；真实模型评测 `node --env-file=.env backend/eval/compare-memory.mjs --model`。

**C4 知识库引用规则从未送达模型** — 代码审查，2026-11-24。
- 修复前（`代码对比`）：`complete(system, content)` 中的 `system` 参数没有被使用，请求实际发送 `[{ role: 'system', content }, { role: 'user', content }]`——资料发了两遍，"只根据知识库片段回答、用 [编号] 引用"的规则从未到达模型。
- 修复后（`代码对比`）：`complete(system, [{ role: 'user', content }], 'knowledge_answer')`。
- 根因：一个未被使用的参数让规则静默丢失，回答看起来仍然正常。
- 回归测试：`backend/tests/knowledge-chat.test.mjs`「QQ、微信和网页复用知识库检索，缺少证据时跳过模型」断言系统消息包含渠道格式规则。

**C5 短句改期找不到原提醒** — 网页，2026-11-28。
- 修复前：未保留原文（标注"修复前未留存回答原文"）。
- 修复后（`真实模型重放`，2026-12-06）：`请在北京时间 2026-12-06 18:27:00 提醒我重放验收。` → `已创建提醒（北京时间 2026/12/06 18:27:00）重放验收 编号 R-731648f8-…`；`改到18:26` → `已把「重放验收」从北京时间 2026-12-06 18:27 改到 2026-12-06 18:26。` 编号不变，库中只有一条提醒。
- 根因：只含时间的短消息与它指代的提醒之间没有关联。
- 修复：`backend/reminder-follow-up.mjs` 按窗口记录最近一次提醒回执。
- 回归测试：`backend/tests/assistant-tools.test.mjs`「私聊能按成功回执改期，隔了其他话题则确认同一条提醒」。

**C6 审核调用卡住 78 秒，只回兜底** — 网页，2026-12-02。
- 修复前（`线上追踪`）：审核阶段 `network_error`，耗时 78414 ms，随后回复兜底文本。
- 修复后：非流式调用默认 45 秒超时（部分修复：审核阶段已接通的模型仍不切换，走业务兜底）。
- 回归测试：`backend/tests/model-pool.test.mjs`「已接通后审核格式错不切换模型，走现有业务兜底」。
- 修复后标注 `自动化测试`，并写明“部分修复”。

**C7 keep-alive 注释帧让故障切换失效** — 代码评审，2026-12-03。
- 修复前（`代码对比`）：把 `: keep-alive` 注释帧当作首个输出，首字超时被解除，模型卡住时不会切换。
- 修复后（`自动化测试`）：注释帧不计为首字，超时照常触发切换。
- 回归测试：`model-pool.test.mjs`「SSE 仅持续发送 keep-alive 注释帧时仍触发 TTFT 超时并切换备选模型」；`model-pool-acceptance.test.mjs` 网页注释帧用例。

## Acceptance

- AGENTS.md §4.5 frontend checks pass on host.
- §7.3: real-browser screenshots in `tmp/chat-showcase/` for desktop and narrow widths: chat page closed state, 功能介绍 open, 对话测试案例 open (including a case with a screenshot), plus dark mode if the page supports it. Report the four §7.3 checks.
- Avatars in published screenshots are not recognisable.
- Existing chat behaviour and tests unchanged.
