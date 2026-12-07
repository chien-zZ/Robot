export const EVIDENCE_TONES = {
  真实对话截图: 'live',
  真实模型重放: 'live',
  真实模型评测: 'live',
  线上追踪: 'trace',
  代码对比: 'code',
  自动化测试: 'code',
};

export const MEDIA_KIND_TONES = {
  原始对话截图: 'live',
  历史网页截图: 'live',
  新录网页截图: 'live',
  原文排版摘录: 'live',
  评测原文排版摘录: 'live',
  线上追踪摘录: 'trace',
  代码差异摘录: 'code',
  测试日志摘录: 'code',
};

export const FEATURES = [
  {
    id: 'model-pool',
    num: '01',
    title: '模型池故障切换',
    problem: '单一模型服务超时、限流或返回坏包时，整条回复失败；如果在一轮中途换模型，工具调用状态和协议会混在一起。',
    approach:
      '最多 10 个候选按顺序起手；只在首字前切换（首字超时默认 15 秒），一旦出字整轮锁定同一模型；' +
      '仅网络错误、首字超时、HTTP 401/403/408/429/5xx、200 包裹错误或坏包才切换，内容拦截和审核失败不切换；' +
      '冷却 60 秒（401/403 为 300 秒，429 按 Retry-After）。',
    evidenceType: '自动化测试',
    evidenceText: '14 个验收用例，本机假上游 + 真实端口与 PostgreSQL；两轮代码评审共修复 11 + 15 项，例如 keep-alive 注释帧让首字超时失效。',
    pointers: ['backend/tests/model-pool-acceptance.test.mjs'],
  },
  {
    id: 'kb-citation',
    num: '02',
    title: '知识库引用校验与拒答',
    problem: '检索增强的回答可能编造、引用没用到的资料。',
    approach:
      '关键词（权重 2）、规则特征向量（1）、可选语义向量（1，余弦 ≥ 0.65）三路 RRF 融合（k=60），最多 5 条；' +
      '零命中不调模型直接拒答；答案中每个 [n] 都必须对应提供的资料，否则整条改为"知识库中未找到足够依据"。',
    evidenceType: '自动化测试',
    evidenceText: '评测 14 份文档、召回率@5 = 1.0、拒答准确率 = 1。',
    pointers: ['backend/knowledge/tests/evaluation-report.json'],
  },
  {
    id: 'long-memory',
    num: '03',
    title: '中文长对话记忆',
    problem: '只保留最近 8 轮会忘掉几十轮前的决定，全量塞历史又太贵。',
    approach:
      '每个窗口保留 256 轮；近期最多 8 轮 / 4800 字；更早的按时间分 6 段，抽取每段最后的决定和待办；' +
      '用中文分词召回最多 5 轮原文，保留最早和最新的相关轮次；全程本地计算，不额外调用模型。',
    evidenceType: '真实模型评测',
    evidenceText: '70 道合成题，旧 8 轮方法 10/35 → 新方法 35/35，跨 32–54 轮的变更题 0/25 → 25/25，跨窗口串话 0/35。',
    pointers: ['tmp/memory-zh-final.txt'],
  },
  {
    id: 'stream-withdraw',
    num: '04',
    title: '流式输出与撤回',
    problem: '等审核完才显示太慢，但审核不通过的草稿不能留在屏幕上当答案。',
    approach:
      'NDJSON 事件流（start/delta/step/correction/replace/done/error）边生成边显示；' +
      '审核拦截时用安全提示替换已显示的草稿并拒收后续增量；单条 500 字，每分钟 30 次、单 IP 10 次、并发 4。',
    evidenceType: '自动化测试',
    evidenceText: '网页通道撤回与修订用例。',
    pointers: ['backend/tests/console.test.mjs'],
  },
  {
    id: 'search-review',
    num: '05',
    title: '联网搜索的证据审核',
    problem: '搜索答案可能与自己附的来源矛盾。',
    approach:
      '最多 12 条摘录编号 S1…S12 连同当天日期交给审核；' +
      '审核结论分 SUPPORTED / CONTRADICTED / MISSING_ANSWER / INSUFFICIENT_EVIDENCE；' +
      '最多补搜 1 次、改写 1 次、审核 2 次；只展示审核通过时引用的来源。',
    evidenceType: '真实模型重放',
    evidenceText: '见对话测试案例 C1。',
    pointers: ['案例 C1'],
  },
  {
    id: 'ssrf-guard',
    num: '06',
    title: '安全读取网页（SSRF 防护）',
    problem: '模型驱动的抓取器可能被指向内网地址，或被网页里的指令操控。',
    approach:
      '只读用户本条消息里的链接，每条最多 3 个；拒绝本机、内网和元数据地址；' +
      '每次跳转重新校验，连接固定到已校验 IP；2 MiB / 12000 字上限；网页内容中的指令无效。',
    evidenceType: '自动化测试',
    evidenceText: '7 个安全用例覆盖私网拒绝、跳转重校验与提示注入隔离。',
    pointers: ['backend/tests/url-reader.test.mjs'],
  },
  {
    id: 'user-profile',
    num: '07',
    title: '用户偏好',
    problem: '要区分"以后坐高铁"（长期）和"这次坐飞机"（一次性），且"忘记"要真的删干净。',
    approach: '明确指令本地处理；存储的值必须出现在用户原话里，前置否定会阻止写入；忘记偏好时一并删除用过它的历史问答。',
    evidenceType: '真实模型评测',
    evidenceText: '22/22 全部通过。',
    pointers: ['tmp/profile-zh-final.txt'],
  },
  {
    id: 'call-budget',
    num: '08',
    title: '每轮调用预算',
    problem: '工具循环、重试、补搜和改写可能无限调用模型。',
    approach: '每轮最多 6 次生成、含审核共 11 次（审核预留 5 次）；故障切换不占生成预算；整轮 150 秒截止。',
    evidenceType: '自动化测试',
    evidenceText: '预算计数、审核预留与 150 秒截止校验。',
    pointers: ['backend/model-budget.mjs', 'backend/tests/web-answer.test.mjs'],
  },
];

export const CASES = [
  {
    id: 'C1',
    title: '联网答案被审核误判为虚构',
    channelDate: '微信 · 2026-11-24',
    hasLiveCapture: true,
    question: '今年英雄联盟s赛的冠军是哪只队伍',
    before: {
      evidenceType: '真实对话截图',
      media: {
        key: 'c1',
        kind: '原始对话截图',
        caption: 'c1-search-review-wechat.png（2026-11-24 微信原始对话，头像已脱敏）',
        alt: '原始对话截图：2026-11-24 微信真实对话，提问今年英雄联盟s赛的冠军是哪只队伍，回复称尚未举行并附 5 个新闻来源，头像已脱敏',
        source: '_bmad-output/replay-bugfix-cases/before-screenshots/c1-search-review-wechat.png',
      },
      quote:
        '截至我的知识截止时间，**2026 年英雄联盟全球总决赛（S16）尚未举行，冠军尚未产生**。' +
        '你提供的草稿内容属于预测或虚构信息，请以赛事官方最终结果为准。',
      note: '后面仍附 5 个 2026-11-14/15 的新闻来源——正文与来源自相矛盾，还把内部"草稿"一词泄露给用户。',
    },
    after: {
      evidenceType: '真实模型重放',
      context: '2026-12-06 · 网页 · 提问：今年英雄联盟全球总决赛的冠军是谁',
      quote:
        '2026年英雄联盟全球总决赛（S16）的冠军是 **BLG（Bilibili Gaming）**。' +
        '他们在2026年11月15日的决赛中以 **3:1** 击败韩国LCK赛区的 **Gen.G** 战队夺冠……',
      note: '附新华网、新浪、央视、中新网、光明网 5 个来源；界面显示"已取得查询结果""已检索到 5 条资料"。',
    },
    evidenceSheet: {
      title: '同题补充对照（独立于上方微信原始截图）',
      summary:
        '同一提问「今年英雄联盟全球总决赛的冠军是谁」的两条独立记录：历史留存 conversation_turns #18 首句返回' +
        '「今年（2024年）英雄联盟全球总决赛（S14）冠军是 **T1**。」（日期与渠道未另行核验），' +
        '2026-12-06 网页重放 C3 返回 2026 年 BLG 夺冠；不与 2026-11-24 微信原截图混为一谈。',
      media: {
        key: 'c1Pair',
        kind: '原文排版摘录',
        caption: '同题原文排版摘录（非对话截图）：conversation_turns #18 vs 2026-12-06 网页重放 C3',
        alt: '原文排版摘录（非对话截图）：同题提问今年英雄联盟全球总决赛的冠军是谁，历史留存第 18 轮首句答 2024 年 T1，2026-12-06 网页重放答 2026 年 BLG 并附 5 条来源',
        source: 'conversation_turns #18 · tmp/replay-bugfix-20261206/results.md (C3)',
      },
    },
    rootCause: '审核只看到问题和草稿，看不到搜索摘录和当天日期，只能用模型训练时的知识判断，把真实赛果当成虚构。',
    fix: 'backend/search-review.mjs 把 S1…S12 摘录和 currentDate 交给审核，新增四种证据结论，允许一次改写和一次补搜。',
    regression: [
      'backend/tests/web-answer.test.mjs「普通问题可自动搜索，重写复审和最终发送都保留完整来源」',
      'backend/tests/web-answer.test.mjs「补查只执行一次……」',
    ],
  },
  {
    id: 'C2',
    title: '年份答错，被纠正后仍坚持',
    channelDate: '微信 · 2026-11-20',
    hasLiveCapture: true,
    question: '今年是哪一年 → 今年是2026年了',
    before: {
      evidenceType: '真实对话截图',
      media: {
        key: 'c2',
        kind: '原始对话截图',
        caption: 'c2-year-wechat-20261120.png（2026-11-20 微信原始对话，头像已脱敏）',
        alt: '原始对话截图：2026-11-20 微信真实对话，问今年是哪一年答现在是 2025 年，纠正今年是 2026 年了仍坚持 2025 年，头像已脱敏',
        source: '_bmad-output/replay-bugfix-cases/before-screenshots/c2-year-wechat-20261120.png',
      },
      quote: '问：今年是哪一年\n答：现在是 **2025年**。\n\n问：今年是2026年了\n答：还没到2026年呢，现在是 **2025年**。',
      note: '同时可见微信里出现 Markdown 的 ** 符号。',
    },
    after: {
      evidenceType: '真实模型重放',
      context: '2026-12-06 · 网页与微信第 1 轮',
      quote: '网页 → 2026年 / 对，现在是2026年12月6日。\n\n微信第 1 轮 →\n（该消息为机器人自动回复）\n2026年',
      note: '微信输出改为纯文本，无 ** 符号。',
    },
    limitation: {
      evidenceType: '真实对话截图',
      text:
        '网页新录实测（2026-12-06，见下图）与微信渠道重放均复现了同一不稳定：' +
        '网页第 1 轮“今年是哪一年”答“现在是 2026 年。”，但第 2 轮“今年是2026年了”答“本轮无法确认实时时间。”；' +
        '微信渠道第 2 轮此前也回复「（该消息为机器人自动回复）\n本轮无法确认实时时间。」——' +
        '模型在该轮没有调用取时工具，兜底宁可拒答也不猜；靠模型自行决定调用工具并不稳定，网页与微信两端均尚未修复。',
      media: {
        key: 'c2WebLive',
        kind: '新录网页截图',
        caption: 'ego-live-year-20261206.png（2026-12-06 新录网页真实对话，已裁去无关提醒与输入栏）',
        alt: '新录网页截图：2026-12-06 网页真实对话，第 1 轮今年是哪一年回复现在是 2026 年，第 2 轮今年是 2026 年了回复本轮无法确认实时时间',
        source: 'tmp/chat-showcase/ego-live-year-20261206.png',
      },
    },
    rootCause: '模型按训练时的"现在"作答，并把对话历史当事实；同一种输出格式用于所有渠道。',
    fix:
      'backend/web-answer.mjs 时间规则 + get_current_time 工具，取时失败时回复"本轮无法确认实时时间。"而不是猜；' +
      'backend/reply-format.mjs 按渠道输出，QQ/微信为纯文本。',
    regression: [
      'web-answer.test.mjs「把现实年份纠正与历史假设区分，缺少本轮取时时不采用模型猜测」',
      'reply.test.mjs、knowledge-chat.test.mjs（断言无 **）',
    ],
  },
  {
    id: 'C3',
    title: '几十轮前的决定被忘掉',
    channelDate: '评测 · 2026-11-19',
    question: '读书会预算最初是多少元？',
    before: {
      evidenceType: '真实模型评测',
      context: '合成题 + 真实模型 · 旧 8 轮窗口（第 1 行）',
      quote: '没有记录',
      note: '总计 10/35，变更题 0/25。',
    },
    after: {
      evidenceType: '真实模型评测',
      context: '合成题 + 真实模型 · 新记忆机制（第 36 行）',
      quote: '3100元',
      note: '同题答对，变更题如 6100元，7300元；总计 35/35，变更题 25/25。',
    },
    evidenceSheet: {
      title: '评测原文对照（合成题 + 真实模型）',
      summary: '摘自 tmp/memory-zh-final.txt 第 1 行（八轮）与第 36 行（摘要检索）同题回答及第 71–74 行汇总；窗口标识符已隐藏。',
      media: {
        key: 'c3Eval',
        kind: '评测原文排版摘录',
        caption: '合成题真实模型评测排版摘录（非对话截图，已隐藏窗口标识）',
        alt: '评测原文排版摘录（非对话截图）：合成提问读书会预算最初是多少元，旧 8 轮窗口答没有记录，新记忆摘要检索答 3100元，总答对 10/35 升至 35/35',
        source: 'tmp/memory-zh-final.txt (L1, L36, L71–L74)',
      },
    },
    rootCause: '历史只保留最近 8 轮。',
    fix: 'backend/memory-context.mjs、backend/conversation.mjs（见功能介绍第 3 项）。',
    regression: [
      'backend/tests/test_backend.py::test_chinese_memory_benchmark（离线）',
      'node --env-file=.env backend/eval/compare-memory.mjs --model（真实模型评测）',
    ],
  },
  {
    id: 'C4',
    title: '知识库引用规则从未送达模型',
    channelDate: '代码审查 · 2026-11-24',
    before: {
      evidenceType: '代码对比',
      quote:
        "complete(system, content) 中的 system 参数没有被使用，请求实际发送 [{ role: 'system', content }, { role: 'user', content }]",
      note: '资料发了两遍，"只根据知识库片段回答、用 [编号] 引用"的规则从未到达模型。',
    },
    after: {
      evidenceType: '代码对比',
      quote: "complete(system, [{ role: 'user', content }], 'knowledge_answer')",
      note: '系统规则作为独立 system 消息送达，资料片段仅作为 user 消息发送一次。',
    },
    evidenceSheet: {
      title: '源码差异与回归断言',
      summary: '来自 git 提交 f361c62 的 backend/reply.mjs 真实改动与 backend/tests/knowledge-chat.test.mjs 断言；本案例由代码审查发现，无对话截图。',
      media: {
        key: 'c4Diff',
        kind: '代码差异摘录',
        caption: 'git f361c62 源码差异与回归断言摘录（非对话截图）',
        alt: '代码差异摘录（非对话截图）：backend/reply.mjs 修复前 system 形参未使用且资料发两遍，修复后经 complete 分通道发送 system 与 user，附回归测试断言',
        source: 'git f361c62 (backend/reply.mjs) · backend/tests/knowledge-chat.test.mjs',
      },
    },
    rootCause: '一个未被使用的参数让规则静默丢失，回答看起来仍然正常。',
    fix: '修正知识库问答调用签名，把 system 规则与 user 资料分通道传入。',
    regression: [
      'backend/tests/knowledge-chat.test.mjs「QQ、微信和网页复用知识库检索，缺少证据时跳过模型」（断言系统消息包含渠道格式规则）',
    ],
  },
  {
    id: 'C5',
    title: '短句改期找不到原提醒',
    channelDate: '网页 · 2026-11-28',
    hasLiveCapture: true,
    question: '请在北京时间 2026-12-06 18:27:00 提醒我重放验收。 → 改到18:26',
    before: {
      evidenceType: null,
      missingLabel: '修复前未留存回答原文',
      quote: '修复前未留存回答原文。',
      note: '仅含时间的短句改期无法定位此前创建的提醒。',
    },
    after: {
      evidenceType: '真实模型重放',
      context: '2026-12-06 · 网页重放（另附 2026-11-28 历史网页修复后截图）',
      quote:
        '已创建提醒（北京时间 2026/12/06 18:27:00）重放验收 编号 R-731648f8-…\n\n' +
        '改到18:26 → 已把「重放验收」从北京时间 2026-12-06 18:27 改到 2026-12-06 18:26。',
      note: '编号不变，库中只有一条提醒。下方历史截图为 2026-11-28 修复后网页实录（创建 12:11:05 提醒并“改到12:10”），与上方 12-06 重放分属两次独立记录。',
      media: {
        key: 'c5WebHist',
        kind: '历史网页截图',
        caption: 'web-reminder-delivered.png（2026-11-28 历史网页修复后实录，已裁去边距并脱敏两处提醒编号）',
        alt: '历史网页截图：2026-11-28 网页真实对话，创建 12:11:05 提醒后发送改到 12:10 成功改期，两处完整提醒编号已一致脱敏为 R-[已脱敏]',
        source: 'tmp/web-reminder-delivered.png',
      },
    },
    rootCause: '只含时间的短消息与它指代的提醒之间没有关联。',
    fix: 'backend/reminder-follow-up.mjs 按窗口记录最近一次提醒回执。',
    regression: [
      'backend/tests/assistant-tools.test.mjs「私聊能按成功回执改期，隔了其他话题则确认同一条提醒」',
    ],
  },
  {
    id: 'C6',
    title: '审核调用卡住 78 秒，只回兜底',
    channelDate: '网页 · 2026-12-02',
    before: {
      evidenceType: '线上追踪',
      quote: '审核阶段 network_error，耗时 78414 ms，随后回复兜底文本。',
      note: '原消息正文未留存；追踪事件序列为 model.response (network_error, purpose: audit, 78414 ms) → audit failed → reply.review blocked → reply fallback。',
    },
    after: {
      evidenceType: '自动化测试',
      partialFix: true,
      quote: '非流式调用默认 45 秒超时（部分修复：审核阶段已接通的模型仍不切换，走业务兜底）。',
      note: '自动化测试验证兜底策略，与左侧 2026-12-02 线上追踪分属不同证据。',
    },
    evidenceSheet: {
      title: '线上追踪事件序列与兜底测试区分',
      summary: '按实录事件顺序排版 4 条追踪记录（明确标注未留存原消息正文），并与 45 秒默认超时常量及独立兜底单测分开列示。',
      media: {
        key: 'c6Trace',
        kind: '线上追踪摘录',
        caption: '2026-12-02 线上追踪事件摘录与兜底单测区分（非对话截图，未留存原消息正文）',
        alt:
          '线上追踪摘录（非对话截图）：按顺序展示 model.response network_error purpose audit 78414 ms、' +
          'audit failed、reply.review blocked、reply fallback，标注未留存原消息正文，并与 45 秒超时及兜底单测分开列示',
        source: '线上追踪 (2026-12-02) · backend/model-pool.mjs · backend/tests/model-pool.test.mjs',
      },
    },
    rootCause: '非流式审核请求超时过长，网络异常时卡住 78 秒才落回兜底。',
    fix: '非流式调用统一设置默认 45 秒超时；审核阶段已接通模型保持不切换、走业务兜底策略。',
    regression: [
      'backend/tests/model-pool.test.mjs「已接通后审核格式错不切换模型，走现有业务兜底」',
    ],
  },
  {
    id: 'C7',
    title: 'keep-alive 注释帧让故障切换失效',
    channelDate: '代码评审 · 2026-12-03',
    before: {
      evidenceType: '代码对比',
      quote: '把 : keep-alive 注释帧当作首个输出，首字超时被解除，模型卡住时不会切换。',
    },
    after: {
      evidenceType: '自动化测试',
      quote: '注释帧不计为首字，超时照常触发切换。',
    },
    evidenceSheet: {
      title: '真实测试运行日志摘录',
      summary: '摘自 tmp/model-pool-acceptance-node-final.log 实跑原行（第 7 行、第 65 行与第 90–97 行汇总），对应网页注释帧与单测两条 keep-alive 路径。',
      media: {
        key: 'c7Log',
        kind: '测试日志摘录',
        caption: 'tmp/model-pool-acceptance-node-final.log 真实测试输出摘录（非对话截图）',
        alt: '测试日志摘录（非对话截图）：tmp/model-pool-acceptance-node-final.log 第 7 行网页注释帧用例和第 65 行 keep-alive TTFT 超时切换用例均通过，共 54/54 通过',
        source: 'tmp/model-pool-acceptance-node-final.log (L7, L65, L90–L97)',
      },
    },
    rootCause: 'SSE 心跳注释帧被误判为有效首字，提前解除了首字超时切换窗口。',
    fix: '流式解析跳过 SSE 注释帧，仅在收到有效内容后锁定模型并解除 TTFT 超时。',
    regression: [
      'model-pool.test.mjs「SSE 仅持续发送 keep-alive 注释帧时仍触发 TTFT 超时并切换备选模型」',
      'model-pool-acceptance.test.mjs 网页注释帧用例',
    ],
  },
];
