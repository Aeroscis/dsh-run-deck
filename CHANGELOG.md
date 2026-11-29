# 更新日志

格式参考 [Keep a Changelog](https://keepachangelog.com/zh-CN/1.1.0/)，版本号遵循 [SemVer](https://semver.org/lang/zh-CN/) 规范。

发布渠道：npm [`@aeroscis/dsh-run-deck`](https://www.npmjs.com/package/@aeroscis/dsh-run-deck) · 源码 <https://github.com/Aeroscis/dsh-run-deck>

## [未发布]

版本号仍是 0.1.4，尚未发布；这些改动先进仓库，等下次发版一起放出去。

### 新增

- **`action=list` 与 `action=validate`**：两个只读动作。`list` 给出每个项目里全部条目的 id、
  命令行、是否长驻、该条目最近一次运行的状态；`validate` 用同一份数据，重点报出读清单时的告警
  （坏 JSON、字段类型不对、`buttons[]` 指向不存在的条目）。此前工具描述里写着"先 list"，
  但 `action` 的枚举里没有 `list`，照着描述调用会被参数校验直接打回，只能自己去翻
  `.dsh/run-deck/run.json`——描述与实现现在对齐了。
- **`create` 支持 `args` 数组**：给了 `args`，`command` 就只是程序名、不再按空格拆分，
  所以 `powershell -Command "Get-ChildItem | Select-Object Name"` 这类带引号和管道的参数能原样
  到达子进程。只有一行命令解析不了时才需要它，写清单依然是同一个文件。
- **`create` 支持 `id` / `cwd`**：不用再建完手改 JSON 才能给条目一个可读的 id。
- **`run` 支持 `env`**：本次运行临时叠加的环境变量（优先级高于清单里的 `options.env`），
  只影响这一次、不写回清单。`CTENO_HOME=<临时目录>`、`PORT=5199` 这类"换一下验一验"有了入口。
- **全文日志**：每条 run 的输出追加到 `<pluginDataDir>/logs/<runId>.log`，`run` / `logs` 的结果里
  带 `log_file`；`logs` 接 `offset`（+ `log_chars`）可接着往后读。内存里的尾巴只有 400 行，
  长输出（`pnpm install` 500+ 行）里真正的原因往往在中间。

### 修复

- **含空格的参数一直没能真正传到子进程**：`cmd /d /s /c "<命令行>"` 把整条命令当作**一个**
  argv 交给 node-pty，而 node-pty 的 `argsToCommandLine()` 会再给这个含空白的参数加一层引号、
  并把里面的 `"` 转义成 `\"`。`cmd` 只剥最外那一层，于是
  `python p.py "two words"` 的子进程实际收到 `["\"two", "words\""]` 两个参数，
  `powershell -Command "Get-ChildItem | …"` 直接 parse error。
  这条从第一版起就存在（多数启动脚本刚好没有带空格的参数，所以没被发现），
  现在 Windows 上把命令行写进一个临时 `.bat` 再执行：node-pty 只传一个不含空白的路径，
  引号由 `cmd` 在批处理内部按普通规则解析。实测 `"two words"`、`-Command "… | …"` 都能原样到达。
  临时脚本落在 `<临时目录>/dsh-run-deck/`，进程结算后立刻删除，启动时顺带清理一小时前的残渣
  （宿主被强杀时来不及删）。POSIX 不受影响，仍是 `<shell> -c <命令行>`。
- **后台条目进程已退出、状态仍是 running，把重跑挡住了**：脚本自己 exit 1 之后记录犟在 running，
  `run` 回 `[running]`，再点同一颗按钮被"已经有一个进行中的运行"拒绝，必须先 `stop` 一次才能重来；
  界面上那颗按钮也一直转圈。原因有两条：`handle.done` 可能一直不落定（宿主先收掉 PTY 句柄），
  或者抓手已被收走而记录没转状态。现在按两层对账：`reapStaleRuns()` 处理"抓手不在 / 已结算"，
  `reconcileRuns()` 再问一次执行缝（`inspectForeground()` 在没进程的终端上返回 `undefined`），
  `startRun` 前跑完整对账。探测**只在明确拿到 `undefined` 时才结算**：抛错一律当作"不知道"，
  宁可多转一圈也不能把真在跑的服务判死。
- **`create` 静默丢掉不认识的参数**：传 `args` 会被整段吞掉，落盘只剩 `{"command":"python"}`，
  没有报错也没有告警。现在多余的键直接报错、点名是哪个、并列出受支持的参数；
  `args` 不是字符串数组也报错，而不是悄悄变成"没有参数"。
- **纯中文 label 的条目 id 全落到 `task`**：`诊断：锁与进程` 与 `构建` 都派生成 `task`，
  第二个才变成 `task-2`，按钮和命令里分不出哪条是哪条。现在没有 ASCII 字母数字的 label
  派生成 `task-<6 位散列>`——按 label 稳定、互不相撞；ASCII label 的派生结果不变。
- **按钮密度与按钮覆盖是所有工作区共用的**：`layout.json` 早先把 `density` 和 `buttons`
  平铺在文件顶层，于是"紧凑/完整/仅图标"一改就是全部项目一起改，而不同项目的条目数量
  本来就不一样；`buttons` 还按 entry id 索引，`port`、`mode` 这类同名 id 在一个项目里
  收起，另一个项目那颗也跟着消失。
  现在文件按项目根目录分组（`projects["<项目绝对路径>"]`），密度和按钮覆盖都只作用于
  该项目；顶层新增 `defaultDensity` 作为"没单独选过的项目"的缺省档。旧的平铺文件读进来
  不丢设置：顶层密度变成缺省档，顶层按钮覆盖进 `*` 桶（对所有项目生效，直到某个项目写入
  它自己的覆盖，两者按字段合并）。`/density`、`/button`、`/reorder` 都接受 `projectRoot`
  来决定写给哪个项目，界面每次写回都带上当前焦点项目。

### 改进

- **`wait_ms` 上限从 30 秒放宽到 120 秒**：一分多钟的构建现在一次调用就能等到结果，
  不必连调三次 `logs`。
- 工具描述补上 `list` / `validate`、`create` 的两种命令写法与 `args` 的关系、
  `ready_pattern` 与 `problemMatcher.background.endsPattern` 是同一件东西、
  以及"进程退出的条目不会挡住重跑"。
- README 的工具表补 `list` / `validate` / `args` / `id` / `env` / `offset` / `log_chars`，
  并说明全文日志的落点。

### 变更

- **`+` 面板常驻一句红字提示「不想自己填」**：教用户直接对 agent 开口那句话原先只写在
  标题旁 `?` 展开的介绍框里，不展开就看不到。现在在候选区里、紧跟「用下面的通用模板，
  或者直接自己填」之后常驻一行加粗红字（`.__ru_agentTip`，用报错红），把那句话压成一句：
  对 agent 说「帮我加一个跑 dev server 的按钮」，它会写进同一个 `run.json`；改已有条目到
  `☰`「管理」点「编辑」，或让它直接改这个文件。`?` 里的长版（`.__ru_helpAgent`）保留原文与
  加粗框样式，**但不染红**：红字只用在常驻位抢注意力，用户已主动点开的帮助框里再染红只会
  稀释重点。中英两套文案都补齐（面板短版 `createHelpAgentShort` / 帮助长版 `createHelpAgent`）。
- **新增 `screenshots.json` 与 `assets/screenshots/bar.png`**：插件市场详情页的截图，画面是输入框上方的启动条。
  声明放在本仓库，换图推自己的仓库即可、不用再提 PR；这两个文件不进 npm 包（市场从 GitHub 读取）。
- **新增 `assets/icon-180.png` 与 `market/Aeroscis__dsh-run-deck.yml`**：集市条目的 `icon` 字段
  要一张 GitHub 托管的位图（SVG 不收），此前这条没有 `icon`，卡片一直退回作者头像。
  图片是本仓库里的源文件，生效的那份在 awesome-dsh-plugin 仓库，两边要同步。同样不进 npm 包。

## [0.1.4] - 2026-11-28

### 新增

- **`action=logs`**：按 `run_id`（或 `entry_id` 取该条目最近一次运行）返回最近几行输出，
  `lines` 默认 60（最多 400）。`run` / `logs` 都可以带 `wait_ms`（≤30 秒）先等进程退出或就绪，
  再返回最终状态与输出。模型此前没有任何办法读子进程输出，只能靠端口探测和宿主日志猜
  "脚本为什么没起来"；这是排错耗时最长的环节。
- **`run` 支持 `project_root`**：只在该目录的清单里解析 `entry_id`，不再要求这个项目先被
  扫描成已加载项目。在别的目录建一条对照条目再跑，不会直接回"找不到 id"。

### 修复

- **工具结果只剩 `[running]`**：`output.render` 早先只拼 `label [status]`，`run_id`、命令行、
  cwd、退出码、输出全被丢掉——`stop` 因此无法调用，只能翻宿主日志找 id；`create` 也被显示成
  "正在跑"。现在成功结果写全 `run_id` / `status` / `project_root` / `command_line` / `cwd` /
  `exit_code` / `signal` 与最近输出，`create` 明确写"只写清单，未启动"。
- **几毫秒就退出的脚本丢掉全部输出**：`handle.done` 一落定就结算并删掉输出抓手，而输出轮询是
  800ms 一次，于是失败脚本的 stderr 还没被取走就没了。现在先驱动一次轮询取走最后几行，再结算。
  `run` 的返回体因此能直接带上 `exit_code` 和最后一屏输出。
- **没配 `problemMatcher.background` / 没写 `beginsPattern` 时日志刷告警**：前者每来一行输出就记
  一条"这条没有 problemMatcher.background"，后者把"没配 beginsPattern"误报成"beginsPattern
  无法编译"。现在两者都不再告警，只有正则真的编译不过才记一条（且每条 run 只记一次）。

### 改进

- 工具描述补上五条容易踩的事实：entry id 只属于某个项目的清单、cwd 默认是项目根目录、
  `create` 只写清单、`run_id` 要留着给 stop/rerun/logs、清单可能被 `.gitignore` 忽略。
- README 的工具表补 `logs` 与 `wait_ms` / `lines`，并说明 `endsPattern` 单独存在是合法写法。

## [0.1.3] - 2026-11-18

### 新增

- **输出卡字号**：钉住或悬停出现的输出卡，卡头多了一组 `A−` / 当前字号 / `A+`
  （9–18px，默认 11px）。调的是终端转发过来的那段输出；卡片宽高按同一比例缩放，
  字大了窗口跟着变大，不是把同样大的窗口塞进更少的行。中间那颗数字点一下回到默认档，
  加减到头时按钮变灰。字号记在浏览器本地（`dsh-run-deck.outputFont.v1`），刷新后仍在。

### 修复

- **三档密度之间字号与图标忽大忽小**：紧凑档早先把胶囊字号降到 12px，图标跟着一起缩，
  而完整档与仅图标档是 13px——同一批可运行项目换个档位，名字和图标就换一个尺寸。
  现在密度只收紧盒子（22px 高、内边距 0 6px、间距 4px）和文字截断（8 字），
  字号由 `--ru-btn-font`（13px）、图标由 16×16 的定尺框统一，三档一致；
  emoji 图标本身宽度不同也不再让胶囊宽度跳动。仅图标档因为没有文字、胶囊会变成
  横向扁条，左右内边距收到 5px：静止时正好是 26×26 的正圆，与另外两档同高。
- **切档位时右侧固定钮也跟着变**：密度规则原本挂在"条里的所有胶囊"上，于是 ☰ / + / ⚙
  与左侧模式钮一起被缩到 22px 高、内边距 6px，条自身的内边距和间距也跟着档位改——换个
  模式，这几个控件的大小和位置都动了。现在密度只作用于内容区（`.__ru_grow` 里的项目按钮），
  条的 padding/gap 与所有固定钮在三档里完全一致。
- **按钮密度点一下又自己跳回去**：条左侧那颗循环钮早先只改界面本地状态，没写回宿主；
  而每 2.5 秒一轮的 `/state` 会把 `layout.json` 里的旧档位带回来覆盖它，于是
  「从仅图标切到完整信息」过几秒就自己变回仅图标——看起来像全自动，其实是被轮询盖掉了。
  现在点钮同时写回宿主（`/density`），并且在宿主确认之前不让轮询覆盖本地档位。
  `⚙` 面板里选密度走同一条路：立刻高亮，不再等下一轮轮询。

## [0.1.2] - 2026-11-15

### 新增

- **插件市场展示元数据**：`locale/en.json` 与 `locale/zh.json` 提供 `meta.title` 与
  `meta.description`，`icon.svg` 提供图标；`exports` 增加 `./locale/*.json` 与 `./icon`，
  `files` 一并收录。装好后插件详情页显示「运行配置 / Run deck」，而不是退回包名与默认图案。
- **CI**：`check.yml`（push 到 main 与 PR 跑 `npm ci` + `npm run check`）与
  `publish.yml`（推 `v*` 标签核对版本、跑检查后 `npm stage publish` 送审）。

### 修复

- `publish.yml` 不再给 `setup-node` 传 `registry-url`：它会生成带
  `_authToken=${NODE_AUTH_TOKEN}` 的 `.npmrc`，仓库没有该变量时 npm 先拿空 token 认证并报
  `E401`，轮不到 OIDC 受信任发布。另加一步自检：OIDC 请求地址缺失时直接失败。

### 说明

- 本版没有运行时改动：插件行为与 0.1.1 相同，变的是市场元数据与发布流程。
- `check-pack` 增加一条校验：locale 的标题/描述、图标的大小与内容、以及 `meta.detail`
  声明的文件必须真实存在，避免装出来的详情页缺图或退回包名。

## [0.1.1] - 2026-11-14

首个发布版本。

### 新增

- **输入框上方的浮动按钮条**：按当前会话所属项目的 `.dsh/run-deck/run.json` 显示启动项。
  点一下开跑，正在跑时再点即停。条随会话切换自动换成该工作区的按钮。
- **三档密度**：完整（图标 + 任务名）/ 紧凑（图标 + 截断名）/ 图标。宽度不够时按这个顺序降档，
  仍放不下的进右侧溢出菜单。选择结果记在本机，重开仍在。
- **状态点**：正在跑显示琥珀色呼吸点，就绪后变绿，停止中变红。tooltip 里同时写出状态。
- **输出悬浮卡**：鼠标放到正在跑的按钮上，上方浮出最近约 200 行输出，拿开即消失。
  卡头图钉可以钉住；脚本输出的颜色会一并画出来。
- **管理面板（`☰`）**：拖动调按钮顺序、把按钮钉到条上或收起、编辑条目、删除条目。
  编辑是原位替换清单里那条任务，注释与排版保留。
- **新建面板（`+`）**：读当前项目 `package.json` 的 `scripts` 给出候选，也支持复制已有条目。
  提交前逐项校验（坏正则、不存在的工作目录、非法环境变量名、重复 `id`、指向不存在条目的
  `onReady`），不通过就拒绝写入并说明原因。项目还没有清单时会连清单一起创建。
- **`run-deck` 工具**：模型侧可直接按 `id` 跑 / 停 / 重跑，也可以用 `action=create`
  让 agent 帮你加按钮，效果与在 `+` 面板里新建一致。
- **`runOn: "folderOpen"`**：声明的条目在 DSH 启动后自动跑，不需要点按钮。
- **`promptString` 输入**：没有默认值的条目，点跑时先弹填值面板，填好才起进程；
  命令与工具调用则必须带上 `inputValues`。
- **`serverReadyAction`**：就绪后把地址交给浏览器打开，每个地址只打开一次。
- **`onReady`**：就绪后自动接另一个条目，效果显示为 `→ <id>（onReady）`。
- **启动失败面板**：跑或停失败后出现 `⚠ 启动失败`，点开是宿主返回的原话，可整段复制。

### 说明

- **执行走真 PTY**：`npm run dev` 这类前台脚本要靠 Ctrl+C 触发自己的清理逻辑，
  后台任务收不到这个信号。停止按钮发的就是 Ctrl+C，投递不到时再终止整棵进程树。
- **配置照抄 VS Code `tasks.json`**：`tasks[]`、`inputs[]`、`label` / `command` / `args` /
  `options` / `problemMatcher` / `serverReadyAction` / `presentation` / `group` 的含义一致。
  只做三处增量：`buttons[]`、`onReady`、`id`。
- **命令只有一个来源**：所有接口只接受 id 指针，命令本体永远是项目清单里的字面量。

### 兼容性

- 验证于 DSH `0.2.2-rc.3`，插件代码无需改动。
- `engines.dsh` 与 `@deepseek-ai/dsh*` 的 peer 范围统一为 `^0.2.1-0 || ^0.2.2-0`。
  不写死具体预发布号：宿主判定时开着 `includePrerelease`，`^0.2.1-0` 覆盖同主次线上的后续预发布。
- 宿主能力缺失时逐项降级，任何一项缺失都不会让插件加载失败。没有执行通道时浮动条照常显示，
  设置面板会说明按钮跑不起来。
