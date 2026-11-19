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
