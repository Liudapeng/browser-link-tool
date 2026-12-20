---
name: browser-link-tool
description: 通过浏览器 MCP 控制桥（Browser Link Tool 扩展 + mcp-server-bridge）操控真实浏览器网页：列出可交互元素精简清单、DOM 树、元素取证/候选 selector、点选取证、探测页面框架、读 HTML、读元素状态/属性、点击/填充/下拉/真实键盘/悬停/滚动、导航、执行 JS、截图、等待元素与网络请求、读写 storage/Cookie、捕获 console 日志与 fetch/XHR 请求、带登录态下载 URL 到磁盘并返回路径、在 Arthas Web 控制台投递命令并采集结果；支持多会话按 tabId 定向、新开/关闭标签页、iframe 内操作、上传文件、拖拽、弹窗处理、整页/元素截图、批量执行，以及不经 MCP 的 `blt` 命令行直连。也可用于前端开发自测闭环：改完代码后在当前 localhost 标签页触发交互、读控制台报错、抓接口请求、截图确认渲染后再交付。TRIGGER — 当用户要求「操作浏览器网页」「点击/填写/选择/键盘输入/悬停/滚动某元素」「列出页面可点元素」「看 DOM 结构/取证 selector」「截图」「读页面 HTML」「等页面加载或等接口返回」「读写网页 Cookie/localStorage」「看 console 报错」「抓接口请求/响应」「下载页面或接口数据到本地」「多会话控制不同 tab」「新开/关闭标签页」「后退/刷新」「iframe 内操作」「上传文件」「拖拽排序」「处理 alert/confirm」「批量执行」「在终端/脚本里操作浏览器(blt 命令)」「在 Arthas 控制台执行命令」「远程跑 arthas thread/watch/trace/jad」，或在本地开发前端页面时要求「改完测一下交互/看看有没有报错/截图确认效果/自测后再交付」，或提到 mcp_browser_* 工具时使用。
---

<!-- blt-version: 1.8.0 -->

# Browser Link Tool — 浏览器 MCP 操控

用 `mcp_browser_*` 系列工具操控真实浏览器。前提：Browser Link Tool 扩展已加载且面板显示「已连接」，bridge 已注册为 MCP Server（见插件目录 `install.sh`）。

> **🗣️ 每次调用前先报一句意图（强制）**：调任何 `mcp_browser_*` 前，用一句中文说明「这步干啥、为什么」，让用户看得懂执行链路。尤其 `evaluate`——把要跑的脚本目的讲清（如「读表头字段，确认列名再拼汇总 SQL」），别让用户只看到孤零零的 `OUT undefined` 猜不出在做什么。一句话即可，别长篇；关键节点也可用 `scrolling_screenshot` 让用户直观看到页面状态。

## 临时标签页用完即关

- 每次用 `new_tab` 或 `blt open` 打开临时页，立即记录返回的 `tabId`；多浏览器时同时记录所属 `browser`。最后一步取数或操作完成后，主动按记录调用 `close_tab`，多浏览器时显式传入 `browser`。
- 任务结束、出错退出或中断恢复时，用 `list_tabs` 按记录逐项核对，补关用完的临时页，再确认这些 ID 已消失。脚本用 `finally` 执行清理。
- 只回收本任务创建的临时页。用户要求保留、打开给用户查看或仍待用户操作的页面留给用户；待操作结束后，再清理仍属本任务的临时页。

## 工具清单

| 工具 | 入参（除 tabId/url_match 外） | 用途 |
|---|---|---|
| `mcp_browser_list_tabs` | 可选 `browser`,`url_match?`,`brief?` | 列出所有 tab，拿 `tabId`（多浏览器时每项带 `browser`）；`url_match` 按 url/title 子串过滤，`brief` 只回 tabId/title/url |
| `mcp_browser_activate_tab` | — | 激活/聚焦指定 tab |
| `mcp_browser_outline` | `scope?`,`include_hidden?`,`max_items?` | ⭐ 可交互元素精简清单(带 selector/文本/状态)，定位元素首选 |
| `mcp_browser_dom_tree` | `scope?`,`max_depth?`,`max_nodes?`,`include_text?` | DOM 结构骨架树(层级+tag#id.class+data)，看页面结构 |
| `mcp_browser_inspect_element` | `selector?`,`x?`,`y?` | 取证单个元素→多种候选 selector+属性+祖先链 |
| `mcp_browser_pick_element` | `cancel?` | 点选取证(需用户在浏览器亲手点)，回吐被点元素的 selector |
| `mcp_browser_detect_env` | — | 探测框架(React/Vue/ExtJS…)+全局变量+技术栈 |
| `mcp_browser_snapshot` | — | 返回完整 HTML（渲染后），outline/dom_tree 不够时才用 |
| `mcp_browser_get_text` | `scope?`,`max_length?` | 提取页面/容器可见文本(默认最多 8000 字符)，读表格/正文省 token |
| `mcp_browser_get_element` | `selector`,`attr?` | 读元素状态(visible/disabled/rect)或属性(value/text/html)；属性不存在返回 `null` |
| `mcp_browser_evaluate` | `code` | 执行 JS，返回结果字符串 |
| `mcp_browser_click` | `selector` | 点击元素 |
| `mcp_browser_fill` | `selector`,`value` | 填充输入框/contenteditable |
| `mcp_browser_select_option` | `selector`,`value`,`by_label?` | 选原生 `<select>` 下拉项 |
| `mcp_browser_press_key` | `key`,`selector?` | 真实键盘输入(Enter/Tab/Esc/方向键/单字符),能录入字符与触发默认行为 |
| `mcp_browser_hover` | `selector` | 悬停(仅触发 JS 监听,**不触发 CSS `:hover`**) |
| `mcp_browser_scroll_to` | `selector` | 滚动元素到视口中央 |
| `mcp_browser_navigate` | `url?`,`action?`(goto/back/forward/reload),`bypass_cache?`,`wait?`,`timeout?` | 跳转/后退/前进/刷新,默认等加载完成并回报耗时、最终 URL 与标题 |
| `mcp_browser_new_tab` | `url?`,`active?`,`wait?`,`timeout?` | 新开 tab(默认后台)并把本会话绑定过去,回 `tabId` |
| `mcp_browser_close_tab` | — | 关闭本会话用 `new_tab` 开的 tab,绑定自动回到开它之前的 tab;关别的 tab 须显式 `tabId`/`url_match` |
| `mcp_browser_wait_for` | `selector`,`text?`,`visible?`,`timeout?` | 等待元素出现 |
| `mcp_browser_wait_for_network` | `url_pattern`,`since_seq?`,`status?`,`timeout?`,`interval?` | 等待某条 fetch/XHR 请求完成(URL 子串+可选状态码)；验收本次操作请传动作前 `get_network` 拿到的 `seq` 作 `since_seq` |
| `mcp_browser_scrolling_screenshot` | `output_path?`,`full_page?`,`selector?`,`format?`,`quality?` | 截图 → 文件路径:缺省可视区;`full_page` 整页长图;`selector` 只截该元素。会先激活 tab |
| `mcp_browser_drag` | `selector`,`target_selector`或`offset_x/offset_y`,`steps?`,`hold_ms?`,`mode?` | 拖拽:draggable 元素走 HTML5 DnD,其余走鼠标拖(前台 tab 用真实鼠标) |
| `mcp_browser_upload_file` | `files`,`selector?` | 给 `<input type=file>` 设置本地文件(绝对路径),不弹系统选择框 |
| `mcp_browser_dialog` | `mode?`,`prompt_text?` | 弹窗策略:`auto_accept`/`auto_dismiss`/`off`/`log`;`accept`/`dismiss` 应答当前弹窗(有限制,见下) |
| `mcp_browser_batch` | `steps`,`stop_on_error?` | 一次调用顺序执行多步 `{tool,args}`,省往返;支持 `{tool:"sleep",args:{ms}}` |
| `mcp_browser_get_console` | `clear?`,`max_items?` | 读 console 日志/报错(navigate/new_tab 后钩子已自动预装；未预装页面首调仅装钩子) |
| `mcp_browser_get_network` | `clear?`,`with_body?`,`with_headers?`,`max_body?`,`max_items?` | 读 fetch/XHR 请求记录(同上自动预装；读取时可按需开启 body/headers；不捕获 sendBeacon/WebSocket) |
| `mcp_browser_js_grep` | `pattern?`,`regex?`,`context?`,`max_hits?`,`sources?`,`download?`,`filename?` | 在页面已加载的 JS 源码里搜字符串/正则(定位参数生成逻辑),或将匹配 bundle 落盘返回磁盘路径 |
| `mcp_browser_get_storage` | `storageType?`,`key?` | 读 local/session storage |
| `mcp_browser_set_storage` | `storageType?`,`key`,`value` | 写 storage |
| `mcp_browser_get_cookies` | `url?`,`name?` | 读 Cookie |
| `mcp_browser_set_cookies` | `url?`,`name`,`value`,… | 写 Cookie |
| `mcp_browser_download_url` | `url`(或`dataUrl`),`filename?`,`timeoutMs?` | 浏览器带登录态下载 URL 并等写盘完成，返回文件磁盘真实绝对路径（跨 Chromium 浏览器通用，把大数据经磁盘交本地脚本、不进模型） |
| `mcp_browser_arthas_exec` | `command`,`timeout?`,`idle_ms?`,`read_only?`,`interrupt?`,`snapshot?`,`render_wait?`,`auto_snapshot_ms?` | 在 Arthas Web 控制台投递命令并采集输出 |
| `mcp_browser_connection_info` | — | 只读诊断:桥/扩展/skill 三端版本与同代结论,不碰页面 |

## 多会话定向（关键）

每个 agent 会话在 bridge 侧是独立会话,**自动绑定**它操作的标签页,多会话互不串扰:

- **自动绑定**:你(本会话)首次操作某 tab 后,bridge 记住它——之后不带 `tabId` 的调用都只作用于这个 tab,即使用户切到别的标签页、或别的 agent 会话在操作别的 tab,都不影响你。
- **显式切换**:任何调用带 `tabId`(先 `list_tabs` 拿)或 `url_match`(URL 子串)即操作该 tab,并把本会话重新绑定到它。**`url_match` 命中多个 tab 时会报歧义并列出候选**（优先用本会话已绑定的那个），此时改用 `tabId`。
- **优先级**:显式 `tabId` / `url_match` > 本会话已绑定的 tab > 当前活动 tab(首次操作时用活动 tab 并绑定)。
- **要严格作用于某 tab 时**:优先显式带 `tabId`,最稳妥;不带时依赖自动绑定,首次操作前请确认当前活动 tab 是你想要的。
- **多浏览器(Chrome/Edge/多 profile 同时连)**:`list_tabs` 每项多出 `browser`(id)/`browserName`;所有工具可带 `browser`(id 或名称片段如 `"edge"`)指定浏览器。**各浏览器 tabId 独立编号会撞号**:带 `tabId` 时一并带上同条目的 `browser`;撞号未指明会报 `exists in multiple browsers`,补 `browser` 重试即可。不带 `browser` 时按 本会话上次用的浏览器 > 唯一已连 > 最近获得焦点的 选择。

## 标准操作范式

1. **定位目标 tab**：`mcp_browser_list_tabs` → 选出目标 `tabId`（或直接用 `url_match`）。
2. **加载**：需要跳转则 `mcp_browser_navigate`。
3. **摸清页面结构**：优先 `mcp_browser_outline` 拿【可交互元素清单】——它直接给出每个按钮/链接/输入框的 `selector`、文本、可见/禁用状态，省去啃整页 HTML。**outline 不够时**（要看非交互文本、复杂结构、特殊 DOM）才 `mcp_browser_snapshot` 取全量 HTML。
4. **等待就绪**：异步渲染页面先 `mcp_browser_wait_for`（带 selector，必要时 text/visible），避免操作过早失败。
5. **交互**：`click` / `fill` / `select_option` / `press_key` / `hover`；元素不在视口先 `scroll_to`。
6. **验证**：`mcp_browser_get_element`（读 value/text/visible）或再次 `outline` 确认结果符合预期。

## 选择器与元素定位策略

- **别凭空猜 selector**：先 `outline`（首选，省 context）或 `snapshot` 拿到真实 DOM 再操作。`outline` 返回的 `selector` 可直接喂给 `click`/`fill`。
- **outline 输出格式**：纯文本每行一元素 `[i] kind "text" [flags] @selector`，行尾 `@` 后即 selector（截取喂 `click`/`fill`）；默认已过滤被 Modal/遮罩遮挡的元素，需看被遮挡元素传 `include_hidden=true`。
- **outline 的 selector 稳定性**：优先 `#id` > `[name]` > `[aria-label]` > `nth-of-type` 路径，且生成后会校验页面内唯一（重复 id/同名 name 会顺延到更精确路径）。纯 `nth-of-type` 路径在动态列表里仍可能失效，操作前用 `wait_for`/`get_element` 复核。
- **范围收窄**：页面元素多时给 `outline` 传 `scope`（如某弹窗/表单容器的选择器），只列该容器内的可交互元素，更省更准。
- **点击前探测**：`click` 已内置——disabled/aria-disabled 元素直接返回 `Error: element is disabled`，视口外元素自动 `scrollIntoView` 滚入再点；中心点被弹层/遮罩盖住时返回 `success (occluded by …)` 提示点击可能未到达元素。拿不准是否就绪时仍可先 `get_element`（看 visible/disabled）复核。
- **交互原子选型**：原生 `<select>` 用 `select_option`（别用 click 硬点选项）；回车提交/Tab 切换/Esc 关窗/逐字符输入用 `press_key`；懒加载列表先 `scroll_to`。
- **`press_key` 走真实键盘输入（CDP）**：区别于合成事件，它能**真正录入字符**（逐字符按键可触发搜索联想/输入校验）并**触发浏览器默认行为**（`Tab` 真实移焦、`Enter` 提交）。传单个字符即输入该字符（如 `key:"a"`）；`selector` 缺省作用于当前焦点元素。与 DevTools(F12) 可共存。不可用时自动降级为合成事件，最坏表现与降级前一致。
- **`hover` 不触发 CSS `:hover` 伪类** ⚠️：它只派发 `mouseover/mouseenter/mousemove`，能触发 **JS 监听**的菜单，但对纯 CSS 实现的菜单（`.menu:hover > .panel { display:block }`）**完全无效**。这是浏览器层面的限制，非工具缺陷——窗口无焦点时渲染引擎不更新 `:hover` 态，且该态会被真实鼠标物理位置覆盖、跨调用不保持，故无法用 CDP 绕过。
  - **纯 CSS 菜单的正确做法**：用 `evaluate` 直接读隐藏节点内容（`document.querySelector('.panel').innerHTML`），或临时改样式使其可见后再操作；也可 `outline({scope:"<面板选择器>"}) `+ `include_hidden:true` 拿隐藏项的 selector 直接 `click`。

## 标签页 / iframe / 弹窗 / 拖拽 / 批量

- **导航**:`navigate({action:"back"|"forward"|"reload"})`;默认等到加载完成,`wait:false` 只发不等。
- **iframe**:outline 会列出页面里的 iframe(`frame` 列)。DOM 类工具(outline/dom_tree/click/fill/select_option/get_element/get_text/evaluate/wait_for/wait_for_network/scroll_to/hover/press_key/upload_file/drag/screenshot)都可带 `frame`——取 iframe 的 CSS selector、`name`/`id`、其**当前页面** URL 子串,或数字 frameId。跨域 iframe 支持读取、点击、填写等注入类操作,但**不支持** `upload_file` 与按元素截图(后者改为截 `<iframe>` 元素本身);跨域 iframe 用 selector 定位失败时改用 URL 子串。
- **上传文件**:`upload_file({selector:"input[type=file]", files:["/abs/a.pdf"]})`,`files` 必须是本机绝对路径;隐藏的 file input 也能设。别去点「上传」按钮——那会弹系统文件框,工具管不到。
- **🚨 弹窗(alert/confirm/prompt)——先设策略再触发**:原生弹窗会**阻塞整个页面**,弹出后再想应答多半来不及。正确做法:在点「删除/提交」这类可能弹确认框的按钮**之前**,先 `dialog({mode:"auto_accept"})`(或 `auto_dismiss`;prompt 用 `prompt_text` 指定输入值),再点按钮,事后 `dialog({mode:"log"})` 看弹过什么,**用完 `dialog({mode:"off"})` 关掉**。策略只在该 tab 停留在设置时的站点(origin)期间生效,跳到别的站点自动作废。
  - `accept`/`dismiss` 只能应答「工具已接管页面后才弹出」的弹窗;若页面已被弹窗卡死(各工具超时),工具会报 `page is blocked`——**请用户手动关掉弹窗**,再设 auto_* 重做。
  - auto_accept 等于替用户点了「确定」:删除/支付类确认框照样要先向用户确认意图。
- **拖拽**:`drag({selector, target_selector})` 拖到目标元素,或 `offset_x/offset_y` 拖指定像素(滑块)。`mode` 缺省自动:draggable 元素走 HTML5 DnD;否则走鼠标拖——前台 tab 用真实鼠标,**后台 tab 只能合成事件**(需要真实鼠标的组件先 `activate_tab`)。
- **批量**:多步确定的操作用 `batch` 一次跑完,省往返:
  ```json
  {"steps":[{"tool":"fill","args":{"selector":"#q","value":"abc"}},{"tool":"click","args":{"selector":"#go"}},{"tool":"sleep","args":{"ms":500}},{"tool":"get_element","args":{"selector":"#result","attr":"text"}}]}
  ```
  工具名可省 `mcp_browser_` 前缀;batch 顶层的 `tabId`/`url_match`、`browser`、`frame` 会下发给**未自带这些参数**的步骤(**不是**沿用上一步的参数——要在 iframe 里连做几步,把 `frame` 写在 batch 顶层或每一步里);默认遇错即停(`stop_on_error:false` 继续);最多 50 步,每步输出截断 4000 字符。需要看中间结果再决策的流程别塞进 batch。

## CLI 直连(blt)

不走 MCP、在 shell/脚本里直接调,与 MCP 共用同一 daemon 和扩展:

```bash
blt status                       # 三端版本/连接状态
blt tabs                         # 列 tab
blt open https://example.com     # new_tab 并绑定
blt outline
blt click '#submit'
blt fill --selector '#q' --value hello
blt eval 'document.title'
blt shot --full-page /tmp/a.png
echo '[{"tool":"click","args":{"selector":"#a"}}]' | blt batch -
blt help click                   # 某工具的参数说明
```

- 未全局安装时用 `node <插件目录>/mcp-bridge/mcp-server-bridge.mjs <tool> ...`(或 `npx -y browser-link-tool <tool> ...`)。
- 参数:`--k v` / `--k=v`(`--url-match` 等连字符写法自动映射),首个参数可按位置给(如 `navigate` 的 url、`click` 的 selector),也可整体传一个 JSON 对象。
- tab 绑定按**当前目录**持久(同目录多次调用操作同一 tab);要隔离就设 `BLT_SESSION=<名字>`。出错写 stderr、退出码 1。

## 插件开发解析（dom_tree / inspect_element / pick_element / detect_env）

为浏览器扩展/油猴脚本开发解析目标站点时用，比啃 `snapshot` 整页 HTML 高效：

- **先看骨架**：`dom_tree` 拿页面结构树（tag#id.class[data-*] + 层级 + 子节点数），超长同类兄弟自动折叠。定位「大致在哪个容器」。
- **取证具体元素**：`inspect_element` 传 selector 或 `x`/`y` 坐标，回吐**多种候选 selector**（按稳定性排序）+ 全部关键属性 + 祖先链 + 子元素概览。写扩展代码要 selector 时用这个，别自己从 snapshot 里猜。
- **让用户指认**：`pick_element` 用于 agent 难以描述、但用户一眼能认的元素。首次调用进入点选模式（页面出现高亮遮罩），**需用户在浏览器亲手点击**目标（agent 代劳不了），点完 agent 再次调用读取结果；`cancel:true` 退出。
- **摸技术栈**：`detect_env` 识别页面框架（React/Vue/jQuery/ExtJS/Angular…）及版本、window 自定义全局变量、script 来源域。决定扩展怎么注入、怎么和页面 JS 交互前先跑一次。

## 调试捕获（get_console / get_network）

排查页面报错、确认接口是否发出/返回什么时用这两个工具。**注入式捕获，注意时序**：

- **钩子已自动预装**：`navigate`/`new_tab` 加载完成后，以及已绑定 tab 的手动刷新/跳转后，扩展会自动装好 console/network 钩子——**直接触发操作再 `get_console`/`get_network` 读即可**，不必先空调一次。
- 仅当页面未被自动预装（如首次操作的已有页面）时，首调会返回 `installed:true`、日志/请求为空——**此前发生的日志和请求抓不到**；此时要在触发操作**之前**分别调一次 `get_console` 和 `get_network` 把两种钩子都装上（只装 console 不装 network 会漏掉首次提交的请求），再操作、再读取。
- `wait_for_network({url_pattern, status?, since_seq?})` 等某条请求完成，替代 sleep/轮询。**验收本次操作必须传 `since_seq`**：动作前先调一次 `get_network` 记下返回的 `seq`，动作后 `wait_for_network({url_pattern, status, since_seq: <seq>})` 只认该序号之后发起的请求——否则可能把上一次保存的旧请求误判成本次成功。不传 `since_seq` 时退化为近 1.5s 回看，仅适合排查。
- `get_network` 默认只给 method/url/status/耗时；`with_body:true` 附带的是**响应体**（默认前 1000 字符，可用 `max_body` 调大），`with_headers:true` 附带请求/响应头（支持在读取时按需开启，无需重装钩子）；返回的 `seq` 是当前请求序号（供 `wait_for_network` 的 `since_seq` 用）。请求参数本身（如提交了什么 payload）看 console 日志、`evaluate` 读表单值或 `with_headers` 里的 content-type/头，不是 `body`。
- `js_grep` 可直接在页面已加载的外部/内联 JS 源码里检索字符串或正则（返回行号+上下文），或配合 `download:true` 将命中的 bundle 下载到磁盘交本地脚本分析。
- `clear:true` 读完清空，便于下一轮只看增量。
- 局限：`navigate`/刷新会重建页面，钩子由自动预装重新装上；安装前发生的请求/日志抓不到；不捕获 `sendBeacon`/WebSocket/EventSource；跨页面持续追踪不适用。

## 前端开发自测闭环（改完代码别直接交卷）

当用户正在本地开发前端页面（`localhost:*` / Vite / Next.js / webpack-dev-server），且本工具可用时：**改完代码后主动在浏览器里自测，确认无报错、渲染正确再交付**，不要盲写就交卷。

操作的是用户**当前已打开**的标签页，登录态、已点开的弹窗层级、Redux/Pinia 里的 Mock 数据全部保留——不需要（也不应该）重走登录与前置操作。改完代码后 HMR 会原地热更新，直接取证即可。

标准闭环：

1. **确认钩子**：navigate/new_tab 后钩子已自动预装，可直接操作；若是早就开着的页面，在**任何操作之前**先各调一次 `get_console` 和 `get_network` 装两种钩子（并记下 `get_network` 返回的 `seq`）。
2. **触发交互**：`outline` 拿 selector → `fill` / `click` / `press_key` 走一遍目标路径；异步的用 `wait_for` 等关键元素。
3. **读报错**：再调 `get_console` —— 重点看 `Uncaught TypeError`、React Hydration mismatch、缺 `key` 警告、Vue 的 patch 报错。
4. **验接口**（涉及提交/保存时）：提交前记下 `seq`，提交后用 `wait_for_network({url_pattern, since_seq})` 等本次请求完成；再 `get_network({with_body:true})` 看状态码是否 4xx/5xx 与**响应体**内容（要核对提交的参数看 console 日志 / `evaluate` 读表单值，`body` 是响应体不是请求体）。
5. **验渲染**：`get_element` 查校验文案/状态类名是否如期出现；样式/布局类改动用 `scrolling_screenshot` 截图**亲眼确认**（是否对齐、有无溢出撑破滚动条）。
6. 有问题则回到第 2 步重跑，全绿后再向用户交付并说明已自测通过。

注意：热更新有延迟，改完代码后先 `wait_for` 关键元素或短暂等待再取证，避免读到旧渲染结果。

## Arthas Web 控制台操控（mcp_browser_arthas_exec）

Arthas Console 是 xterm.js 终端(canvas 渲染、DOM 无文本、CSP 禁 eval),`snapshot`/`evaluate` 取不到结果,必须用本工具。

**⭐ 先查源码再发命令**:对某个类/方法/字段动手前,先在当前工作区 grep 源码确认——完整包名、方法重载/参数、字段拼写(避免 `sc`/`trace` 类名猜错空转);该类是否属于当前连接的 JVM(不同微服务互不可见,可 `sysprop sun.java.command` 核对);`trace`/`watch` 前搞清方法怎么被触发(避免空等超时)。读不到源码再 `jad` 反编译。

**行为**:同步阻塞,投递 `command` → 等命令跑完(输出静默且尾部现提示符 `[arthas@pid]$`)→ 返回本次纯文本(已剥离回显/提示符、不含历史)。

**参数与模式**:
- `read_only:true` — 只读当前终端 buffer,不发命令(探活/校准)。
- `interrupt:true` — 只发 Ctrl+C 中断卡住的前台命令(如挂着空等的 `trace`/`watch`),`command` 可空。**勿手动发 `q`**(=quit,会断整个 Web 会话)。
- 全屏刷新命令(`dashboard`/`monitor`/`watch -n`)**自动识别+取快照**,照常只传 `command`;想省几秒等待可显式 `snapshot:true`(配 `render_wait`,默认 2500ms)。
- `timeout` 默认 60s,`thread` 全量 / `trace` 首触发等更慢时加大。

**🚨 线上安全**:命令真实在目标 JVM 执行。按风险分档,逐档把关:

- **① 🔴 高危改动/进程级——工具硬拦截 + 二次确认**:`redefine`/`retransform`(改类字节码)、`stop`/`reset`/`shutdown`(动进程/卸载增强)、`sysprop` 写/`vmoption` 写(改配置)、`tt --play`(重放历史调用,会真实再触发业务、可能重复下单/扣款)。这些命令名会在 Arthas 页面**弹确认框**,取消则返回 `cancelled:true`,AI 无法绕过。弹窗在 Arthas 页面,该 tab 需在前台用户才看得到;须在 `timeout` 内点击,否则超时返回。
- **② 🔴 隐性副作用——AI 把关(命令名识别不了)**:`ognl`/`vmtool ... --express` 调 setter/静态方法/**有副作用的业务方法**(写库、发 MQ/RPC、改缓存、扣款/发券等)、访问会触发 lazy-init 的 getter/字段。执行前**先分析风险**(做什么/触碰哪些数据下游/是否可逆/影响范围)**再向用户确认**;不确定有无副作用时一律按高危,先读源码定性。
- **③ 🟠 可搞挂 JVM / 长 STW(老 JDK 尤甚)——执行前走标准流程**:下列命令依赖 JNI 本地库 / 堆遍历 / attach,虽不改数据,但在老 JDK 或高负载进程上可致 **进程崩溃 / 被探针摘除**。两种失败模式(实测均见过,别混为一谈):
  - **A. native 库崩溃**:`vmtool getInstances` 需加载 Arthas JNI 本地库,老环境(glibc/libstdc++ ABI 不兼容)会在 `dlopen` 初始化时 `free(): invalid pointer` 直接崩进程、打 dump。**实测** 1.8.0_65 反复触发;社区同款 [arthas#2839](https://github.com/alibaba/arthas/issues/2839)(1.8.0_202)命令结构一致、"一旦崩基本可复现"。反之较新 JDK(实测 1.8.0_452)对 `--express` 调 JDK 核心类 native 方法(如 `Runtime.maxMemory()`)会被 **OGNL stricter invocation mode** 拦下报 `IllegalAccessException ... under stricter invocation mode`——是被主动挡住,别硬试,改走下方替代。
  - **B. 全堆遍历 STW**:`getInstances` 底层堆扫描代价跟**堆大小**相关(与实例数无关),在内存高位 + GC 已吃力的进程上叠加一次 STW,停顿放大 → 命令超时 + ws 断开 → 存活探针拿不到响应 → 实例被重启/摘除。**实测** 高位 GC 进程(~2.9G 堆、young GC 极频)上命令即超时、ws readyState=3、实例被 down。
  - 同类命令:`vmtool forceGc`(走 JVMTI,老版本可能触发 agent 异常)、`heapdump`(全堆 dump,老 JDK+大堆致长 STW/OOM/崩溃)、`profiler`(async-profiler 靠 `AsyncGetCallTrace`+信号,部分老 JDK 有崩溃案例)。

  **标准作业流程(跑上述任一命令前逐步执行,不可跳步)**:
  1. **提醒摘流量**:明确告知用户「此命令可能致进程崩溃或被探针摘除,建议先把该实例从负载均衡摘除 / 停止流量再操作」,取得确认。
  2. **风险提示**:讲清做什么、是否可逆、影响范围(A 类崩进程不可逆需重启,B 类冻应用可能触发自动摘除)。
  3. **查 JVM 版本**:先 `version`(或 `sysprop java.version`)拿到确切版本号。
  4. **查下表判定**:命中「高危」行则默认不执行,先向用户说明并寻求替代;确需执行时按「缓解」列操作。

  **版本 × 命令 风险对照表**(⚠️ 阈值区分实测与经验,勿当绝对保证;拿不准一律按高危):

  | 命令 | 高危区间 | 相对稳(经验值,非保证) | 缓解 / 替代 |
  |---|---|---|---|
  | `vmtool getInstances` | **JDK 8 早期小版本**(实测 1.8.0_65 崩;社区 1.8.0_202 崩) | 经验上 8u252+ 较少见崩溃报告,但**非确证**;高负载进程仍可能 STW 摘除 | 读环境数据别用它 → `dashboard`/`jvm` 看内存 CPU;取已知静态引用用 `ognl @类@静态`/`getstatic`;找实例经已知入口 `watch`/`trace`;必须用时带 `--limit` 控量、避开高峰、先摘流量 |
  | `vmtool forceGc` | JDK 8 早期小版本 | 8u252+ 经验较稳 | 一般无需手动 GC;观测 GC 用 `dashboard`/`jstat` |
  | `heapdump` | 任意版本 + 大堆 / 高峰 | 小堆 / 低峰相对安全 | 避开高峰;能定位问题优先 `jmap -histo` 之类轻量方式 |
  | `profiler` | 部分老 JDK(有崩溃案例) | 较新 JDK 相对稳 | 短时采样、避开高峰;先在预发验证 |
- **④ 🟡 性能损耗/有残留——先说明再执行**:`trace`/`watch`/`monitor`/`stack`/`tt`(仅观测)(字节码增强,高频方法有损耗、残留监听器)。用完及时 `interrupt` 退出、`-n` 限次数;`sc *`/`sm *` 大范围通配全扫也可能卡住,尽量收窄匹配。
- **⑤ 🟢 只读 · 可直接执行**:`sc`/`sm`/`jad`/`thread`/`dashboard`/`session`/`version`/`sysprop` 读/`getstatic`/`ognl` 纯读(不调有副作用方法)/`vmtool` 读字段。⚠️ **不含 `vmtool getInstances`/`forceGc`**(见 ③)。

**前提**:Arthas tab 已 Connect、终端就绪(`url_match:"arthas-console"` 定位)。首次装/重载扩展后需**刷新一次** Arthas 页面,ws hook 才就位(否则报 `ws hook 未安装`)。

## 常见坑与约定

- **选择器先取证**：不要凭空猜 selector，先 `snapshot` 或 `evaluate` 查真实 DOM。
- **fill 后需触发事件**：工具已自动派发 input/change，并用原生原型 setter 穿透 React/Vue 受控组件劫持（受控表单填值不再被回滚）；对 contenteditable（富文本）走 execCommand 模拟输入。
- **evaluate 无需写 `return`**：裸表达式（`document.title`）、多行以表达式结尾、顶层 `await`（`await fetch(u).then(r=>r.status)`）都能直接拿到值——内部自动判包裹。**唯一例外**：多语句且以表达式结尾又无 return（如 `let x=1; x+1`）会得 `undefined`，改写成 `let x=1; return x+1` 即可。返回值经 `String()` 序列化，复杂对象请自行 `JSON.stringify(...)`。
- **拿到 `undefined` 不等于工具坏了**：`el.click()`/`el.dispatchEvent(...)`/赋值语句这类**本身就返回 undefined** 的代码，返回 undefined 是 JS 语义，与工具无关（换 `JSON.stringify` 包也没用）。要结果就在末尾追加取值表达式，如 `el.click(); document.querySelector('.modal') ? 'opened' : 'none'`；要看副作用（弹层是否出现等）用 `get_element`/`outline`/`scrolling_screenshot` 观测，别指望 click 的返回值。
- **evaluate 读页面对象靠 MAIN world**：主路径走 debugger、降级路径走 executeScript，两者都注入页面 MAIN world，故 `window.Ext`/`VueRouter` 等页面全局变量都读得到。**开着 F12 也能用**——扩展的 `chrome.debugger` 与 DevTools 可共存（已实测 `evaluate`/`press_key` 在 F12 开启时均正常）；仅在 attach 真失败时才自动走降级路径（同样 MAIN，仍正常）。读到 `undefined` 先排查该全局变量是否本就不存在（而非「桥不通」）。
- **截图**:`scrolling_screenshot` 返回图片文件路径(默认 `/tmp/screenshot_<ts>.png`),随后可用 Read 查看。缺省截可视区;`full_page:true` 整页长图;`selector` 只截该元素(可配 `frame` 截 iframe 内元素,超出视口的高元素也完整)。长图建议 `format:"jpeg"` 控体积。截图会激活 tab(抢前台)。
- **wait_for 超时**：默认 10s，慢页面显式加大 `timeout`。
- **内部页不可操作**：`chrome://` / `edge://` / `about:` 无法 snapshot/注入。
- **版本不一致告警(工具返回首行出现 `⚠️ 版本不一致`)**：桥与浏览器扩展不同代。**不阻断调用**,但此时的工具行为不可全信(新桥可能调到旧扩展没有的 action)。处置:让用户去 `chrome://extensions` 点 Browser Link Tool 的刷新按钮重载扩展;重载后告警自动消失。想看完整三端版本就调 `mcp_browser_connection_info`(只读,不碰页面),它直接给出 `verdict` 与 `problems` 清单。常见三种:扩展版本号与桥不符、扩展源码改了但没重载、skill 副本没跟着 `scripts/sync-skills-local.sh` 分发。
- **未连接报错**：若返回「No Chrome Extension connected」，说明 bridge 活着但浏览器扩展没连上——提示用户检查扩展面板是否「已连接」、bridge 是否运行（**这类不要自己重启 bridge**，是扩展侧的事）。
- **bridge 结构**：全机一个常驻 daemon(`mcp-server-bridge.mjs --daemon`,独占 48765/48766、与扩展保持长连接,日志 `~/.browser-link-tool/daemon.log`);每个 agent 会话拉起的只是轻量 client,每次工具调用是一次临时 HTTP 请求。daemon 不在/崩了,client 下次调用会**自动拉起**,别自己修。
- **`unreachable and could not be (re)started`**：client 已就地尝试拉起 daemon 仍失败——读 `~/.browser-link-tool/daemon.log` 末尾找原因(多半端口被别的程序占用或 daemon 卡死)。daemon 卡死可 `pkill -f browser-link-tool-daemon` 后重试一次(**只杀 daemon 是安全的**:各会话的 client 不受影响,下次调用自动重拉);仍失败就停下告诉用户。
- **🚨 桥不通时禁止改用其他浏览器工具**：不得切到 browser-use / Playwright / agent 内置浏览器等替代方案——它们不是用户眼前那个已登录的浏览器,登录态、tab、数据都对不上,查出来的结论不可信。修不通就停下告诉用户。
- **`Transport closed` / MCP 连接断——先自救一次,别干等用户**：只说明本会话与 client 的连接断了(client 被杀或宿主断开都可能),**别直接断言"client 被杀"**。自救**最多一次**:
  1. 启动**专属** client：MCP 配置 args 是本地 `mcp-server-bridge.mjs` 路径就 `node <该路径>`;是 npx 安装(args 为 `-y browser-link-tool`)就 `npx -y browser-link-tool`。**别去工作区里找脚本**,它不在业务仓库里。
  2. 走完 MCP 握手：`initialize` → `notifications/initialized` → `tools/list`。
  3. 先调只读的 `mcp_browser_connection_info` 探活,通了再经这条 stdio 继续 `tools/call`。
  - **断线前那次写操作(click/fill/navigate/set_* 等)结果未知,恢复后不自动重放**——先用 `snapshot`/`get_element` 等核对是否已生效,再决定要不要补做。
  - 自救失败(握手不通、shell 无法维持交互式 stdio 进程等):`kill` 掉**本次自起的那个 pid**,然后请用户重连本 agent 的 MCP(Claude Code `/mcp`;Codex/JoyCode 无重连入口则新建会话),不要转用其他浏览器工具。
  - **🚨 红线**：**严禁 `pkill -f mcp-server-bridge` 这类无差别杀进程**——杀不到 daemon(进程名已改),反而连带杀掉其他 agent 会话的 client,Codex/JoyCode 不会自动重拉,直接 `Transport closed`。用户要清理扩展面板「使用中的会话」里的某一行,只 `kill <该行 pid>`。
  - client 在宿主关闭其 stdio 时会自动退出;会话关了 client 还在 = 宿主没断开 stdio(Codex/JoyCode 的 app-server 常见),属宿主行为,不是桥的 bug。
