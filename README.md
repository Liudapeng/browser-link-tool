# Browser Link Tool

浏览器 MCP 控制桥:让 AI 助手(Claude Code / Antigravity / Cursor 等)通过 MCP 协议远程操控你浏览器里已打开的网页,作用于全站 `<all_urls>`。

两个核心场景:

- **前端页面开发与效果调试** —— AI 改完代码后,在你眼前那个开着 HMR 的标签页里自己测交互、读控制台报错、抓接口请求、截图确认渲染,**自测通过才交卷**。调试状态(已登录账号/已点开的弹窗/Mock 数据)完整保留,这是独立无头浏览器做不到的。见 [前端页面开发与效果调试](#前端页面开发与效果调试高频主场景)。
- **在 Arthas Web 控制台上敲命令诊断线上 Java 应用** —— AI 自己生成命令、投递执行、采集纯文本结果回传,免去人工在终端和对话间来回拷贝。

因为扩展跑在你自己的浏览器里,**天然复用当前登录态**——内网系统不用重新认证。

> MCP Server 已发布到 npm([`browser-link-tool`](https://www.npmjs.com/package/browser-link-tool)),`npx -y browser-link-tool` 即可拉起,无需克隆仓库(仍需手动加载 Chrome 扩展,见下)。

---

## 目录结构

本工具由三个构件组成,分目录存放、各装到各自宿主,目录名即角色:

| 目录 | 构件 | 作用 | 装到哪(宿主) | 由谁 / 如何加载 |
|---|---|---|---|---|
| `extension/` | Chrome 扩展(MV3) | 在浏览器里实际执行注入、抓页面、连 bridge | 浏览器(Chrome / Edge) | 手动:`chrome://extensions` → 开发者模式 →「加载已解压的扩展程序」选**此目录**;常驻后台 service worker |
| `mcp-bridge/` | MCP 桥(Node 进程) | 向 AI 暴露 MCP 工具,HTTP↔WebSocket 转发给扩展 | 装了 Node ≥ 18 的机器 | AI Agent 按其 MCP 配置以 **stdio 拉起** `mcp-server-bridge.mjs`(会话启动时)作轻量 client;client 按需拉起全机唯一的常驻 daemon 占 48765/48766 |
| `skill/` | Skill 说明 | 告诉 Agent 何时用、怎么用、线上安全准则 | AI Agent 的 skills 目录 | 把 `skill/browser-link-tool/` **整个目录**复制到 `~/.claude/skills/`、`~/.codex/skills/` 等(skills 约定每个 skill 一个同名文件夹);也提供 `browser-link-tool.zip` 便于分发 |

```
browser-link-tool/
├── extension/                    # Chrome 扩展(加载此目录)
│   ├── manifest.json  background.js  arthas-ws-hook.js
│   ├── popup.html/.css/.js
│   └── icons/
├── mcp-bridge/                   # MCP 桥 + Node 依赖
│   ├── mcp-server-bridge.mjs
│   ├── README.md                 # npm 包内说明(发布用)
│   ├── package.json  package-lock.json
│   └── node_modules/
├── skill/                        # Skill 分发
│   ├── browser-link-tool/        # skill 目录(整个拷到 Agent skills 目录)
│   │   └── SKILL.md
│   └── browser-link-tool.zip     # 打包分发副本
├── install.sh                    # 一键安装(唯一入口)
├── scripts/                      # 维护脚本
│   ├── bump-version.sh           # 版本同步:一键改写 bridge/扩展/skill 三处版本(--check 只校验)
│   ├── sync-skills-local.sh      # 把 SKILL.md 铺到本机各客户端 skills 目录
│   └── sync-to-github.sh         # 推送到 GitHub 独立镜像仓(本地私有,不入库)
├── SHARING.md                    # 分享/介绍文档
└── README.md
```

---

## 快速开始

### 1. 安装

本工具三部分要各就各位:**① MCP Server**(AI Agent 侧)、**② Chrome 扩展**(浏览器侧,实际执行操作)、**③ Skill**(可选,让 Agent 知道怎么用)。① 已发布到 npm,推荐用 `npx` 零克隆安装。

> **⚠️ 分发渠道先对齐版本**:npm 上的 `latest` 与 GitHub 镜像的扩展可能落后于当前源码(如源码 v1.8.0 而 npm/镜像仍是 v1.7.1)。让同事安装前二选一:
> - **发源码(最稳)**:把同一份 `extension/`、`mcp-bridge/`、`skill/`、`install.sh` **以及 `scripts/bump-version.sh`、`scripts/sync-skills-local.sh`** 一起打包发出(保留脚本的可执行权限,如 `chmod +x install.sh scripts/*.sh`),走方式 B / C,三端天然同代;缺了 `scripts/` 这两个脚本,安装仍会显示「安装完成」,但版本校验会被跳过、Skill 也不会被安装。
> - **走 npx**:先把 npm 包发布与扩展镜像同步到当前版本,再让同事按方式 A 安装。
> 装完核对三端版本一致(按渠道选命令,测到的才是各自装的版本):收到源码包 / 仓库内运行 `node mcp-bridge/mcp-server-bridge.mjs status`;走 npm 安装的运行 `npx -y browser-link-tool status`。不一致时工具能跑但会带 `⚠️ 版本不一致` 告警。

#### 方式 A · npx(推荐,已发布到 npm)

无需克隆仓库、无需绝对路径。需 **Node ≥ 18**(MCP SDK 要求)。照你实际装的 Agent 择一,不必三个都做:

- **Claude Code**:`claude mcp add browser-link-tool -s user -- npx -y browser-link-tool`
  - `-s user` 写入 `~/.claude.json`、**所有项目**可用;省略则默认只当前项目,换目录会"工具消失"。
- **Codex**:`codex mcp add browser-link-tool -- npx -y browser-link-tool`(写入 `~/.codex/config.toml`,默认全局)。
- **Cursor / Cline / Windsurf 等粘 JSON 的客户端**(配置文件位置各家不同,以其文档为准):

  ```json
  {
    "mcpServers": {
      "browser-link-tool": {
        "command": "npx",
        "args": ["-y", "browser-link-tool"]
      }
    }
  }
  ```

> **Skill(可选,不装也能用)**:只是让 Agent「知道何时该用这套工具」。需要的话把仓库 `skill/browser-link-tool/` 整个目录拷到 skills 目录(Claude Code:`~/.claude/skills/`;Codex:`~/.agents/skills/`(新版也读 `~/.codex/skills/`,两处只放一份,否则 / 列表重复));目录拿不准就跳过。

> **⚠️ Node 版本可自定义(卡在「正在启动…」多半是这个原因)**:MCP 客户端会用它自己 PATH 里的 `node`/`npx`。若那个 node < 18,`npx` 会因 `engines` 不满足而装不上、命令找不到,表现为**一直卡在启动**。解决:把 `command` 换成 **node ≥18 的 npx 绝对路径**(不是裸 `npx`):
>
> ```json
> {
>   "mcpServers": {
>     "browser-link-tool": {
>       "command": "/opt/homebrew/bin/npx",
>       "args": ["-y", "browser-link-tool"]
>     }
>   }
> }
> ```
>
> 绝对路径按你的环境改:`which npx`(须对应 node ≥18);nvm 用户形如 `~/.nvm/versions/node/v20.x.x/bin/npx`。仍不行可清 npx 缓存 `rm -rf ~/.npm/_npx` 后重试,或改用方式 C(直接用 node 跑本地脚本,最不受 npx 影响)。

#### 方式 B · 克隆仓库 + 一键脚本(Claude Code / Codex)

```bash
cd browser-link-tool
./install.sh
```

脚本会:装依赖 → 检测到 `claude` / `codex` 分别注册 MCP(指向本地 `mcp-server-bridge.mjs`)→ 把 `skill/` 装到对应 skills 目录 → 打印扩展加载指引。适合想改源码 / 用本地版本的场景。

#### 方式 C · 克隆仓库 + 手动注册本地脚本

不想用 npm 版、要指向本地文件时:`cd mcp-bridge && npm install`(Node ≥ 18),拿 node 与 bridge 的**绝对路径**注册——`command` 填 node 绝对路径(勿写 `node`,避免版本不对)、`args` 填 `mcp-server-bridge.mjs` 绝对路径;Codex 用 TOML(`[mcp_servers.browser-link-tool]` + `command`/`args`)。

#### 三种方式都要:加载 Chrome 扩展

Chrome 扩展无法经 npm 分发,须从仓库获取 `extension/` 目录手动加载:`chrome://extensions`(或 `edge://extensions`)开启开发者模式 →「加载已解压的扩展程序」。

> **⚠️ 选 `extension/` 子目录,不是项目根目录**——选错会因找不到 `manifest.json` 加载失败,是最常见踩坑点。选对后点工具栏图标,面板显示「已连接」即就绪。

> **Node 版本**:Node ≥ 18 由 MCP SDK 要求,是硬门槛。

### AI Agent 自助安装(给 AI 的执行手册)

> 本节写给 AI Agent:按步骤执行即可完成安装与自检。**只有「加载 Chrome 扩展」必须由用户手动完成**,其余全部可自动。每步都有判定条件,不满足就走对应分支,不要跳过。

#### Step 0 · 环境探测(一次执行,按结果选分支)

```bash
node -p 'process.versions.node'                 # ① Node 版本
command -v claude codex 2>/dev/null             # ② 装了哪些 Agent CLI
[ -d ./extension ] && echo repo-mode || echo npx-mode   # ③ 是否在仓库内(能拿到 extension/ 与 install.sh)
```

- ① **< 18 → 不可直接装**:告知用户需先升级 Node 到 ≥ 18;若用户坚持,后续注册命令把 `npx` 换成 node ≥18 的绝对路径(`which -a npx` / nvm 目录 `~/.nvm/versions/node/v*/bin/npx` 逐个试 `-v`)。
- ② 决定注册哪家;**都识别不到**就跳到「粘 JSON 客户端」分支,让用户指明客户端配置文件位置,不要乱写。
- ③ 仓库内优先走**本地模式**(`./install.sh`,自动装依赖 + 注册 + 铺 skill);不在仓库内走 **npx 模式**。走 npx 前先确认 npm `latest` 版本与要配套的扩展版本同代(见本节上方「分发渠道先对齐版本」),否则装完会出现新桥配旧扩展。

#### Step 1 · 注册 MCP Server(幂等,先删后加)

**本地模式(仓库内)**:
```bash
./install.sh
```
脚本会自行解析 Node ≥18、`npm install`、按探测到的 Agent 注册、同步 skill,并在结尾打印「下一步」指引——**把结尾指引原样转述给用户**。

**npx 模式**:
```bash
# Claude Code(必须 -s user,否则只在当前项目生效,换目录就"工具消失")
claude mcp remove browser-link-tool -s user >/dev/null 2>&1; claude mcp add browser-link-tool -s user -- npx -y browser-link-tool

# Codex(默认全局)
codex mcp remove browser-link-tool >/dev/null 2>&1; codex mcp add browser-link-tool -- npx -y browser-link-tool
```

**粘 JSON 客户端**(Cursor / Cline / Windsurf 等,位置以各家文档为准):向用户确认配置文件路径后写入:
```json
{ "mcpServers": { "browser-link-tool": { "command": "npx", "args": ["-y", "browser-link-tool"] } } }
```
> Node < 18 时把 `command` 换成 node ≥18 的 npx 绝对路径(如 `/opt/homebrew/bin/npx`),别写裸 `npx`——MCP 客户端用它自己 PATH 里的 node,版本不对会一直卡在「正在启动…」。

**判定**:`claude mcp list` / `codex mcp list` 输出中能看到 `browser-link-tool` 即成功。

#### Step 2 · 安装 Skill(可选,仓库内才有源文件)

把仓库 `skill/browser-link-tool/` 整个目录拷到已存在的客户端 skills 目录(目录不存在就别新建,跳过即可):

| 客户端 | 目标目录 |
|---|---|
| Claude Code | `~/.claude/skills/browser-link-tool/` |
| Codex | `~/.agents/skills/browser-link-tool/`(优先);无 `~/.agents/skills` 时才用 `~/.codex/skills/`——两处只放一份,否则技能列表重复 |
| Gemini / JoyCode | `~/.gemini/skills/`、`~/.joycode/skills/`(存在才拷) |

仓库内也可直接 `bash scripts/sync-skills-local.sh` 自动铺。

#### Step 3 · 加载 Chrome 扩展(必须人工,转述给用户)

扩展无法经 npm 分发,只能用户手动加载。**向用户输出以下指引并等待其确认完成**:

1. 打开 `chrome://extensions`(或 `edge://extensions`),开启右上角「开发者模式」;
2. 点「加载已解压的扩展程序」,选中 **`extension/` 子目录**(不是项目根目录——选错会因找不到 `manifest.json` 失败,这是最常见踩坑);
3. 点工具栏 Browser Link Tool 图标,面板显示「扩展连接:已连接」。

> 仓库内扩展就在当前目录的 `extension/`;npx 模式需用户先从仓库(https://github.com/Liudapeng/browser-link-tool)拿到 `extension/` 目录。

#### Step 4 · 自检(不必等 MCP 会话重启)

用 CLI 直接探活(与 MCP 共用同一 daemon,不依赖会话):
```bash
npx -y browser-link-tool status    # 走 npm 安装用这条;源码包/仓库内用: node mcp-bridge/mcp-server-bridge.mjs status
```
- 看 `extensions[].state` 为 `ok`(或 `version-mismatch` → 提示用户去 `chrome://extensions` 点重载扩展)、`skills[].state` 为 `ok`;
- 再看 `verdict` 为「全部同代」即全链路就绪。
- 最后提醒用户:**MCP 在会话启动时加载,运行中注册的需重启当前会话**,`mcp_browser_*` 工具才会出现;重启后调一次 `mcp_browser_list_tabs` 能列出标签页即完成。

#### 禁止事项与高频坑

- **别自己重启/杀 daemon**:daemon 不存在或崩溃时 client 下次调用会自动拉起;只有 `unreachable` 且日志显示卡死才 `pkill -f browser-link-tool-daemon`,严禁 `pkill -f mcp-server-bridge`(会杀掉其他会话的 client)。
- **别在会话运行中反复改 MCP 配置**:改完需重开会话才生效。
- **扩展目录选 `extension/` 子目录**;Claude 注册**必须带 `-s user`**;`codex` 与 `~/.agents/skills` 并存时只放一份 skill。
- 升级后扩展不会跟着 npx 自动升,`status` 报 `version-mismatch` 时让用户重载扩展即可。

### 2. 自检全链路就绪

1. **扩展已连接**:点工具栏图标,面板显示「扩展连接:已连接」。Chrome / Edge / 多个 profile 可各装一份扩展同时连上(见[多浏览器](#多标签页--多会话定向))。
2. **MCP 已注册**:Claude Code 执行 `claude mcp list`、Codex 执行 `codex mcp list`,应看到 `browser-link-tool`(其他 Agent 用各自的 MCP 管理入口确认)。
3. **工具已进会话**:MCP 在会话启动时加载。**若在会话运行中才注册 MCP,需重启该会话**,`mcp_browser_*` 工具才会出现。

一句话自检:让 Agent 执行 `mcp_browser_list_tabs`,能列出标签页即全链路就绪。

> 适用于任何支持 MCP 的 AI 编码 Agent。上文以 Claude Code 为例,其他 Agent 的 MCP 注册命令与会话重启方式类推。

---

## 使用

对 Agent 说自然语言即可,它自己挑工具。

### 前端页面开发与效果调试(高频主场景)

脱离这类工具,AI 写前端只能**盲写**:你描述问题 → AI 改代码 → 你切浏览器看效果、F12 看报错 → 再截图或拷贝日志贴回去。接上之后,Agent 能形成**改代码 → 触发交互 → 看报错 → 确认渲染 → 自测通过才交卷**的自主闭环。

**为什么不直接让 AI 跑 Playwright 访问 `localhost:5173`?** 本地开发调试有三个独立方案难受的点:

| | 独立 Playwright / 无头浏览器 | 本工具(附着你眼前的 Chrome) |
|---|---|---|
| **深度调试状态** | 白板冷启动。已登录的测试账号、选好的租户、点开的第三层抽屉、Redux/Pinia 里填好的 Mock 数据,全部要重走一遍前置操作 | 操作的就是你**当前正停在那个弹窗**的标签页,状态完全保留 |
| **HMR 热更新** | 另起一个浏览器,融不进你眼前的开发主屏 | AI 改完代码,Vite / Next.js 毫秒级原地热替换,AI 立刻原地取证,**人机同屏** |
| **F12 共存** | 多数原生 CDP 工具要求独占连接,你一按 F12 连接就断 | **实测可与 DevTools 共存**(注入类工具本就不碰 CDP;`evaluate` / `press_key` 等 CDP 类工具在 F12 开启时同样正常) |

#### 最实用的 4 个功能点

**1. 自动捕获运行时报错 → `get_console`**

页面白屏、某逻辑不生效,多半是控制台报了 `Uncaught TypeError`、React Hydration mismatch、缺 `key`。不用你截图贴报错,Agent 自己调一次就拿到错误栈和行号,默默修好。

> `navigate` / `new_tab` 加载完成后(以及已绑定 tab 的手动刷新后)钩子会**自动预装**,直接触发操作再 `get_console` 读即可。仅当页面未被自动预装时,首次调用才只装捕获钩子、返回 `installed:true`(**此前的日志抓不到**),需在触发操作后**再调一次**;要复现启动期报错请先调一次装钩子,再 `navigate` / 刷新。

**2. 联调接口与 Mock 验证 → `get_network`**

点了保存没反应:到底是没发请求、参数序列化错了,还是后端 400/500?Agent `click` 提交按钮,随后 `get_network({with_body: true})` 截获刚才的 fetch/XHR 请求体与响应体,直接定位是前端传参问题还是接口契约不一致。钩子安装时机同上。

**3. 复杂动态组件的交互自测 → `outline` + `fill` + `click` + `get_element`**

写带表单校验、级联下拉、异步 Loading、折叠动画的组件时,Agent 可以在交付前自己跑一遍:

```
outline              → 拿到可交互元素清单与可用 selector(比 snapshot 省大量 context)
fill  非法邮箱       → 触发校验
click 提交
wait_for / get_element → 检查红色校验文案是否如期出现
```

**4. 视觉走样确认 → `scrolling_screenshot`**

调 Tailwind / flex 居中 / 移动端溢出时,Agent 截一屏用多模态**亲眼看**渲染结果——有没有对齐、是否撑破滚动条,再决定继续微调 CSS。

#### 推荐配合姿势

1. 本地 `npm run dev`,Chrome 开一个标签页常驻 `http://localhost:xxxx`;
2. 下需求时加一句:**「改完代码后,在当前浏览器标签页测试一下交互,看控制台有没有报错,截个图确认效果。」**

> `press_key` 走 CDP 真实键盘输入,能真正录入字符(逐字符触发搜索联想)、触发浏览器默认行为(Tab 真实移焦),合成事件做不到这两点。
>
> `hover` 只触发 JS 监听,**不触发 CSS `:hover` 伪类**——纯 CSS 实现的菜单(`.menu:hover > .panel`)展不开。这是浏览器限制:窗口无焦点时渲染引擎不更新 `:hover` 态,且 hover 态会被真实鼠标物理位置覆盖、跨调用不保持。此类菜单请改用 `evaluate` 直接改样式或读隐藏节点。

### 通用网页操作

- 「获取我当前标签页的 HTML」→ `snapshot`
- 「列出我打开的所有标签页」→ `list_tabs`
- 「点击登录按钮」→ 先 `snapshot` 定位选择器,再 `click`
- 「把搜索框填成 xxx 并回车」→ `fill` +(`evaluate` 派发回车或点提交)
- 「跳到某页等首页加载完再截图」→ `navigate` → `wait_for` → `scrolling_screenshot`
- 「读一下这个站点的 cookie / localStorage」→ `get_cookies` / `get_storage`

- 「开个新标签页跑完流程再关掉,别动我当前页」→ `new_tab` → … → `close_tab`
- 「在 iframe 里的表单填值」→ `outline` 看 iframe 列表 → `fill` / `click` 带 `frame`
- 「上传这个附件」→ `upload_file`(本机绝对路径)
- 「点删除会弹确认框」→ 先 `dialog auto_accept` 再 `click`(原生弹窗弹出后会卡死页面,必须事先设策略)
- 「拖拽排序 / 拖滑块」→ `drag`
- 「截整页长图 / 只截这个卡片」→ `scrolling_screenshot` 带 `full_page` / `selector`

典型交互范式:`list_tabs` 拿 tabId → `navigate` / `snapshot` 加载读取 → `wait_for` 等关键元素 → `click` / `fill` 交互 → `evaluate` / `snapshot` 验证。确定的多步操作可用 `batch` 一次跑完。

### 命令行直连(blt)

不经 MCP,在终端 / shell 脚本里直接调用,与 MCP 共用同一 daemon 和扩展(全局安装 `npm i -g browser-link-tool` 后有 `blt` 命令;否则 `node mcp-bridge/mcp-server-bridge.mjs <tool> ...` 或 `npx -y browser-link-tool <tool> ...`):

```bash
blt status                         # 连接与三端版本诊断
blt tabs                           # 列标签页
blt open https://example.com       # 新开 tab 并绑定
blt fill "#q" "hello"              # 必填参数可按位置给
blt click "#submit" --tabId 123
blt eval "document.title"
blt shot /tmp/a.png --full-page
blt dialog auto_accept
echo '[{"tool":"click","args":{"selector":"#a"}},{"tool":"sleep","args":{"ms":300}}]' | blt batch -
blt help fill                      # 查看某工具参数
```

- 工具名可省 `mcp_browser_` 前缀,另有别名 `eval` / `shot` / `tabs` / `open` / `close` / `goto` / `upload` / `key` / `wait` 等;参数写 `--key value` 或 `--key=value`,也可整体传一个 JSON 对象。
- tab 绑定按**当前目录**持久化(同目录多次调用操作同一 tab);需要隔离时设 `BLT_SESSION=<名字>`。`BLT_DEBUG=1` 打印内部日志。
- 成功退出码 0;工具报错 / 参数错误写 stderr、退出码 1,便于脚本判断。

### 多标签页 / 多会话定向

- **每会话自动绑定**:每个 AI 会话首次操作某标签页后,该会话就自动"记住"这个 tab——之后不带 `tabId` 的调用都只作用于它。多个会话(Claude / Gemini / Codex …)并发时各自绑各自的 tab,**不用手动指定也互不串扰**。
- **显式切换**:任何调用带 `tabId`(先 `list_tabs` 拿)或 `url_match`(URL 子串,如 `url_match: "github.com"`)即操作该 tab,并把当前会话重新绑定到它。
- **优先级**:显式 `tabId` / `url_match` > 该会话已绑定的 tab > 当前活动 tab(会话首次操作时用活动 tab 并绑定)。绑定的 tab 关闭后自动解绑。
- **多浏览器**:Chrome / Edge / 多个 profile 可同时连 daemon。`list_tabs` 列出全部浏览器的标签页(每项带 `browser` / `browserName`),所有工具可带 `browser`(id 或名称片段,如 `"edge"`)指定浏览器;不带时按 本会话上次用的 > 唯一已连 > 最近获得焦点的 浏览器。各浏览器 tabId 独立编号可能撞号,撞号时会要求补 `browser`。浏览器名可在扩展面板「本浏览器名」处改。

### 在 Arthas Web 控制台诊断 Java 应用

让 AI 远程操控已打开的 [Arthas](https://arthas.aliyun.com/) Web Console:AI 生成命令 → `arthas_exec` 投递到网页终端执行 → 自动采集纯文本回传分析。对 Agent 说「跑一下 thread / 反编译某个类 / 看 dashboard」即可。

**行为**:同步阻塞,投递后自动等命令跑完(终端输出静默且尾部出现提示符 `[arthas@pid]$`),返回本次命令的纯文本(已剥离命令回显与提示符、不含历史)。全屏刷新型命令(`dashboard` / `monitor` / `watch -n`)会被**自动识别** → 自动 Ctrl+C 中断 → 返回最后一帧快照,调用方无需关心。原理见下文 [实现原理](#实现原理)。

**前提**:目标 Arthas tab 已 Connect 成功、终端就绪。首次装 / 重载扩展后,Arthas 页面需**刷新一次**,WebSocket hook 才能在建连前就位(否则报 `ws hook 未安装`)。

> **切勿手动发 `q`**:Arthas 提示符下 `q` = `quit`,会终止整个 Web 会话(需重连页面恢复;目标 JVM 的 agent 不受影响)。中断刷新 / 卡住的命令用 `interrupt: true`。

**🚨 线上安全(双层保护)**——命令真实在目标 JVM 上执行:

- **第一层 · 工具硬拦截**:对确定的高危命令名(`redefine` / `retransform` / `stop` / `reset` / `shutdown` / `sysprop` 写 / `vmoption` 写 / `tt --play`),工具会在 Arthas 页面**弹出确认框**展示命令与风险,点确认才执行、取消则返回 `cancelled:true`,无法从 AI 侧绕过(确认框弹在 Arthas 页面,该 tab 需在前台才看得到)。
- **第二层 · AI 把关**:`ognl` / `vmtool` 调有副作用方法等工具无法靠命令名识别的情况,由 AI 先分析风险再向用户说明确认。

- **① 🔴 高危改动 / 进程级 · 工具硬拦截 + 二次确认**:改代码类 `redefine` / `retransform`;进程级 `stop` / `reset` / `shutdown`;改配置 `sysprop` 写 / `vmoption` 写;`tt --play`(重放历史调用会真实再触发业务,可能重复下单/扣款)。这些命令名会在 Arthas 页面弹确认框、取消返回 `cancelled:true`,AI 无法绕过。执行前仍先讲清「做什么、是否可逆、影响范围」再取得同意。
- **② 🔴 隐性副作用 · AI 把关(命令名识别不了)**:`ognl` / `vmtool ... --express` 调 setter / 静态方法 / **有副作用的业务方法**(写库、发 MQ/RPC、改缓存、扣款/发券/改状态等)、访问会触发 lazy-init 的 getter/字段。工具靠命令名识别不了,由 AI 先分析风险(触碰哪些数据下游 / 是否可逆 / 影响范围)再向用户确认;不确定有无副作用时一律按高危,先读源码定性。
- **③ 🟠 可搞挂 JVM / 长 STW · 只读也须先确认版本**:同属「堆遍历 / attach,老版本 JDK 有已知崩溃或长停顿」的操作,虽不改数据但可致 JVM 崩溃 / agent 线程退出 / WebSocket 断开:
  - `vmtool getInstances`:走 JVMTI `FollowReferences` **全堆扫描**找实例。**已实测**:健康进程上其他命令(`thread`/`sc`/`ognl` 等)全正常、唯独此命令重复触发进程崩溃;扫 `@Configuration` 等 CGLIB 增强、结构复杂的类会加剧。
  - `vmtool forceGc`:同走 JVMTI,老版本可能触发 agent 异常。
  - `heapdump`:全堆 dump,老 JDK + 大堆可致长 STW / OOM / 崩溃。
  - `profiler`(async-profiler):靠 `AsyncGetCallTrace` + 信号,部分老版本 JDK 有已知崩溃案例。
  - **共同把关**:① 先 `version` 确认 JVM 版本,老版本(如 1.8.0_65 等早期小版本)一律按高危、先向用户说明崩溃风险并确认;② 优先改用侵入更小的替代(`ognl`/`getstatic` 取已知静态引用、`sc -d` 看类信息、经已知入口 `watch`/`trace` 拿实例);③ 必须执行时 `getInstances` 带 `--limit` 控量,`heapdump`/`profiler` 避开高峰。
- **④ 🟡 性能损耗 / 有残留 · 先说明再执行**:`trace` / `watch` / `tt`(仅观测) / `monitor` / `stack`(字节码增强,高频方法有损耗、残留监听器)。用完及时 `interrupt` 退出、`-n` 限次数;`sc *` / `sm *` 大范围通配全扫也可能卡住,尽量收窄匹配。
- **⑤ 🟢 只读 · 可直接执行**:`sc` / `sm` / `jad` / `thread` / `dashboard` / `session` / `version` / `sysprop`(读)/ `getstatic` / `ognl` 纯读(不调有副作用方法)/ `vmtool` 读字段(⚠️ **不含 `getInstances` / `forceGc`**,见 ③)。

`arthas_exec` 入参:

| 入参 | 说明 |
|---|---|
| `command` | 要执行的 Arthas 命令,如 `version`、`thread`、`sc *ChaseMoney*` |
| `timeout` | 可选,命令最长等待毫秒,默认 60000。`thread` 全量 / `trace`/`watch` 首触发等慢命令请加大 |
| `idle_ms` | 可选,输出连续无变化多久视为完成,默认 800 |
| `read_only` | 可选,`true` 时不投递命令,仅采集当前终端 buffer 全文(探活 / 校准用) |
| `interrupt` | 可选,`true` 时只发 Ctrl+C 中断当前前台命令,不投递新命令,`command` 可留空 |
| `snapshot` | 可选,全屏刷新型命令显式取单帧快照(默认已能自动识别,一般无需手动传);配合 `render_wait`(默认 2500ms)调渲染等待 |
| `auto_snapshot_ms` | 可选,全屏刷新自动检测阈值:命令持续输出且始终等不到静默提示符达此毫秒数,则判定为刷新型命令自动中断取最后一帧,默认 4000 |
| `tabId` / `url_match` | 定位 Arthas tab,如 `url_match: "arthas-console"` |

---

## 参考

### MCP 工具一览

| 工具 | 能力 |
|---|---|
| `mcp_browser_outline` | 返回可交互元素精简清单(带可用 selector / 文本 / 状态,默认过滤遮挡) |
| `mcp_browser_dom_tree` | 返回 DOM 结构骨架树(层级 + tag#id.class[data-*] + 子节点数,同类兄弟折叠) |
| `mcp_browser_inspect_element` | 取证单个元素,返回多种候选 selector(按稳定性排序)+ 属性 + 祖先链 |
| `mcp_browser_pick_element` | 点选取证(用户在页面点击目标元素,读取候选 selector 与属性) |
| `mcp_browser_detect_env` | 探测页面前端框架及版本、window 自定义全局变量、script 来源域 |
| `mcp_browser_snapshot` | 获取页面完整 HTML |
| `mcp_browser_get_element` | 读取单个元素状态(visible/disabled/rect)或属性(value/text/html) |
| `mcp_browser_evaluate` | 执行任意 JS 并返回结果 |
| `mcp_browser_click` | CSS 选择器点击(含 disabled 拦截与自动滚入视口) |
| `mcp_browser_fill` | 填充输入框 / contenteditable(原生原型 setter 穿透 React/Vue 受控组件) |
| `mcp_browser_select_option` | 为原生 `<select>` 选中选项(按 value 或显示文本) |
| `mcp_browser_press_key` | 真实键盘输入(CDP 优先,支持字符录入与 Tab/Enter/Esc 默认行为) |
| `mcp_browser_hover` | 鼠标悬停(触发 JS 监听) |
| `mcp_browser_scroll_to` | 将目标元素滚动到视口中央 |
| `mcp_browser_navigate` | 跳转 / 后退 / 前进 / 刷新,默认等加载完成并回报最终 URL、标题、耗时 |
| `mcp_browser_new_tab` / `close_tab` | 新开标签页并绑定到本会话 / 关闭本会话开的标签页(绑定回到原 tab) |
| `mcp_browser_scrolling_screenshot` | 截图落盘:可视区 / 整页长图(`full_page`)/ 单个元素(`selector`),png 或 jpeg |
| `mcp_browser_drag` | 拖拽到目标元素或按像素偏移(HTML5 DnD / 真实鼠标 / 合成鼠标自动选择) |
| `mcp_browser_upload_file` | 给 `<input type=file>` 设置本地文件,不弹系统选择框 |
| `mcp_browser_dialog` | alert / confirm / prompt 处理策略(自动确定 / 自动取消 / 记录)与应答 |
| `mcp_browser_batch` | 一次调用顺序执行多步工具,省往返 |
| `mcp_browser_list_tabs` | 列出所有标签页(拿 tabId),支持 `url_match` 过滤与 `brief` 精简 |
| `mcp_browser_activate_tab` | 激活指定标签页 |
| `mcp_browser_wait_for` | 等待元素出现(可选可见性 / 文本) |
| `mcp_browser_wait_for_network` | 等待某条 fetch/XHR 请求完成(URL 子串 + 可选状态码),SPA 提交后等接口返回再断言 |
| `mcp_browser_get_text` | 提取页面/容器可见文本(可 `scope`、可 `max_length` 截断),读表格/正文省 token |
| `mcp_browser_get_console` | 读取页面 console 日志与运行时报错(导航后钩子自动预装,未预装页面首调装钩子) |
| `mcp_browser_get_network` | 读取页面 fetch/XHR 请求记录,支持按需附带响应体(`with_body`/`max_body`)与请求/响应头(`with_headers`);不捕获 sendBeacon/WebSocket |
| `mcp_browser_js_grep` | 在页面已加载的 JS 源码中搜索字符串/正则(返回行号+上下文),支持将匹配 bundle 下载落盘 |
| `mcp_browser_get_storage` / `set_storage` | 读写 localStorage / sessionStorage |
| `mcp_browser_get_cookies` / `set_cookies` | 读写 Cookie |
| `mcp_browser_download_url` | 让浏览器带登录态下载 URL 并等写盘完成，返回文件磁盘真实绝对路径（跨 Chromium 浏览器通用、无需猜下载目录）；用于把大体量接口数据经磁盘交本地脚本处理，正文不进模型 |
| `mcp_browser_arthas_exec` | 在 Arthas Web 控制台投递命令并采集执行结果 |
| `mcp_browser_connection_info` | 只读诊断:桥 / 扩展 / skill 三端版本与同代结论,不操作页面 |

除 `list_tabs` 外,所有工具均支持可选 `tabId` / `url_match` 定向目标标签页;所有工具均支持可选 `browser` 定向浏览器(多浏览器同时连接时)。页面内容 / 元素类工具另支持可选 `frame`(iframe 的 CSS 选择器、URL 子串或 frameId),在 iframe 内操作,跨域 iframe 同样可用。

### 扩展面板

- **连接状态**:Bridge daemon 是否运行(及版本)、本浏览器是否连上、多浏览器在线清单;「本浏览器名」可改(agent 用它经 `browser` 参数定向)。「版本」行并列显示 `扩展 vX ↔ 桥 vY`,不一致时转红并直接给出处置建议(多半是忘了重载扩展)。
- **使用中的会话**:只列**调用过浏览器工具**的 AI 会话(每个 agent 会话一启动就会挂上 MCP,没用过浏览器的折叠成「另有 N 个…」一行,悬停可看是谁)——客户端名(自动识别 Claude / Gemini / Codex / JoyCode …)、宿主与项目(`@Antigravity · 仓库名`,区分同名会话)、正在操作的标签页、绿点(90 秒内有操作)/ 灰点(用过但近期空闲)、接入时长与调用次数;悬停客户端名可看 MCP 握手上报的原始 clientInfo。每 3 秒自动刷新。一行 = 一条 MCP 连接(agent 拉起的一个 bridge 进程),不等于一个聊天对话(MCP 协议没有对话 ID)。客户端名以 MCP 握手上报的 `clientInfo`(title,无则 name)为准:常见品牌规范成展示名,认不出的原样展示;只有拿不到 clientInfo 时才退回 `BRIDGE_CLIENT` 环境变量 / 进程链 / 环境变量探测。基于 Codex 内核的客户端(如 JoyCode)自报 `codex-mcp-client`,会显示为 Codex。
- **快捷操作**:复制当前活动 Tab 信息(含 tabId)、刷新。

---

## 架构与实现原理

```
AI Agent ──MCP stdio──► client(每会话一个) ──临时 HTTP:48766──► 常驻 daemon ◄──WebSocket:48765 长连接(每浏览器一条)── extension/(Chrome/Edge 扩展) ──► 目标网页
```

- **常驻 daemon + 轻量 client**:agent 拉起的 `mcp-server-bridge.mjs` 只是 client,不占端口,每次工具调用是一次临时 HTTP 请求;全机唯一的 daemon(`--daemon`,detached 后台进程)独占 48765/48766、与扩展保持长连接,不随任何 agent 会话退出。client 启动或调用时发现 daemon 不在(被杀/崩溃)就自动拉起,扩展约 2s 内重连;所有会话关闭 10 分钟后 daemon 自退。日志在 `~/.browser-link-tool/daemon.log`。
- **升级与版本同代**:三处版本(`mcp-bridge/package.json`、`extension/manifest.json`、`skill/**/SKILL.md`)由 `./scripts/bump-version.sh <版本号>` 一条命令统一改写,**不要手改单处**——半升级(新桥配旧扩展)的症状是"某些工具莫名其妙报错",极难查。`./scripts/bump-version.sh --check` 只校验不改,`install.sh` 已内置该闸门,不一致直接拒装。升级后扩展要在 `chrome://extensions` 点重载;桥侧 daemon 由新版 client 自动替换(按 版本号+脚本修改时间 比较,只新替旧、不会互踢),手动重启用 `pkill -f browser-link-tool-daemon`,各会话下次调用自动重拉、无需重启 agent。
- **版本不一致怎么发现**:扩展 `hello` 握手上报自己的版本与代码加载时刻,daemon 据此判定三种状态——版本号不符 / 源码改了但扩展没重载(`stale-code`,拿磁盘 mtime 与扩展代码加载时刻比)/ 扩展太旧没上报版本。不一致时**只告警不阻断**:工具返回首行插一行 `⚠️ 版本不一致 …`、扩展面板「版本」行转红给出建议、daemon 日志记一条;完整三端清单调 `mcp_browser_connection_info`(只读,不碰页面)。
- **多会话定向**:每会话自动绑定首次操作的 tab;显式 `tabId` / `url_match` 可切换并重新绑定。优先级 显式 > 会话绑定 > 当前活动 tab。

普通网页操作走常规套路:扩展经 `chrome.scripting.executeScript` 把脚本注入目标页执行、回传结果。真正有门道的是 Arthas 控制台桥接——以下是几个「不写清楚就会踩坑」的机制。

### 为什么 Arthas 控制台要特殊处理

Arthas Web Console 是 **xterm.js 终端**,想从「终端渲染层」拿数据的三条常规路全被堵死:

1. **输出画在 `<canvas>` 上,DOM 里没有文本节点** —— `snapshot` / 读 innerText 只能拿到空壳。
2. **页面 CSP 禁止 `eval`** —— 靠 eval 注入执行 JS 的 `mcp_browser_evaluate` 在该页直接被拦。
3. **xterm 实例被封在页面模块闭包里** —— 从 `window`、DOM 元素、组件树各条路径都反查不到那个能读 `buffer` 的实例(实测 xterm DOM 元素的自有属性全为空)。

所以放弃「读终端画面」这个维度,换成接管数据源。

### 换维度:接管页面自己的 WebSocket

分析 Arthas 前端 bundle 后发现:终端的输入输出全走**一条 WebSocket 隧道**,和渲染完全解耦:

```js
// 发命令(用户每次键入,逐字符):
ws.send(JSON.stringify({ action: "read", data: <keystrokes> }))
// 收输出(服务端回的终端字节流,含 ANSI 转义):
ws.onmessage = e => term.write(e.data)
```

于是根本不用碰 xterm 实例,**直接接管这条 ws**:

- 扩展在 `document_start`、以 `MAIN world` 注入脚本,在页面建连**之前**包装 `window.WebSocket`,捕获 Arthas 隧道实例。
- 所有 `message` 的 `data` 带时间戳累积进缓冲区,即完整终端输出流。
- 暴露一个发送入口,投递命令即 `ws.send({action:"read", data: cmd + "\r"})`。

> 代价:动态注册脚本对**已打开的页面不生效**。所以首次装 / 重载扩展后,Arthas 页面必须**刷新一次**,hook 才能赶在建连前就位(否则 `arthas_exec` 报 `ws hook 未安装`)。

### 输出清洗:ANSI 与 \r 覆盖

终端字节流带大量 ANSI 控制序列(颜色、光标、清屏),要还原成人类可读文本:

- 剥离 CSI / OSC / SGR 等转义序列;
- **关键坑**:必须先把 `\r\n` 归一化成 `\n`——否则按 `\n` 分行后每行尾残留 `\r`,处理「回车覆盖」时会把整行清空(曾导致输出全是空行);
- 再处理退格、行内 `\r` 覆盖。

### 命令完成判定 & 全屏命令自动快照

- **顺序命令**:轮询缓冲区,当输出**静默**(`idle_ms` 内无新增)且尾部出现提示符 `[arthas@pid]$` 时判定完成,截取本次新增段清洗返回。
- **全屏刷新命令**(`dashboard` 等):它周期性重打印整屏、永不静默。实测它不用光标定位序列而是顺序重画,特征是「**同一帧头行重复出现**」。据此识别:命令发出超阈值仍在刷新、且帧头重复 ≥2 次 → 判定全屏型 → 自动 Ctrl+C → 按帧头去重取**最后一帧**返回。顺序命令帧头只出现一次,永不误判。

---

## 排错

- **MCP 一直卡在「正在启动…」/ 启动超时**:客户端 PATH 里的 node < 18,`npx` 因 `engines` 装不上导致命令找不到。把配置 `command` 换成 node ≥18 的 **npx 绝对路径**(`which npx` 查,须对应 v18+),或改用方式 C 直接用 node 绝对路径跑本地脚本;必要时先 `rm -rf ~/.npm/_npx` 清缓存。
- **工具不存在 / 调不到**:MCP 未注册或会话未重启 → 确认注册后重启会话(Claude Code 用 `claude mcp list` 核对)。
- **`No Chrome Extension connected`**:扩展面板显示未连接 → 检查扩展是否启用、是否有别的扩展也在连 48765。
- **`tabId N exists in multiple browsers`**:多浏览器下 tabId 撞号 → 调用时带上 `list_tabs` 该条目的 `browser`。
- **`Bridge daemon ... could not be (re)started`**:看 `~/.browser-link-tool/daemon.log` 末尾;常见是端口被其他程序占用(`lsof -i :48766`)。
- **`Cannot snapshot internal browser pages`**:`chrome://` / `edge://` / `about:` 页面无法注入,切到普通网页。
- **元素找不到**:先 `snapshot` 看真实 DOM 再取选择器;动态渲染的先 `wait_for`。
- **`arthas_exec` 报 `ws hook 未安装`**:扩展刚装 / 重载,Arthas 页面在 hook 注入前就已建立 WebSocket → **刷新一次 Arthas 页面**即可。可先 `read_only: true` 看 `wsReadyState:1` 确认已捕获连接。
- **`arthas_exec` 输出为空 / 卡住不返回**:多半是终端停在某个前台命令(如之前的 `trace` / `watch` 挂着)→ 用 `interrupt: true` 发 Ctrl+C 回到提示符;切勿手动发 `q`(= quit 会断会话)。
