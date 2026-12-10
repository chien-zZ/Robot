export const EVIDENCE_TONES = {
  真实对话截图: 'live',
  真实模型重放: 'live',
  真实模型评测: 'live',
  历史对话留存: 'trace',
  '合成题 · 真实模型': 'trace',
  线上追踪: 'trace',
  代码对比: 'code',
  自动化测试: 'code',
};

export const MEDIA_KIND_TONES = {
  原始对话截图: 'live',
  新录网页截图: 'live',
  原文排版摘录: 'live',
  评测原文排版摘录: 'trace',
};

export const FEATURES = [
  {
    id: 'travel-lost-receipt',
    num: '01',
    title: '差旅票据遗失补办工作流',
    scopeLabel: '合成 API 沙盒',
    problem:
      '员工遗失差旅票据后需要按制度核对补办材料、本人确认并由独立审批人批准，且向外部建单时可能遇到响应丢失或并发重试导致重复建单。',
    approach:
      '本项为合成 API 沙盒演示（非线上已部署工作流，未接入企业身份）：按 travel-demo 工作区合成差旅政策提取带引用的补办清单并生成 TRD- 草稿；' +
      '员工按涵盖草稿、主体、清单与引用指纹的摘要确认（批准前可取消，他人查询返回 404）；另一位审批人批准后进入 pending 并向 PostgreSQL 沙盒写入工单；' +
      '若提交后响应丢失或发生重试，可通过只读核对或重试恢复原有 TRV- 业务编号而不重复建单。',
    evidenceType: '自动化测试',
    evidenceText:
      '合成 API 沙盒验证：专项评测 10/10 与知识库套件 174/174 通过，零模型调用；覆盖响应丢失、并发重试、服务重启、撤权与追踪关联。',
    pointers: ['docs/travel-agent-demo.md', 'backend/knowledge/tests/test_travel_ticket.py'],
  },
  {
    id: 'model-pool',
    num: '02',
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
    num: '03',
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
    num: '04',
    title: '中文长对话记忆',
    problem: '只保留最近 8 轮会忘掉几十轮前的决定，全量塞历史又太贵。',
    approach:
      '每个窗口保留 256 轮；近期最多 8 轮 / 4800 字；更早的按时间分 6 段，抽取每段最后的决定和待办；' +
      '用中文分词召回最多 5 轮原文，保留最早和最新的相关轮次；全程本地计算，不额外调用模型。',
    evidenceType: '真实模型评测',
    evidenceText: '70 道合成题，旧 8 轮方法 10/35 → 新方法 35/35，跨 32–54 轮的变更题 0/25 → 25/25，跨窗口串话 0/35。',
    jumpCaseId: 'C3',
    pointers: ['tmp/memory-zh-final.txt', '案例 C3'],
  },
  {
    id: 'stream-withdraw',
    num: '05',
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
    num: '06',
    title: '联网搜索的证据审核',
    problem: '搜索答案可能与自己附的来源矛盾。',
    approach:
      '最多 12 条摘录编号 S1…S12 连同当天日期交给审核；' +
      '审核结论分 SUPPORTED / CONTRADICTED / MISSING_ANSWER / INSUFFICIENT_EVIDENCE；' +
      '最多补搜 1 次、改写 1 次、审核 2 次；只展示审核通过时引用的来源。',
    evidenceType: '真实模型重放',
    evidenceText: '见对话测试案例 C1（同题历史留存与 2026-12-06 网页重放对照）。',
    jumpCaseId: 'C1',
    pointers: ['案例 C1'],
  },
  {
    id: 'ssrf-guard',
    num: '07',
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
    num: '08',
    title: '用户偏好',
    problem: '要区分"以后坐高铁"（长期）和"这次坐飞机"（一次性），且"忘记"要真的删干净。',
    approach: '明确指令本地处理；存储的值必须出现在用户原话里，前置否定会阻止写入；忘记偏好时一并删除用过它的历史问答。',
    evidenceType: '真实模型评测',
    evidenceText: '22/22 全部通过。',
    pointers: ['tmp/profile-zh-final.txt'],
  },
  {
    id: 'call-budget',
    num: '09',
    title: '每轮调用预算',
    problem: '工具循环、重试、补搜和改写可能无限调用模型。',
    approach: '每轮最多 6 次生成、含审核共 11 次（审核预留 5 次）；故障切换不占生成预算；整轮 150 秒截止。',
    evidenceType: '自动化测试',
    evidenceText: '预算计数、审核预留与 150 秒截止校验。',
    pointers: ['backend/model-budget.mjs', 'backend/tests/web-answer.test.mjs'],
  },
  {
    id: 'request-trace',
    num: '10',
    title: '全链路请求追踪与耗时诊断',
    problem: '模型请求、工具调用、回复审核与渠道投递任一环节超时或拦截时，仅靠结果很难定位卡点，全量落盘又会暴露密钥与私密正文。',
    approach:
      '按 trace_id 在共享 PostgreSQL 数据库中记录各阶段状态与毫秒耗时并自动脱敏密钥、Token 与 URL 参数；HTTP 回传 X-Request-ID 并关联知识库跨服务追踪；' +
      '管理台只读筛选时间线、按需展开脱敏正文，并在清理会话、遗忘偏好或变更知识文档时联动清除正文。',
    evidenceType: '线上追踪',
    evidenceText: '2026-12-02 线上追踪记录捕获审核阶段耗时 78414 ms 触发兜底；自动化测试覆盖脱敏、跨服务关联与清理联动。',
    pointers: ['backend/agent-trace.mjs', 'backend/trace-query.mjs'],
  },
];

export const CASES = [
  {
    id: 'C1',
    title: '当年赛事冠军答成往年结果',
    channelDate: '历史留存 vs 2026-12-06 网页重放',
    railFlag: '同题对照',
    question: '今年英雄联盟全球总决赛的冠军是谁',
    expected: '结合当年实时日期联网检索并核对新闻摘录，准确答出 2026 年 S16 冠军与可核验来源。',
    actual:
      '修复前历史留存首句按 2024 年答出 T1；2026-12-06 同题网页真实模型重放答出 2026 年 BLG 3:1 击败 Gen.G，并附 5 条新闻来源。',
    before: {
      evidenceType: '历史对话留存',
      context: '历史对话库 conversation_turns #18（仅留存首句原文，具体日期与渠道未另行核验）',
      quote: '今年（2024年）英雄联盟全球总决赛（S14）冠军是 **T1**。',
      note: '修复前未结合当年时间核对最新赛事结果，直接按旧年份作答；本案例严格使用完全相同提问配对，不混用措辞不同的微信截图。',
    },
    after: {
      evidenceType: '真实模型重放',
      context: '2026-12-06 · 网页通道重放（真实模型）',
      quote:
        '2026年英雄联盟全球总决赛（S16）的冠军是 **BLG（Bilibili Gaming）**。\n' +
        '他们在2026年11月15日的决赛中以 **3:1** 击败韩国LCK赛区的 **Gen.G** 战队夺冠……',
      note: '附新华网、新浪、央视、中新网、光明网 5 个新闻来源；界面显示“已取得查询结果”“已检索到 5 条资料”。',
    },
    evidenceSheet: {
      title: '同题前后原文对照摘录',
      summary:
        '同一提问「今年英雄联盟全球总决赛的冠军是谁」的两条独立真实记录：' +
        '历史留存 conversation_turns #18 首句（答 2024 年 T1）与 2026-12-06 网页重放 C3（答 2026 年 BLG 并附 5 条来源）；' +
        '图示为原文排版摘录，非当时聊天界面截图。',
      media: {
        key: 'c1Pair',
        kind: '原文排版摘录',
        caption: '同题原文排版摘录（非对话截图）：conversation_turns #18 vs 2026-12-06 网页重放 C3',
        alt:
          '原文排版摘录（非对话截图）：同题提问今年英雄联盟全球总决赛的冠军是谁，' +
          '历史留存第 18 轮首句答 2024 年 T1，2026-12-06 网页重放答 2026 年 BLG 并附 5 条来源',
        source: 'conversation_turns #18 · tmp/replay-bugfix-20261206/results.md (C3)',
      },
    },
    limitation: {
      title: '证据边界说明',
      evidenceType: '历史对话留存',
      text:
        '修复前记录来自历史对话库留存首句，发生日期与渠道未另行核验；' +
        '修复后为 2026-12-06 生产回复链路真实模型重放，不与提问措辞不同的 2026-11-24 微信截图混为一谈。',
    },
    rootCause: '早先回答与联网审核缺少实时日期及搜索摘录依据，容易按旧知识作答或误判新赛果。',
    fix: 'backend/web-answer.mjs 结合取时与联网检索，backend/search-review.mjs 将 S1…S12 摘录和 currentDate 交给审核并仅保留核验后来源。',
    regression: [
      'backend/tests/web-answer.test.mjs「普通问题可自动搜索，重写复审和最终发送都保留完整来源」',
      'backend/tests/web-answer.test.mjs「补查只执行一次……」',
    ],
  },
  {
    id: 'C2',
    title: '年份答错，被纠正后仍坚持',
    channelDate: '微信 2026-11-20 vs 重放 2026-12-06',
    hasLiveCapture: true,
    question: '今年是哪一年 → 今年是2026年了',
    expected: '第 1 轮与用户纠正年份后的第 2 轮均调用本地时间工具核对服务器时钟并确认 2026 年；微信输出纯文本，不含 ** 符号。',
    actual:
      '部分达成：第 1 轮在网页与微信均准确答出 2026 年，微信已改纯文本；' +
      '但第 2 轮追问不稳定——2026-12-06 网页重放答对，而同日微信重放与新录网页实测均回退为“本轮无法确认实时时间。”。',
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
      partialFix: true,
      context: '2026-12-06 · 网页重放两轮通过；微信第 1 轮通过、第 2 轮触发兜底',
      quote:
        '网页重放 → 2026年 / 对，现在是2026年12月6日。\n\n' +
        '微信重放第 1 轮 →\n（该消息为机器人自动回复）\n2026年\n\n' +
        '微信重放第 2 轮 →\n（该消息为机器人自动回复）\n本轮无法确认实时时间。',
      note: '微信输出改为纯文本，无 ** 符号；第 2 轮在模型未调取时工具时触发保守兜底，避免继续胡猜。',
    },
    limitation: {
      title: '已知局限（第 2 轮追问不稳定，尚未彻底修复）',
      evidenceType: '真实对话截图',
      text:
        '网页新录实测（2026-12-06，见下图）与微信重放均复现同一不稳定：' +
        '第 1 轮“今年是哪一年”答“现在是 2026 年。”，但第 2 轮“今年是2026年了”回复“本轮无法确认实时时间。”——' +
        '模型在该轮未主动调用取时工具，兜底宁可拒答也不编造；依赖模型自行决定调工具仍不稳定，网页与微信两端均待后续彻底修复。',
      media: {
        key: 'c2WebLive',
        kind: '新录网页截图',
        caption: 'ego-live-year-20261206.png（2026-12-06 新录网页真实对话，已裁去无关提醒与输入栏）',
        alt: '新录网页截图：2026-12-06 网页真实对话，第 1 轮今年是哪一年回复现在是 2026 年，第 2 轮今年是 2026 年了回复本轮无法确认实时时间',
        source: 'tmp/chat-showcase/ego-live-year-20261206.png',
      },
    },
    rootCause: '模型按训练时的"现在"作答并把旧对话当事实；同一套 Markdown 格式直接发到所有渠道。',
    fix:
      'backend/web-answer.mjs 加入时间规则与 get_current_time 工具，取时缺失时保守回复"本轮无法确认实时时间。"；' +
      'backend/reply-format.mjs 按渠道输出，QQ/微信转为纯文本。',
    regression: [
      'web-answer.test.mjs「把现实年份纠正与历史假设区分，缺少本轮取时时不采用模型猜测」',
      'reply.test.mjs、knowledge-chat.test.mjs（断言无 **）',
    ],
  },
  {
    id: 'C3',
    title: '几十轮前的决定被忘掉',
    channelDate: '合成评测 · 2026-11-19',
    railFlag: '合成题 · 真实模型',
    questionLabel: '合成提问（同题）',
    question: '读书会预算最初是多少元？',
    expected: '在 56 轮多主题长对话后，仍能从早期轮次准确回忆初始预算“3100元”，且跨窗口不串话、未提及事实诚实答“没有记录”。',
    actual:
      '真实模型在相同 56 轮合成窗口同题作答：旧 8 轮窗口答“没有记录”，新摘要检索答“3100元”；' +
      '全组 35 道合成题由 10/35 升至 35/35，历史变更题由 0/25 升至 25/25，跨窗口混入 0/35。',
    before: {
      evidenceType: '合成题 · 真实模型',
      context: '2026-11-19 · 合成 56 轮窗口 · 旧 8 轮机制（第 1 行）',
      quote: '没有记录',
      note: '整组合成评测 10/35，其中跨 32–54 轮的历史变更题 0/25。',
    },
    after: {
      evidenceType: '合成题 · 真实模型',
      context: '2026-11-19 · 同一合成窗口 · 新摘要检索机制（第 36 行）',
      quote: '3100元',
      note: '同题答对，同类变更题如 6100元、7300元也全部答对；整组 35/35，历史变更题 25/25，跨窗口混入 0/35。',
    },
    evidenceSheet: {
      title: '评测原文对照（合成题 + 真实模型）',
      summary: '摘自 tmp/memory-zh-final.txt 第 1 行（八轮）与第 36 行（摘要检索）同题真实模型回答及第 71–74 行汇总；窗口标识符已隐藏。',
      media: {
        key: 'c3Eval',
        kind: '评测原文排版摘录',
        caption: '合成题真实模型评测排版摘录（非对话截图，已隐藏窗口标识）',
        alt: '评测原文排版摘录（非对话截图）：合成提问读书会预算最初是多少元，旧 8 轮窗口答没有记录，新记忆摘要检索答 3100元，总答对 10/35 升至 35/35',
        source: 'tmp/memory-zh-final.txt (L1, L36, L71–L74)',
      },
    },
    limitation: {
      title: '评测范围与局限',
      evidenceType: '合成题 · 真实模型',
      text:
        '本案例为 5 组 56 轮固定合成对话配真实模型跑出的评测对照，并非真实用户日常聊天截图；' +
        '结果仅代表该组合成记忆题表现，开放域闲聊和多样口语表达的线上准确率尚未全量实测。',
    },
    rootCause: '历史只保留最近 8 轮，几十轮前确认过的预算和场地被直接裁掉。',
    fix: 'backend/memory-context.mjs、backend/conversation.mjs（见功能介绍「中文长对话记忆」）。',
    regression: [
      'backend/tests/test_backend.py::test_chinese_memory_benchmark（离线）',
      'node --env-file=.env backend/eval/compare-memory.mjs --model（真实模型评测）',
    ],
  },
];

export const HISTORY_MILESTONES = [
  {
    id: '2026-12-08-threads-profile',
    date: '2026-12-08',
    title: '不同话题可以分开聊',
    detail: '点「新建对话」另开话题。想接着上次聊，从左侧列表选回那段对话。',
    provenance: ['handoff.md :: 2026-12-08 聊天工作区与账号菜单', 'handoff.md :: 2026-12-08 18:30 公开案例入口、固定顶栏与注册昵称'],
  },
  {
    id: '2026-12-06-account-history',
    date: '2026-12-06',
    title: '刷新网页也不会丢聊天记录',
    detail: '用邮箱登录自己的账号后，刷新页面会接着显示之前的聊天，不同账号分开保存。',
    provenance: ['handoff.md :: 2026-12-06 邮箱登录、注册入口与聊天登录状态', 'handoff.md :: 2026-12-06 聊天刷新后恢复账号历史'],
  },
  {
    id: '2026-12-03-failover-clean-reply',
    date: '2026-12-03',
    title: '等不到回答时，可以少重发一次',
    detail: '如果回声还没开始回答就遇到故障，在有备用服务时，它会自动再试一次。',
    provenance: [
      'handoff.md :: 2026-12-03 模型池故障自动切换与统一 OpenAI 响应/工具适配层实现',
      'handoff.md :: 2026-12-03 独立评审 11 项修复与全量复验',
    ],
  },
  {
    id: '2026-12-02-streaming-controls',
    date: '2026-12-02',
    title: '回答看到一半也能停下来',
    detail: '点「停止」就能打断回答；想换个问法，可以编辑上一条问题再发。',
    provenance: [
      'handoff.md :: 2026-12-02 19:18 Interruptible browser conversation — implementation handoff',
      'handoff.md :: 2026-12-02 15:53 网页对话来源链接',
    ],
  },
  {
    id: '2026-11-28-web-reminder-reschedule',
    date: '2026-11-28',
    title: '提醒可以直接改时间',
    detail: '刚设好提醒，接着发「改到12:10」就行。到点会在原来的聊天里提醒你。',
    provenance: [
      'handoff.md :: 2026-11-28 12:11 网页聊天提醒投递验收',
      'handoff.md :: 2026-11-27 20:50 Reschedule a private reminder in conversation',
    ],
  },
  {
    id: '2026-11-24-search-verify-channel-format',
    date: '2026-11-24',
    title: '看比赛结果时可以核对出处',
    detail: '比如问「今年英雄联盟全球总决赛的冠军是谁」，回复会附上新闻链接，点开就能核对；微信和 QQ 里也去掉了多余的星号。',
    provenance: [
      'handoff.md :: 2026-11-24 14:19 联网问答取证、审核与有限纠正',
      'handoff.md :: 2026-11-24 10:08 按渠道交付模型回复格式',
    ],
  },
  {
    id: '2026-11-23-web-chat-kb',
    date: '2026-11-23',
    title: '打开网页就能聊，也能查知识库',
    detail: '可以直接在网页里发消息；问「查知识库：……」会按已有资料带出处作答，查不到依据会直接告诉你。',
    provenance: ['handoff.md :: 2026-11-23 23:26 接通 QQ、微信与网页知识库问答'],
  },
  {
    id: '2026-11-20-live-tools',
    date: '2026-11-20',
    title: '能查实时时间、联网查消息、算账和定提醒',
    detail: '可以直接问现在几点、让它算折扣和日期差、发个公开网页链接帮忙看，或在私聊里设个一次性提醒。',
    provenance: [
      'handoff.md :: 2026-11-20 00:38 QQ 和微信普通问答按需联网',
      'handoff.md :: 2026-11-20 14:13 普通问答本地时间工具',
      'handoff.md :: 2026-11-20 14:42 QQ 与微信的计算、网页读取和一次性提醒',
    ],
  },
  {
    id: '2026-11-19-memory-preferences',
    date: '2026-11-19',
    title: '聊久了也能记住前面的决定和习惯',
    detail: '隔几十轮还能记起之前定好的安排；发「以后……」「查看我的偏好」「忘记我的……」可管理个人习惯，QQ 和微信都支持，各自窗口分开记。',
    provenance: [
      'handoff.md :: 2026-11-19 20:50 微信与 QQ 按聊天窗口续聊',
      'handoff.md :: 2026-11-19 21:05 跨数十轮的中文会话记忆',
      'handoff.md :: 2026-11-19 21:23 微信和 QQ 共用的用户偏好档案',
    ],
  },
];
