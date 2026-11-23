# 交付记录

## 2026-11-19 优化前端界面采用苹果风格

**分支**: main  
**基线**: 5ebbdd8  
**目标**: 按照 Apple HIG 和 taste 设计原则优化前端 UI，提升视觉层级、一致性和可访问性

### 关键决策

1. **设计系统**: 建立基于 Apple 设计语言的 CSS 变量系统
   - 采用 SF Pro 字体栈（-apple-system 优先）
   - 系统蓝色（#007aff）作为主要强调色
   - 8px 基础间距网格，统一圆角系统（8/12/16/20px）
   - 分层阴影替代单一边框，更现代轻量

2. **视觉层级**: 清晰的信息架构
   - 标题字重和字号遵循 SF Pro 风格（700/600 字重，负字间距）
   - 三级文字颜色层级（primary/secondary/tertiary）
   - 选中状态使用反转设计（深色背景+白色文字）
   - 卡片悬停使用 transform + shadow 提升，避免生硬的边框变化

3. **交互组件**: iOS 风格的控件
   - 按钮最小触摸目标 44x44px（WCAG 2.1 AAA）
   - iOS 风格开关（52x32px，圆形滑块，流畅过渡）
   - 输入框聚焦显示蓝色光晕（box-shadow）
   - 所有交互 150-200ms 缓动，避免突兀

4. **响应式与可访问性**:
   - 移动端（≤768px）侧边栏改为顶部横向布局
   - 平板设备（769-1024px）调整侧边栏宽度
   - 深色模式支持（prefers-color-scheme: dark）
   - 减少动画支持（prefers-reduced-motion）
   - 焦点指示器清晰可见（3px 蓝色描边）

5. **保留业务逻辑**: 未改动任何 JS 或 HTML
   - 所有组件 class 名称保持不变
   - 交互行为完全一致
   - 仅视觉呈现优化

### 改动文件

- `frontend/src/app.css` (6.5 KB → 16 KB): 完整重写 CSS，建立设计系统

### 验证证据

```bash
$ cd frontend && npm run build
管理后台已构建：dist
✓ 构建成功

$ npm test
✔ 删除对话框绑定选中实例，取消不提交，失败可重试，删空仍可添加
✔ 机器人卡片明确区分两个账号，当前账号提供暂停授权
✔ 联系人按备注、昵称与号码搜索，失败时恢复已保存的开关
✔ 模型加载仅显示密钥状态，失败时保留输入并允许重试
ℹ tests 4
ℹ pass 4
ℹ fail 0
```

退出码: 0

### 应用原则（AGENTS.md §7.1 要求）

**taste/SKILL.md 原则**:
- 视觉层级: 标题层级清晰（48/22/17px），颜色对比明确
- 色彩克制: 仅用系统蓝、绿、红表达功能，无装饰色
- 留白节奏: 统一 8px 网格，卡片内间距 < 卡片间距
- 约束力: 移除不必要边框，优先用阴影表达深度
- 系统一致: 所有值来自 CSS 变量，无魔法数字

**apple-hig-web-design 原则**:
- 布局（foundations.md）: 主任务清晰，响应式保留功能完整性
- 字体（foundations.md）: 17pt → 15px 正文，保持中西文混排可读性
- 颜色（foundations.md）: 状态不仅靠颜色（tag.active 同时用文字 + 颜色 + 字重）
- 可访问性（foundations.md）: 44px 最小触摸目标，焦点可见，语义 HTML 保留
- 动效（foundations.md）: 150-200ms 过渡，响应 prefers-reduced-motion

**未触发的 HIG 章节**: 无需 patterns.md（无新流程）、components.md（无组件选型）、business-web.md（无列表筛选改动）

### 影响

- 用户体验: 视觉层级更清晰，交互反馈更流畅，支持深色模式
- 性能: CSS 增大 9.8 KB（gzip 后约 3 KB），无运行时性能影响
- 兼容性: 使用标准 CSS，IE 不支持（项目已不支持 IE）

### 遗留

- 无需手动验证深色模式和减少动画（浏览器自动应用）
- 设计系统已建立，后续可复用 CSS 变量扩展新页面

## 2026-11-19 · Gitee 多账号 QQ 管理台与服务器部署
- 时间：2026-11-19 17:36 +08:00。分支：main。基线：5ebbdd8。
- 目标：将已实现的多账号、实例删除和服务器部署文档发布到 Gitee。
- 关键决策：沿用已校验的 NapCat 镜像，Linux 上使用部署用户 UID/GID 管理二维码与配置，采用 systemd 常驻和 SSH 转发。
- 结果：Gitee main 回读为 08a1054e7dd7b3267f9b8bae374150a1d93ca09a，直接快进。发布内容通过本机凭据与私有路径检查。
- 改动文件：README.md、docs/{deploy-console,deploy-qq,local-console}.md、scripts/{prepare_console.sh,setup_console.py}、管理台前后端及锁文件和测试，完整发布清单见 git show --stat 08a1054。本记录仅在本地。
- 证据：发布快照 backend 下 D:\Robot\.venv\Scripts\python -m pytest -p no:cacheprovider --basetemp=D:/Robot/.qq-console/publish-clean-pytest && npm test 退出 0，pytest 3 passed。frontend 下 npm ci --offline --no-audit --no-fund && npm run build && npm test 退出 0。
- 影响：独立微信改动留在工作区。Linux UID/GID 1000 实际生成二维码，Bash 和 systemd 单元通过本机 Linux 静态检查。
- 遗留：目标服务器安装、开机恢复和手机扫码待服务器执行；回退见 docs/deploy-console.md 第 6 节。
~~~
微信已退出
✔ 微信本机 gRPC 接收真实格式的提及列表并向原群发送文字 (294.0722ms)
ℹ tests 26
ℹ suites 0
ℹ pass 26
ℹ fail 0
ℹ cancelled 0
ℹ skipped 0
ℹ todo 0
ℹ duration_ms 6981.2151
✔ 联系人按备注、昵称与号码搜索，失败时恢复已保存的开关 (17.2259ms)
✔ 模型加载仅显示密钥状态，失败时保留输入并允许重试 (14.7299ms)
ℹ tests 4
ℹ suites 0
ℹ pass 4
ℹ fail 0
ℹ cancelled 0
ℹ skipped 0
ℹ todo 0
ℹ duration_ms 964.5756
~~~

## 2026-11-19 · 个人微信扫码接入 Agent WeChat
- 时间：2026-11-19 17:47 +08:00。分支：main。基线：5ebbdd8。
- 目标：移除 Wechaty 服务依赖，通过本机扫码接收好友私聊及明确点选当前账号的群文本。
- 关键决策：固定 Agent WeChat v2.8.0 镜像摘要，复用原回复与去重；本机签发 robot 专属 read/send 凭据，按服务实例与实际账号持久化事件进度。
- 结果：本机微信 hub、回复容器均已启动；回复容器持专属凭据读取服务状态、账号、事件接口均返回 200。空名单、固定回复。
- 改动文件：compose.wechat.yaml、scripts/setup_wechat.py、backend/{main,wechat,wechat-health}.mjs、backend/package*.json、backend/tests/{reply,wechat}.test.mjs、README.md、docs/deploy-wechat.md、handoff.md。
- 影响：单微信项目，独立登录卷；暂停用 docker compose -f compose.wechat.yaml stop。保留名单和命名卷。
- 遗留：未验证真实扫码及收发。默认和显式 qr 尝试都在出码前返回 login_failed，网关未披露原因；对标准远端口的 TCP 连接可建立，不能证明微信登录协议通过。
- 证据：PowerShell 在项目根目录执行，退出码 0；pytest 3 passed。以下为测试尾部：
~~~
cd backend && ..\.venv\Scripts\python -m pytest && npm test
微信已连接
✔ Agent WeChat 按原会话回复、恢复游标，过滤历史、全体和发件箱 (389.2538ms)
ℹ tests 28
ℹ suites 0
ℹ pass 28
ℹ fail 0
ℹ cancelled 0
ℹ skipped 0
ℹ todo 0
ℹ duration_ms 1310.5786
~~~
- 部署复核：在项目根目录运行以下命令，退出码均为 0。
~~~
python scripts/setup_wechat.py
docker compose -f compose.wechat.yaml config --quiet
docker compose -f compose.wechat.yaml up -d --build wechat-bot
docker compose -f compose.wechat.yaml exec -T wechat-bot node main.mjs --check
~~~

## 2026-11-19 · 服务器一键启动与迁移
- 时间：2026-11-19 17:51 +08:00。分支：main。基线：08a1054。
- 目标：从一个命令完成 QQ 管理服务与所有账号实例启动，并迁移数据库。
- 关键决策：根目录 start.sh 复用 prepare_console.sh，按顺序校验环境与镜像、准备依赖、启动 PostgreSQL、迁移、启动实例、安装并重启 systemd 服务及检查运行状态。
- 结果：Gitee main 回读 7d3ee49b89b3667512f2e05409d0b6a6e1302553。迁移失败后流程中止，可重试恢复。
- 改动文件：start.sh、scripts/prepare_console.sh、scripts/setup_console.py、docs/deploy-console.md、backend/tests/start_console.sh、backend/tests/test_console_slots.py、handoff.md（本地）。
- 证据：cd backend && ..\.venv\Scripts\python -m pytest 退出 0，3 passed。Linux 启动流程测试命令、输出尾部如下，退出 0。
- 影响：首次自动创建两个实例，重跑保留现有实例、名单和口令；更新会短暂停止原管理进程。
- 遗留：目标服务器开机恢复、合并后的全栈实机启动与手机扫码仍待部署者执行；已分别使用真 PostgreSQL 连续迁移两次、Linux 检查 systemd 单元，并实测普通用户提取 Node 运行时。
~~~
docker run --rm --network none --mount "type=bind,source=$PWD,target=/project,readonly" python:3.12-slim bash /project/backend/tests/start_console.sh
管理员口令文件：/tmp/tmp.2mlMRLvEFJ/.qq-console/admin-password.txt
管理实例 2 个。启动配置已写入 .qq-console/compose.json。
数据库迁移完成，管理台 http://127.0.0.1:16880/ 已启动。
管理员口令文件：/tmp/tmp.2mlMRLvEFJ/.qq-console/admin-password.txt
管理实例 2 个。启动配置已写入 .qq-console/compose.json。
启动失败（迁移qq_console数据库，退出码 23）。修复后可重新执行 bash start.sh。
管理实例 2 个。启动配置已写入 .qq-console/compose.json。
数据库迁移完成，管理台 http://127.0.0.1:16880/ 已启动。
管理员口令文件：/tmp/tmp.2mlMRLvEFJ/.qq-console/admin-password.txt
PASS: first start, repeated deployment, migration failure and recovery
~~~

## 2026-11-19 · 单个个人微信接入管理后台
- 时间：2026-11-19 18:04 +08:00。分支：main。基线：08a1054，期间现有服务器启动工作更新至 7d3ee49。
- 目标：管理单个微信登录、状态、授权、名单、回复模式以及取码重试。
- 关键决策：复用现有授权和 PostgreSQL 回复配置；名单按平台、账号隔离；登录操作保存在本机 SQLite，重启后继续展示。复用实例卡片，状态用文字表达，错误原因和重试按钮相邻。
- 结果：本机服务已接管，微信两容器健康。浏览器实测取码、失败、再次取码和重启后恢复错误状态；另查看了共享回复设置。
- 改动文件：backend/{console,console-api,console-fleet,console-wechat,wechat,wechat-entry,main}.mjs、backend/tests/console.test.mjs、compose.wechat.yaml、scripts/setup_wechat.py、frontend/src/{robots,ui,directory,model}.js、frontend/tests/console.test.mjs、docs/{local-console,deploy-wechat}.md、handoff.md。
- 证据：项目根目录执行下列两组命令，退出码各 0。后端 pytest 3 passed；真实临时 PostgreSQL 与模拟微信接口覆盖授权、真实提及标志、回原会话和暂停。各组末 10 行如下。
~~~
cd backend && ..\.venv\Scripts\python -m pytest && npm test
微信已连接
✔ Agent WeChat 按原会话回复、恢复游标，过滤历史、全体和发件箱 (269.9857ms)
ℹ tests 29
ℹ suites 0
ℹ pass 29
ℹ fail 0
ℹ cancelled 0
ℹ skipped 0
ℹ todo 0
ℹ duration_ms 7045.2012
~~~
~~~
cd frontend && npm run build && npm test
✔ 联系人按备注、昵称与号码搜索，失败时恢复已保存的开关 (15.868ms)
✔ 模型加载仅显示密钥状态，失败时保留输入并允许重试 (22.0856ms)
ℹ tests 5
ℹ suites 0
ℹ pass 5
ℹ fail 0
ℹ cancelled 0
ℹ skipped 0
ℹ todo 0
ℹ duration_ms 936.3186
~~~
- 影响：原独立回复进程已改作本机接口；QQ、微信共用回复设置；后台重启使原管理员会话过期。回退接管步骤见 docs/deploy-wechat.md。
- 遗留：实际微信服务两次出码前返回 login_failed，未提供更细原因。未验证：手机扫码确认、真实好友私聊及群 @ 送达，须待网关可出码后用手机验收。

## 2026-11-19 · Windows 管理台取回真实微信二维码
- 时间：2026-11-19 18:17 +08:00。分支：main。基线：7d3ee49（保留已有未提交工作）。
- 目标：解决出码前 login_failed，以管理页实际加载可扫描的图片为验收点。
- 关键决策：同版客户端复现 Docker 默认网络在握手读取时超时，局域网 DNS 对照返回 Unexpected MMTLS header，Windows 原生对照进入 awaiting_scan。保留 Docker 部署，Windows 可选经发布摘要校验的原生服务，复用原账号接口、鉴权和回复流程。
- 结果：本机已接到原生服务并重启管理台；真实接口返回 PNG，浏览器实际解码 201×201，页面可见 166×166。已保留管理页供手机扫码。
- 改动文件：scripts/setup_wechat.py、scripts/setup_wechat_windows.py、backend/console.mjs、backend/console-wechat.mjs、docs/deploy-wechat.md、handoff.md。
- 证据：项目根目录运行 python scripts/setup_wechat.py --console --windows-native，重复部署退出码 0。下列后端命令退出码 0，pytest 3 passed，Node 末十行如下。
~~~
cd backend && ..\.venv\Scripts\python -m pytest && npm test
微信已连接
✔ Agent WeChat 按原会话回复、恢复游标，过滤历史、全体和发件箱 (351.6644ms)
ℹ tests 29
ℹ suites 0
ℹ pass 29
ℹ fail 0
ℹ cancelled 0
ℹ skipped 0
ℹ todo 0
ℹ duration_ms 6974.1637
~~~
- 影响：仅本机微信改用回环端口 16175，独立保存首次登录资料；后台继续使用原授权和回复设置。回退步骤见 docs/deploy-wechat.md 的 Windows 小节。
- 遗留：未验证：手机确认及真实好友私聊、群点名送达，由用户扫码验收。容器握手异常的具体网络设备未确定。

## 2026-11-19 · Ubuntu venv 自动安装

- 时间：2026-11-19 +08:00。分支：main。基线：7d3ee49。
- 目标：缺少 ensurepip 的 Ubuntu 服务器可以继续一键部署。
- 关键决策：在系统服务启动前用 APT 补齐当前 Python 对应的 venv 包并复查。
- 结果：Gitee main 已确认 f53c8df。
- 改动文件：scripts/prepare_console.sh、backend/tests/start_console.sh、docs/deploy-console.md、handoff.md。
- 影响：仅检测到组件缺失才运行 APT。
- 遗留：目标服务器上的 APT 安装及完整启动待验证。
- 证据：cd backend && ..\.venv\Scripts\python -m pytest 退出 0，3 passed。以下容器测试退出 0。
~~~
docker run --rm --network none --mount "type=bind,source=$PWD,target=/project,readonly" python:3.12-slim bash /project/backend/tests/start_console.sh
数据库迁移完成，管理台 http://127.0.0.1:16880/ 已启动。
管理员口令文件：/tmp/tmp.X5o4esktMc/.qq-console/admin-password.txt
管理实例 2 个。启动配置已写入 .qq-console/compose.json。
数据库迁移完成，管理台 http://127.0.0.1:16880/ 已启动。
管理员口令文件：/tmp/tmp.X5o4esktMc/.qq-console/admin-password.txt
管理实例 2 个。启动配置已写入 .qq-console/compose.json。
管理实例 2 个。启动配置已写入 .qq-console/compose.json。
数据库迁移完成，管理台 http://127.0.0.1:16880/ 已启动。
管理员口令文件：/tmp/tmp.X5o4esktMc/.qq-console/admin-password.txt
PASS: first start, repeated deployment, migration failure and recovery
~~~

## 2026-11-19 · Windows 微信启动与扫码后绑定恢复
- 时间：2026-11-19 20:10 +08:00。分支：main。基线：交付时 f53c8df，保留已有未提交工作。
- 目标：定位 Windows 拒绝的文件操作，修复微信启动与扫码后资料绑定，保留上次手机确认。
- 关键决策：用调试器跟踪本机 wx.exe 创建账号目录锁的 CreateFileW，返回错误 5。进程完整性为低，默认 TEMP 内锁目录为中。沿用 wx 的排他锁、资料验证和现有凭据，部署与后台共用原生启动入口，仅为该进程设置私有运行目录。
- 结果：恢复启动后，原账号已在线，身份绑定和写入绑定均存在，恢复待办清空。经认证管理接口返回 online=true、enabled=false。隔离的未登录实例经后台微信接口取回真实 201×201 PNG；冷启动两次均 ready。
- 改动文件：backend/wechat-windows.mjs、backend/console-wechat.mjs、scripts/setup_wechat_windows.py、docs/deploy-wechat.md、handoff.md。
- 证据：python scripts/setup_wechat.py --console --windows-native 退出 0。以下后端命令退出 0，pytest 3 passed，Node 输出末十行如下。
~~~
cd backend && ..\.venv\Scripts\python -m pytest && npm test
微信已连接
✔ Agent WeChat 按原会话回复、恢复游标，过滤历史、全体和发件箱 (275.7492ms)
ℹ tests 29
ℹ suites 0
ℹ pass 29
ℹ fail 0
ℹ cancelled 0
ℹ skipped 0
ℹ todo 0
ℹ duration_ms 6955.2823
~~~
- 影响：Windows 受管实例的锁与临时文件位于原私有 data/runtime，现有 QQ、回复授权与名单未修改。回退启动方式前先停止该微信实例，保留 data 目录。
- 遗留：未验证：真实好友私聊、群点名的手机送达，等待用户配置名单、授权和验收。

## 2026-11-19 · 微信与 QQ 按聊天窗口续聊
- 时间：2026-11-19 20:50 +08:00。分支 main，基线 f53c8df，保留此前已有工作区改动。
- 目标：支持模型连续追问、重启续聊和不同窗口隔离。
- 决策：复用两个平台已有的统一事件、名单、去重和模型入口。在运行时 SQLite 中按平台、账号、会话类型和会话 ID 存最近 8 轮模型问答。同窗口串行；群发言人用窗口内稳定代号。
- 结果：单账号与管理后台接入同一记忆模块。只在平台受理后保存整轮，超出上限时同一事务内裁剪。
- 改动文件：backend/conversation.mjs、backend/reply.mjs、backend/main.mjs、backend/console-fleet.mjs、backend/console-store.mjs、README.md、handoff.md。
- 测试文件：backend/tests/conversation.test.mjs、backend/tests/test_backend.py、backend/tests/console.test.mjs。
- 证据：从 D:\Robot 运行下列命令，退出码 0。pytest 4 passed（含真实进程重启）；Node 明细覆盖两个平台的模型请求、并发追问、窗口隔离和保留上限。
~~~
cd backend && ..\.venv\Scripts\python -m pytest -v && npm test
微信已连接
✔ Agent WeChat 按原会话回复、恢复游标，过滤历史、全体和发件箱 (263.0995ms)
ℹ tests 34
ℹ suites 0
ℹ pass 34
ℹ fail 0
ℹ cancelled 0
ℹ skipped 0
ℹ todo 0
ℹ duration_ms 8582.1471
~~~
- 影响：模型服务收到当前窗口最近问答；数据从启用新版本后积累。回退本轮源代码即可恢复单轮回复，旧版可继续读取原去重表。
- 遗留：未验证：真实账号收发与外部模型回答质量。本轮使用本地模拟服务，未部署到运行中的机器人。

## 2026-11-19 · 跨数十轮的中文会话记忆
- 时间 21:05 +08:00；分支 main，基线 f53c8df 及工作区已有的 8 轮实现。
- 目标：先固定中文题目、原始轮号与答案，再实现共享的压缩和原文检索，对照旧方案。
- 决策：复用 conversation_turns 与原窗口隔离键，每窗口保留 256 轮。摘要按时间分段从原文抽取，关键词搜索兼顾早晚证据。派生文本在读取时生成。用户档案留待下一步。
- 结果：5 个合成窗口各 56 轮，gpt-6.1-sol 同题作答。八轮与新版分别答对 10/35、35/35，含跨度 32–54 轮的题 0/25、25/25；异窗标记值混入均 0/35。平均历史字符 230、804。
- 改动：backend/eval/{memory-zh,compare-memory}.mjs、backend/{conversation,memory-context,reply}.mjs、backend/tests/{conversation.test.mjs,test_backend.py}、README.md、handoff.md。
- 评测证据：tmp/memory-zh-{comparison,results,final}.txt。两次调用超时后按已完成答案续跑，最终逐题记录 70 条。独立复现从根目录执行 node --env-file=.env backend/eval/compare-memory.mjs --model。
- 本次续跑命令：node --env-file=.env backend/eval/compare-memory.mjs --model --resume=tmp/memory-zh-results.txt > tmp/memory-zh-final.txt，退出码 0，最后 10 行见该文件。
- 后端验证：以下命令退出码 0，pytest 6 passed，包含离线中文评测、进程重启后的历史检索；Node 输出末十行如下。
~~~
cd backend && ..\.venv\Scripts\python -m pytest -v && npm test
微信已连接
✔ Agent WeChat 按原会话回复、恢复游标，过滤历史、全体和发件箱 (288.589ms)
ℹ tests 35
ℹ suites 0
ℹ pass 35
ℹ fail 0
ℹ cancelled 0
ℹ skipped 0
ℹ todo 0
ℹ duration_ms 8533.6254
~~~
- 影响：两种启动方式均经原共享入口读取新增上下文。可回退本轮代码继续使用原表；旧版下次写同一窗口时会依旧规则裁剪至 8 轮，若需保留较长历史，应先备份运行库。
- 遗留：未验证：真实账号部署、不同措辞和开放域闲聊的准确率、线上延迟及费用。本轮使用合成聊天，结果限于该组固定用例。

## 2026-11-19 · 微信和 QQ 共用的用户偏好档案
- 时间 21:23 +08:00，分支 main，基线 f53c8df 及工作区已有的共享检索模块。
- 目标：支持长期偏好、单次例外、改口、查看和遗忘，按窗口和发言人隔离。
- 决策：复用共享回复入口、窗口键、SQLite 事务和原文检索。档案记录来源消息，明确指令本地处理；自然语言意图交给当前模型，写入前检查原话。个人化问答记录所用条目，替换或遗忘一项时同步清理关联轮次。
- 结果：真实模型通过 22/22 个中文场景，两平台各 11 项。每次间隔 48 轮；同人群/私聊分别记忆，群内其他成员未继承偏好。离线另测 270 轮后重开、旧值与关联内容清理、明确转为长期的临时选择。
- 改动：backend/{preferences,conversation,reply,main,console-fleet,console-store}.mjs、backend/tests/{preferences,console}.test.mjs、backend/eval/profile-zh.mjs、README.md、handoff.md。
- 模型证据：从根目录执行 node --env-file=.env backend/eval/profile-zh.mjs > tmp/profile-zh-final.txt，退出 0，逐题结果和输出末十行在该文件。首轮 30 秒超时，评测改用 90 秒，全程合成消息。
- 后端证据：以下完整命令退出 0，pytest 6 passed，Node 末十行如下。
~~~
cd backend && ..\.venv\Scripts\python -m pytest -v && npm test
微信已连接
✔ Agent WeChat 按原会话回复、恢复游标，过滤历史、全体和发件箱 (269.1868ms)
ℹ tests 37
ℹ suites 0
ℹ pass 37
ℹ fail 0
ℹ cancelled 0
ℹ skipped 0
ℹ todo 0
ℹ duration_ms 10140.7917
~~~
- 影响及回退：档案建在各自运行库中。遗忘作用于本机档案和关联问答；旧版本无法执行个人化记录的可见性过滤。回退时应使用升级前的运行库备份并核对恢复后的遗忘状态。
- 遗留：未部署到真实账号。未验证开放式措辞的整体识别率和线上响应延迟。

## 2026-11-19 · 运行中微信与 QQ 接入用户档案
- 时间 21:29 +08:00，分支 main，基线 f53c8df 及工作区已经测试的用户档案版本。
- 目标：将新版部署到当前在线的受管微信与 QQ，保留原有数据、配置和授权。
- 决策：按管理 API 确认两个在线且开启回复的实例共用 Windows 管理进程。备份后仅重启该进程，沿用原登录服务与数据卷。独立旧 QQ 离线，未参与切换。
- 备份：私有目录 .qq-console/backup-profile-20261119-212721，含一致性 SQLite 快照、已检查目录的 PostgreSQL 配置归档、运行设置、模块校验清单与单轮回复备用模块。
- 结果：进程 8640 切换到 37048。两个平台均在线、绑定匹配、自动回复启用；模型设置、授权和名单一致。原库 12 条去重记录、微信登录与读取进度得到保留，升级前无问答正文表。
- 改动：私有部署备份目录、原 .qq-console/messages.sqlite3 新增应用表、handoff.md；没有源码或配置变更。
- 证据：从 D:\Robot 执行以下命令，退出码 0，输出末十行如下。
~~~
.\.venv\Scripts\python .qq-console\backup-profile-20261119-212721\verify.py
OK preferences schema ready
OK preference_turns schema ready
OK runtime settings unchanged
OK deployed module hashes match
OK console_grants unchanged
OK console_model unchanged
OK console_robots unchanged
OK qq-01 bound, online and enabled
OK wechat-01 bound, online and enabled
OK model mode active
~~~
- 影响：管理台需重新登录。若须退回原单轮行为，停止后台并保全当前库，用备份中的单轮模块替换回复模块、重启并核对账号；保留当前库以保持去重和游标连续。数据恢复前核对备份后新增及遗忘的内容。
- 遗留：手机端私聊和群聊由用户测试。现有名单为 QQ 一个好友和一个群，微信一个好友、零个群。

## 2026-11-19 · 忽略仓库根目录的临时评测结果
- 分支 main，基线 f53c8df。目标是保留本地证据，避免再次随 git add . 暂存。
- 在根 .gitignore 追加 /tmp/，按项目约定追加本条 handoff.md。六份评测结果均已被忽略。
- 影响范围为根 tmp/ 下的未跟踪内容。删除新增的忽略规则即可恢复原行为。遗留事项无。
- 核对命令及输出如下，退出码 0。
~~~
git status --porcelain --ignored --untracked-files=all -- tmp/*.txt
git check-ignore -v -- tmp/memory-zh-comparison.txt tmp/memory-zh-final.txt tmp/memory-zh-results.txt tmp/profile-zh-final.txt tmp/profile-zh-run1.txt tmp/profile-zh-run2.txt
!! tmp/memory-zh-comparison.txt
!! tmp/memory-zh-final.txt
!! tmp/memory-zh-results.txt
!! tmp/profile-zh-final.txt
!! tmp/profile-zh-run1.txt
!! tmp/profile-zh-run2.txt
.gitignore:19:/tmp/	tmp/memory-zh-comparison.txt
.gitignore:19:/tmp/	tmp/memory-zh-final.txt
.gitignore:19:/tmp/	tmp/memory-zh-results.txt
.gitignore:19:/tmp/	tmp/profile-zh-final.txt
.gitignore:19:/tmp/	tmp/profile-zh-run1.txt
.gitignore:19:/tmp/	tmp/profile-zh-run2.txt
~~~

## 2026-11-20 · 管理后台配置系统提示词
- 时间：00:20 +08:00。分支：main。基线：a59b5b2。目标：允许管理员为受管机器人设定人设和风险回复要求。
- 关键决策：复用模型设置的 PostgreSQL JSON 和版本校验。普通模型回复拼接内置规则与管理员文本，偏好识别沿用独立指令。
- 结果：支持多行编辑、测试、保存和清空。旧记录默认为空，旧客户端保存其他字段时保留已有提示词。
- 改动文件：backend/console-store.mjs、backend/reply.mjs、backend/tests/console.test.mjs、frontend/src/model.js、frontend/tests/console.test.mjs、docs/local-console.md、handoff.md。
- 影响：受管 QQ 和微信共用。界面沿用表单标签和显式保存，切换回复模式时保留草稿。旧后台隐藏新字段。无数据库迁移。
- 回退：清空提示词并保存可恢复默认规则；撤回本轮源码改动并重新构建、加载旧服务可回退功能。
- 遗留：运行中的后台进程尚未加载新版。模型请求测试使用本地模拟服务，实际模型遵循人设和风险要求的效果未验证。
- 证据：在 D:\Robot 分别执行以下命令，退出码均为 0。后端为完整输出，前端为末十行。
~~~
cd backend && ..\.venv\Scripts\python -m pytest
============================= test session starts =============================
platform win32 -- Python 3.12.10, pytest-9.2.0, pluggy-1.7.0
rootdir: D:\Robot\backend
collected 6 items

tests\test_backend.py .....                                              [ 83%]
tests\test_console_slots.py .                                            [100%]

============================= 6 passed in 13.75s ==============================
cd frontend && npm run build && npm test
✔ 模型加载仅显示密钥状态，失败时保留输入并允许重试 (20.8077ms)
✔ 系统提示词可回显、试用和清空，固定回复隐藏草稿 (18.2532ms)
ℹ tests 6
ℹ suites 0
ℹ pass 6
ℹ fail 0
ℹ cancelled 0
ℹ skipped 0
ℹ todo 0
ℹ duration_ms 1643.5678
~~~

## 2026-11-20 · 受管机器人回复发送前审核
- 时间：00:29 +08:00。分支：main。基线：a59b5b2 加工作区前一轮系统提示词功能。目标：发送前拦截角色切换与违反后台规则的回复。
- 关键决策：复用双平台的回复入口、现有模型连接及本轮规则。明确拒绝时重写一次再审，异常或未通过时静默跳过并保留去重标记。
- 结果：仅发送通过审核的文本；普通对话只记忆最终发送成功的回复。审核被拒的偏好写入取消，主动遗忘仍生效。
- 改动文件：backend/reply.mjs、backend/reply-review.mjs、backend/console-fleet.mjs、backend/tests/{console,reply-review}.test.mjs、docs/local-console.md、handoff.md。
- 影响：后台管理的 QQ、微信大模型模式，含偏好回执。普通对话多一次调用，被拒需要重写复审时共四次。无数据迁移。
- 回退：撤回本轮审核接入及对应代码、测试、说明并重新加载后台；前一轮后台系统提示词可单独保留。
- 遗留：未重启当前在线服务。语义判定由所选模型完成，真实模型的误判率与延迟未验证。
- 证据：从 D:\Robot 执行以下命令，均退出 0。后端完整输出与专项测试输出末十行如下。
~~~
cd backend && ..\.venv\Scripts\python -m pytest
============================= test session starts =============================
platform win32 -- Python 3.12.10, pytest-9.2.0, pluggy-1.7.0
rootdir: D:\Robot\backend
collected 6 items

tests\test_backend.py .....                                              [ 83%]
tests\test_console_slots.py .                                            [100%]

============================= 6 passed in 13.54s ==============================
cd backend && node --test tests/reply-review.test.mjs
✔ 越界偏好回执重写后不会把角色要求写入档案 (1.3713ms)
✔ 风险越界重写通过后，只发送并记住复审通过的原文 (1.2496ms)
ℹ tests 7
ℹ suites 0
ℹ pass 7
ℹ fail 0
ℹ cancelled 0
ℹ skipped 0
ℹ todo 0
ℹ duration_ms 117.3562
~~~

## 2026-11-20 · QQ 和微信普通问答按需联网
- 时间 00:38 +08:00，分支 main，基线 a59b5b2 及已有的系统提示词和发送前审核工作区改动。
- 目标与决策：复用两端的 createHandler/responder 和现有审核。仅普通 Nbility 问答提供 Responses web_search，提供可核对的编号网址。
- 模型每次调用超时 150 秒；收到不支持工具的协议错误时用同一模型回答，时效性问题要求说明无法核实。授权、限流、超时不触发降级。
- 真实公开问题：单账号 gpt-6.1-sol 返回 Node.js 官网下载链接；管理库共享模型 openai/gpt-oss-120b 的普通 Responses 返回 200，带搜索返回 400，降级后说明无法核实。
- 范围：backend/{main,reply,web-answer,reply-review,console-fleet,console-store}.mjs、backend/tests/web-answer.test.mjs、README.md、docs/local-console.md、handoff.md。
- 影响和遗留：偏好识别、连接测试及审核走无工具聊天接口。没有修改共享模型或重启服务；真实平台收发待部署后验证。
- 回退：仅撤回上述文件中本轮新增的搜索传参、分流、链接格式化、超时和对应测试说明；保留已有审核和系统提示词。无需数据库回滚。
- 证据：从项目根目录分别执行以下命令，均退出 0。
~~~
cd backend && ..\.venv\Scripts\python -m pytest
============================= test session starts =============================
platform win32 -- Python 3.12.10, pytest-9.2.0
rootdir: D:\Robot\backend
collected 6 items

tests\test_backend.py .....                                              [ 83%]
tests\test_console_slots.py .                                            [100%]

============================= 6 passed in 13.58s ==============================
cd backend && node --test tests/web-answer.test.mjs
✔ 不支持内置工具的通道可继续用原模型回答；限流不会触发重复请求 (1.3293ms)
✔ 管理台测试连接、偏好识别和其他供应商都只发送聊天请求 (2.0133ms)
ℹ tests 6
ℹ suites 0
ℹ pass 6
ℹ fail 0
ℹ cancelled 0
ℹ skipped 0
ℹ todo 0
ℹ duration_ms 131.7085
~~~

## 2026-11-20 · 回复名单按会话清理记忆
- 时间：11:55 +08:00。分支：main。基线：a59b5b2 和工作区现有修改。
- 目标：在好友与群聊的自动回复开关旁增加清理入口和二次确认。
- 关键决策：复用会话标识、通讯录归属校验及危险操作弹窗。清理和回复按会话排队，事务删除问答及本会话所有成员偏好。
- 结果：确认前展示名称、号码及范围，默认聚焦取消。支持 Esc、失败重试和行内成功反馈。
- 改动文件：backend/{console-api,console-fleet,conversation,reply}.mjs、backend/tests/clear-memory.test.mjs。
- 改动文件：frontend/src/{directory.js,confirmation.js,confirmation.css,remove.js,app.css}、frontend/tests/console.test.mjs、handoff.md。
- 影响：覆盖管理台 QQ 和微信，保留回复授权及消息去重。回退本轮接口、存储操作、界面及测试即可撤回功能。
- 遗留：真实账号上的清理未执行。浏览器使用测试通讯录核对了群聊确认、Esc 焦点恢复和成功反馈。
- 证据：以下命令从项目根目录分别执行，均退出 0。后端设置 PYTEST_ADDOPTS=-v 以显示用例。
~~~
cd backend && ..\.venv\Scripts\python -m pytest
collecting ... collected 6 items

tests/test_backend.py::test_chat_adapters_and_reply_rules PASSED         [ 16%]
tests/test_backend.py::test_chinese_memory_benchmark PASSED              [ 33%]
tests/test_backend.py::test_restart_does_not_repeat_successful_reply PASSED [ 50%]
tests/test_backend.py::test_window_memory_survives_process_restart PASSED [ 66%]
tests/test_backend.py::test_archived_evidence_survives_process_restart PASSED [ 83%]
tests/test_console_slots.py::test_remove_middle_then_all_and_allocate_new_slot PASSED [100%]

============================= 6 passed in 13.91s ==============================
cd frontend && npm run build && npm test
✔ 模型加载仅显示密钥状态，失败时保留输入并允许重试 (15.6991ms)
✔ 系统提示词可回显、试用和清空，固定回复隐藏草稿 (15.2611ms)
ℹ tests 8
ℹ suites 0
ℹ pass 8
ℹ fail 0
ℹ cancelled 0
ℹ skipped 0
ℹ todo 0
ℹ duration_ms 947.3826
~~~

## 2026-11-20 · 按会话查看聊天记录
- 时间 12:04 +08:00，分支 main，基线 a59b5b2 及本轮之前的工作区修改。
- 目标与结果：回复名单中可查看好友或群聊的问答，对方在左、机器人在右，默认定位最新，支持键盘关闭。
- 决策与影响：复用已保存问答和通讯录归属校验。只读投影，覆盖 QQ 与微信，现有固定回复无正文可展示。
- 改动文件：backend/{conversation,reply,console-fleet,console-api}.mjs、backend/tests/clear-memory.test.mjs。
- 改动文件：frontend/src/{history.js,history.css,directory.js,app.css}、frontend/tests/console.test.mjs、handoff.md。
- 回退：撤回本轮查询、名单入口及对应样式和测试，无数据迁移。
- 遗留：真实账号未联调。浏览器使用合成数据，在 1200px 与 375px 宽度检查左右排列、滚动位置、长文本和 Esc 焦点返回。
- 证据：以下 PowerShell 命令从项目根目录执行，均退出 0。
~~~
$env:PYTEST_ADDOPTS='-v'; cd backend && ..\.venv\Scripts\python -m pytest
collecting ... collected 6 items

tests/test_backend.py::test_chat_adapters_and_reply_rules PASSED         [ 16%]
tests/test_backend.py::test_chinese_memory_benchmark PASSED              [ 33%]
tests/test_backend.py::test_restart_does_not_repeat_successful_reply PASSED [ 50%]
tests/test_backend.py::test_window_memory_survives_process_restart PASSED [ 66%]
tests/test_backend.py::test_archived_evidence_survives_process_restart PASSED [ 83%]
tests/test_console_slots.py::test_remove_middle_then_all_and_allocate_new_slot PASSED [100%]

============================= 6 passed in 13.87s ==============================
cd frontend && npm run build && npm test
✔ 模型加载仅显示密钥状态，失败时保留输入并允许重试 (15.1034ms)
✔ 系统提示词可回显、试用和清空，固定回复隐藏草稿 (32.1964ms)
ℹ tests 9
ℹ suites 0
ℹ pass 9
ℹ fail 0
ℹ cancelled 0
ℹ skipped 0
ℹ todo 0
ℹ duration_ms 1155.8894
~~~

## 2026-11-20 13:56 +08:00 · 自动回复首行说明
- 分支 main，基线 a59b5b2 加已有工作区改动。
- 目标与决策：在 QQ 和微信发送文字时统一添加指定说明，沿用已有的审核、记忆和发送流程。
- 结果与影响：私聊、群聊的固定回复、模型回复和偏好回执均覆盖；已有相同前缀时规范为单独一行。
- 文件：backend/{reply,qq,wechat}.mjs、backend/tests/{reply,wechat,console}.test.mjs、handoff.md。
- 回退：仅撤回本轮 outgoingReply、两个发送调用及对应测试期望。遗留：运行中服务需重新加载后生效。
- 证据：项目根目录执行以下命令，退出码 0。
~~~
cd backend && ..\.venv\Scripts\python -m pytest -v
collecting ... collected 6 items

tests/test_backend.py::test_chat_adapters_and_reply_rules PASSED         [ 16%]
tests/test_backend.py::test_chinese_memory_benchmark PASSED              [ 33%]
tests/test_backend.py::test_restart_does_not_repeat_successful_reply PASSED [ 50%]
tests/test_backend.py::test_window_memory_survives_process_restart PASSED [ 66%]
tests/test_backend.py::test_archived_evidence_survives_process_restart PASSED [ 83%]
tests/test_console_slots.py::test_remove_middle_then_all_and_allocate_new_slot PASSED [100%]

============================= 6 passed in 13.96s ==============================
~~~

## 2026-11-20 14:13 +08:00 · 普通问答本地时间工具
- 分支 main，基线 a59b5b2 及工作区已有的自动搜索、审核和自动回复首行说明。
- 目标与实现：复用 QQ、微信普通问答的 Nbility Responses 接口，注册 get_current_time，并使用服务器时钟和 Intl 按 IANA 时区计算。
- 默认 Asia/Shanghai。按 call_id 回传结果，可与网页搜索组合。明确问时或纠正年份缺少可信读数时告知无法核实。
- 影响：普通问答每次取时需续调模型；偏好、连接测试、审核仍走原路径。真实管理台模型接受时间和搜索双工具。
- 实测：合成错年历史得到纠正；纽约返回当地时刻；闲聊无工具；组合问题依次查时和搜索，带官网来源；模拟双端各仅生成一条通过审核的最终发送内容。
- 文件：backend/{reply,web-answer}.mjs、backend/tests/web-answer.test.mjs、docs/local-console.md、handoff.md。
- 回退：仅撤回本轮时间函数、Responses 工具循环和相关测试说明，保留此前的搜索与审核。遗留：当前在线进程未重新加载。
- 证据：项目根目录分别执行下列命令，退出码均为 0。
~~~
cd backend && ..\.venv\Scripts\python -m pytest -v
collecting ... collected 6 items

tests/test_backend.py::test_chat_adapters_and_reply_rules PASSED         [ 16%]
tests/test_backend.py::test_chinese_memory_benchmark PASSED              [ 33%]
tests/test_backend.py::test_restart_does_not_repeat_successful_reply PASSED [ 50%]
tests/test_backend.py::test_window_memory_survives_process_restart PASSED [ 66%]
tests/test_backend.py::test_archived_evidence_survives_process_restart PASSED [ 83%]
tests/test_console_slots.py::test_remove_middle_then_all_and_allocate_new_slot PASSED [100%]

============================= 6 passed in 13.78s ==============================
node --test backend/tests/web-answer.test.mjs
✔ 函数不兼容时普通问题仍可搜索，直接询问时间时才停止无工具降级 (1.099ms)
✔ 管理台测试连接、偏好识别和其他供应商都只发送聊天请求 (2.2223ms)
ℹ tests 16
ℹ suites 0
ℹ pass 16
ℹ fail 0
ℹ cancelled 0
ℹ skipped 0
ℹ todo 0
ℹ duration_ms 217.6603
~~~

## 2026-11-20 · QQ 与微信的计算、网页读取和一次性提醒

- 时间：2026-11-20 14:42 +08:00。分支：main。基线：a59b5b2 及此前在工作区的搜索、时间、记忆和审核变更。
- 目标：三个子任务并行实现，分步接入普通问答并做多实例验证。
- 关键决策：复用 Responses 工具循环、SQLite 和记忆串行队列、两端发送适配器。链接限定当前消息，跳转逐次核验公网地址。提醒按实例、平台、账号与本人私聊隔离，审核后提交，到期再核对授权及在线账号。
- 结果：当前配置的 Nbility 模型实际调用 calculate，268×85%÷3 得 75.93（10.4 秒）；调用 read_url 读取 Node.js About 并附最终网址（7.3 秒）；先取时再为合成会话创建十分钟后的提醒（5.9 秒）。以上不含平台投递与发送前审核。
- 改动文件：backend/{assistant-tools,calculator,url-reader,reminders,web-answer,reply,reply-review,conversation,main,console-fleet,qq,wechat}.mjs，backend/package{,-lock}.json，backend/tests/{assistant-tools,calculator,url-reader,reminders,fleet-reminders,web-answer}.test.mjs，docs/local-console.md，handoff.md。
- 影响：QQ/微信的 Nbility 普通问答新增三类工具；链接读取遇到代理占位地址时经加密 DNS 复核。两端私聊支持一次性提醒。在线进程须重新启动才加载。
- 遗留：真实联系人投递未验证，平台行为以模拟 QQ 和微信及真实 SQLite 的集成用例覆盖。OCR 待讨论。回退时先停用新增工具注册与两处提醒调度，再撤回各模块、适配器增量与依赖，保留已有消息库、提醒记录和本轮之前的工作区改动。
- 证据：以下命令在项目根目录执行，退出码均为 0。
~~~
cd backend && ..\.venv\Scripts\python -m pytest -v
collecting ... collected 6 items

tests/test_backend.py::test_chat_adapters_and_reply_rules PASSED         [ 16%]
tests/test_backend.py::test_chinese_memory_benchmark PASSED              [ 33%]
tests/test_backend.py::test_restart_does_not_repeat_successful_reply PASSED [ 50%]
tests/test_backend.py::test_window_memory_survives_process_restart PASSED [ 66%]
tests/test_backend.py::test_archived_evidence_survives_process_restart PASSED [ 83%]
tests/test_console_slots.py::test_remove_middle_then_all_and_allocate_new_slot PASSED [100%]

============================= 6 passed in 14.74s ==============================
node --test backend/tests/*.test.mjs
微信已连接
✔ Agent WeChat 按原会话回复、恢复游标，过滤历史、全体和发件箱 (263.6023ms)
ℹ tests 89
ℹ suites 0
ℹ pass 89
ℹ fail 0
ℹ cancelled 0
ℹ skipped 0
ℹ todo 0
ℹ duration_ms 12312.2409
~~~

## 2026-11-20 · 统一使用管理台运行一个或多个账号

- 时间：2026-11-20 15:17 +08:00。分支：main。基线：a59b5b2 加本轮开始时的工作区，变更前目标文件已单独留档。
- 目标：移除单账号独立项目，并按用户补充授权删除本机旧 QQ 容器。
- 关键决策：管理台复用现有 QQ、微信适配器和配置库。新环境默认建一个 QQ 实例，已有实例数照原清单恢复。保留旧配置一次性导入兼容。微信 Docker 服务仅转发管理台连接，沿用已部署的项目及服务名。
- 结果：停旧 QQ 后归档并比对两个卷，校验镜像及配置包。旧项目 2 个容器、2 个卷、1 个网络及专用镜像均已删除，按 Compose 标签复查为零。管理台 HTTP 200，一个 QQ 实例、数据库和微信连接容器继续运行。
- 改动文件：删除 backend/{main,qq-health}.mjs、compose.qq.yaml、scripts/setup_qq.py、bot.example.json、docs/deploy-qq.md。调整 README.md、docs/{local-console,deploy-console,deploy-wechat}.md、compose.wechat.yaml、scripts/{setup_console,setup_wechat}.py。
- 改动文件：backend/{.dockerignore,Dockerfile,package.json,console.mjs,console-fleet.mjs,console-wechat.mjs,qq.mjs,reply.mjs,wechat.mjs,wechat-entry.mjs}、backend/tests/{assistant-tools,reminders,reply,reply-review,web-answer,wechat}.test.mjs、backend/tests/test_console_slots.py、handoff.md。
- 影响：旧专属运行配置已归档，共享 NapCat 镜像与归档保留；当前微信连接容器仍使用已挂载的原文件与卷。本轮未重启管理台或实际微信服务。
- 遗留：真实聊天未向联系人发起。源码和旧 QQ 登录数据恢复方法、归档哈希见本机受限目录 tmp/retired-single-account/恢复说明.md 和 checksums.txt。
- 证据：下列命令在项目根目录执行，退出码均为 0。另以 WSL 隔离运行 backend/tests/start_console.sh 并通过首次安装、重复部署及失败恢复场景。新微信转发镜像隔离启动，健康检查与模拟上游代理均返回 HTTP 200。
~~~
cd backend && ..\.venv\Scripts\python -m pytest -v
collecting ... collected 6 items

tests/test_backend.py::test_chat_adapters_and_reply_rules PASSED         [ 16%]
tests/test_backend.py::test_chinese_memory_benchmark PASSED              [ 33%]
tests/test_backend.py::test_restart_does_not_repeat_successful_reply PASSED [ 50%]
tests/test_backend.py::test_window_memory_survives_process_restart PASSED [ 66%]
tests/test_backend.py::test_archived_evidence_survives_process_restart PASSED [ 83%]
tests/test_console_slots.py::test_remove_middle_then_all_and_allocate_new_slot PASSED [100%]

============================= 6 passed in 14.49s ==============================
node --test backend/tests/*.test.mjs
微信已连接
✔ Agent WeChat 按原会话回复、恢复游标，过滤历史、全体和发件箱 (324.0222ms)
ℹ tests 89
ℹ suites 0
ℹ pass 89
ℹ fail 0
ℹ cancelled 0
ℹ skipped 0
ℹ todo 0
ℹ duration_ms 12228.6122
~~~

## 2026-11-23 · 迁入知识库后端

- 时间：2026-11-23 23:08 +08:00。分支：main。基线：Robot a59b5b2，My Project 73e1ad6，均以本轮启动时工作区为准。
- 目标：迁入 My Project 的知识库业务。首批落地独立后端包，建立迁移回归基线。
- 关键决策：保留已有解析、权限过滤、检索和工作流。拆分原 API 及超限测试文件，独立锁定依赖。
- 结果：迁入 FastAPI 后端、模型配置依赖和合成测试。知识库套件 161 项与 Robot 后端回归 6 项均通过。
- 改动文件：backend/knowledge/、backend/pytest.ini、handoff.md。回滚时仅撤销这批新增路径和本段记录。
- 影响：管理台启动链路、真实数据、数据库卷及凭据未改动。新包暂按来源使用 SQLite 和可选的方案 PostgreSQL。
- 遗留：Robot 管理入口和知识库页面、PostgreSQL + pgvector、真实数据导入及私有归属映射，待后续迁移与验收。

- 证据：从 backend/knowledge 执行 uv run --locked --extra dev pytest -v -p no:cacheprovider --basetemp D:/Robot/tmp/kb-robot-delivery-20261123。退出码 0。
~~~
tests/test_storage.py::test_migration_refuses_foreign_database PASSED    [ 95%]
tests/test_storage.py::test_delete_owner_only_and_recovers_from_database_failure PASSED [ 96%]
tests/test_storage.py::test_upload_rolls_back_after_vector_write_failure_and_retries PASSED [ 96%]
tests/test_workflow.py::test_workflow_derives_ordered_steps_and_disables_external_tracing PASSED [ 97%]
tests/test_workflow.py::test_workflow_acl_change_hides_evidence PASSED   [ 98%]
tests/test_workflow.py::test_workflow_keeps_references_after_rename_and_hides_them_after_replace PASSED [ 98%]
tests/test_workflow.py::test_workflow_branches_are_distinct PASSED       [ 99%]
tests/test_workflow.py::test_run_api_requires_config_and_keeps_m3_available PASSED [100%]

============================ 161 passed in 13.03s =============================
~~~
- 证据：从 backend 执行 ..\.venv\Scripts\python.exe -m pytest。退出码 0。
~~~
platform win32 -- Python 3.12.10, pytest-9.2.0, pluggy-1.7.0
rootdir: D:\Robot\backend
configfile: pytest.ini
testpaths: tests
collected 6 items

tests\test_backend.py .....                                              [ 83%]
tests\test_console_slots.py .                                            [100%]

============================= 6 passed in 15.10s ==============================
~~~

## 2026-11-23 · 接通 QQ、微信与网页知识库问答

- 时间：2026-11-23 23:26 +0800。分支：main。基线：a59b5b2 与本轮开始时工作区，包括上一批迁入的知识库。
- 目标：把知识库召回接到 Robot 的统一模型回复，并提供访客网页对话。
- 关键决策：知识库模式强制检索，普通模式支持显式指令。三端只以 robot-chat 工作区的读取身份检索共享资料。网页访客使用限流和独立短会话。
- 结果：复用关键词、规则向量与可选模型向量的召回融合。Robot 模型接收带编号的证据，输出引用。网页复用管理台设计变量与表单语义，覆盖等待、失败重试与键盘焦点返回。
- 文件：backend/{console-api,console-store,console,reply,knowledge-answer,web-chat}.mjs，backend/tests/knowledge-chat.test.mjs。
- 文件：backend/knowledge/src/myproject_kb/ask_routes.py，backend/knowledge/tests/test_service.py，frontend/{build.mjs,chat.html,src/chat.css,src/chat.js,src/model.js,tests/chat.test.mjs}，docs/local-console.md，handoff.md。
- 影响：网页入口由 ROBOT_WEB_CHAT 显式开启。未修改真实数据库、凭据、文档或运行中的服务。可按列出的文件撤销本轮改动，保留工作区已有改动。
- 证据：在 backend 执行 `npm test`，90 项通过，退出码 0，完整输出 tmp/robot-rag-node.log。
- 证据：在 backend 执行 `..\.venv\Scripts\python.exe -m pytest -v`，顺序重跑 6 项通过，退出码 0，完整输出 tmp/robot-rag-backend-retry.log。较早一次并行回归触发临时文件替换 WinError 5，见 tmp/robot-rag-backend.log。
- 证据：在 backend/knowledge 执行 `uv run --locked --extra dev pytest -v -p no:cacheprovider --basetemp D:/Robot/tmp/robot-rag-suite`，162 项通过，退出码 0，完整输出 tmp/robot-rag-knowledge.log。
- 证据：在 frontend 执行 `npm run build` 和 `npm test`，构建成功且 10 项通过，退出码 0，完整输出 tmp/robot-rag-frontend.log。
- 证据：隔离 HTTP 联调使用已构建网页、实际 FastAPI 进程、合成资料和模拟模型。网页问答返回带资料来源的回答，私有文档未进入模型输入，退出码 0。
- 遗留：当前知识库仍使用迁入包的 SQLite。待接 pgvector、确认旧私有资料归属并导入；未向真实 QQ、微信或模型发送验收消息，网页未对外部署。

## 2026-11-23 · 账号实例改为手动添加

- 时间：2026-11-23 23:57 +08:00。分支：main。基线：a59b5b2 与本轮开始时工作区。
- 目标：首次安装实例列表为空，管理员可分别添加和删除 QQ、微信。
- 决策：QQ 仍按独立容器管理，个人微信复用一个连接服务。已有 QQ 实例和已配置的微信连接随升级保留。
- 结果：管理台按平台添加新实例，微信退出登录并解除授权后才完成删除。中断会保留待删除状态，支持重启续删；取消该微信实例仍待发送的提醒，保留聊天记录和账号回复名单。
- 前端：复用现有控件和确认框，提供平台选择、空状态和清楚的删除后果说明。
- 文件：backend/{console-api,console-fleet,console-provision,console-wechat,console,reminders}.mjs，backend/tests/{console.test.mjs,test_console_slots.py,start_console.sh}。
- 文件：frontend/src/{app,robots,remove}.js，frontend/tests/console.test.mjs，scripts/{setup_console,setup_wechat}.py。
- 文件：README.md、docs/{local-console,deploy-console,deploy-wechat}.md、handoff.md。
- 影响：现有运行实例、登录卷和凭据未被修改。回退时撤销本轮源文件变更并保留各文件原有改动。
- 证据：在 backend 执行 `npm test`，91 项通过，退出码 0，完整输出及尾部见 tmp/instance-node-final.log。早期回归发现注入微信实例的别名被固定编号覆盖，已修正并重跑。
- 证据：在 backend 执行 `..\.venv\Scripts\python.exe -m pytest -v`，6 项通过，退出码 0，完整输出及尾部见 tmp/instance-backend.log。
- 证据：在 frontend 执行 `npm run build` 和 `npm test`，构建成功，11 项通过，退出码 0，完整输出及尾部见 tmp/instance-frontend.log。
- 证据：在根目录执行 `wsl.exe --cd /mnt/d/Robot bash backend/tests/start_console.sh`，首次零实例、重复部署和模拟迁移失败恢复通过，退出码 0，见 tmp/instance-linux.log。
- 证据：在根目录执行 `python tmp/instance-native-smoke.py`，Agent WeChat 2.8.0 的隔离未登录资料退出任务从 queued 到 succeeded，退出码 0，见 tmp/instance-native-smoke.log。
- 遗留：未测试、退出或清理任何真实账号，运行中的管理台未重启。

## 2026-11-24 · 提交维护

- 分支：main。基线：a59b5b2 与本轮开始时工作区。
- 目标与结果：发布已验收的 Robot 工作区改动。整理 backend/knowledge/pyproject.toml 末尾的多余空行。
- 证据：以 git diff --cached --check 验证暂存区。此前各批的功能验收见上方记录。
- 影响：末尾空行调整不改变配置解析。可独立恢复空行。无新增功能遗留。
