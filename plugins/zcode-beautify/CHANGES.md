# CHANGES.md — 动态壁纸（Wallpaper Engine 场景 / 视频壁纸）支持

> 基于 fork 上游 0.2.1（27d8699）。所有改动均为增量，静态壁纸原有链路保持不变。
> 0.3.0：场景壁纸 + 视频壁纸（.mp4/.webm 直接导入）+ 循环冻结看门狗 + ZCode 启动自动拉起 serve。

## 0.3.4 — 视频壁纸快速导入（4K 长视频秒级完成）

- **视频默认「快速导入」**：用 ffmpeg 流复制（`-c copy`）截取中段并去音轨，不重新编码。实测 408 MB / 4096×1890 / 60 fps / 5:42 的源文件 **1.3 s** 完成（旧版对 60 s 中段重编码，40 s 仍未完成）。
- **浏览器播放不了的源自动转码**：HEVC / VP9 / 10-bit / 非 420 像素格式等无法直接放进 MP4 播放，自动走 `x264 ultrafast + fps 30 + 最快缩放`，仍远快于旧链路。
- **「无缝循环」改为可选**：面板复选框 / CLI `--seamless`；只有勾选时才做交叉淡化重编码（默认 `<video loop>` 硬切循环，壁纸视频通常本身可循环）。
- 视频导入不再做黑屏/亮度自检（两次全量解码、纯参考信息），保留海报抽帧。
- 无缝链路本身也降帧到 30 fps（60 fps 源帧数减半）并使用最快缩放，失败时错误提示不变。
- 导入进度更直观：`hash → poster → done`（缓存命中 <1 s，其中 408 MB 文件哈希约 0.5 s）。

## 0.3.3 — 不再依赖 Wallpaper Engine：内置 WebGL 场景渲染

- **场景壁纸实时渲染（无需 WE）**：内置并 vendor 了 [WebWallGL](https://github.com/oneincase/webwallgl) 3.1.1（MIT，`vendor/webwallgl/`，单文件约 1.1 MB），在 ZCode 渲染器里用一个**跨源沙箱 iframe**（`sandbox="allow-scripts allow-same-origin"`，iframe 自身源为 `http://127.0.0.1`）解析并渲染 `.pkg` / 松散工程目录；场景自带的 SceneScript 只在 iframe 里执行，接触不到 ZCode 渲染器的 DOM / IPC。
- 新增 `liveScenes` 注册表（`~/.zcode/cli/plugins/data/zcode-beautify/live-scenes.json`）与 `/api/library` 的 `lives` 分组：导入后的场景像其他壁纸一样出现在壁纸库（⚡ 标记），支持切换 / 重命名 / 删除（删除只删登记，不动源文件）。
- serve 新增 `/wwgl/view.html`（引擎页）、`/wwgl/webwallgl.global.min.js`（引擎 bundle）、`/media/wwgl/<id>/…`（防目录穿越的资源路由；裸 `.pkg` 自动合成 project.json）。
- 导入引擎选择：`auto`（默认）→ 场景在**未安装 WE 时**自动走内置渲染，装了 WE 仍用原来的「录制循环」；`engine=webgl` 强制无需 WE，`engine=we` 强制录制。网页壁纸（`project.json` type=web）直接由内置引擎渲染。
- 内置渲染支持 `cover/contain`（postMessage 热切换，不会重新加载场景）、页面隐藏时暂停、30 fps + 自动画质；莫奈取色改用工坊 `preview.jpg`。
- **兜底顺序**：内置引擎源无效时依次尝试 `preview.gif`（动图）/ `preview.png|jpg|webp`（静态），至少壁纸能显示；裸 `.pkg` 导入前校验 `PKGV` 魔数，明显损坏的文件当场报错。
- GIF 成为一等壁纸类型：类型检测、壁纸库列表 / 重命名 / 删除、服务端 MIME 全部支持（CSS 背景直接播放动图）。
- 面板：导入区提示「场景由内置引擎实时渲染,无需 Wallpaper Engine」；完成后提示实时渲染；壁纸库动态分组显示 ⚡ 实时场景；监听 iframe 的 `wwgl-error` 显示失败原因。
- 安全 / 合规：WebWallGL 为 MIT，LICENSE 随 `vendor/webwallgl/` 一起分发；工坊素材版权归作者，插件只读取本机文件、不重新分发。壁纸脚本运行在 localhost 源，无法访问 ZCode 渲染器全局对象。

## 0.3.2 — 设置面板卡顿 / 动态壁纸导入卡死修复

- **设置面板不再卡顿（根因）**：serve 模式改为 `GET /media/wallpaper` 流式提供图片，注入脚本里只放一个小 URL。此前每次拖动模糊/压暗滑杆、切换「UI 莫奈取色」都会把整张壁纸的 base64 data URI（数 MB）经 CDP 重推进渲染进程并同步写入 localStorage，主线程被卡住。现在一次设置推送只有几 KB（实测 /api/config 2–5 ms）。
- **取色不再阻塞服务**：新增 `src/core/monetWorker.ts` + `dist/monetWorker.js`，Jimp 解码与 Celebi 量化在工作线程执行；取色采样合并为一次遍历并降到 16k 像素。此前解码 12MP 图片会独占 serve 事件循环约 1.3 s，面板/进度轮询全部停摆。
- **先出壁纸、后出配色**：更换图片/导入壁纸时先用壁纸 URL 立即推送（无配色也可显示，走原生半透明兜底），取色完成后再补一次 Monet 配色；大图换壁纸接口实测 56 ms 返回（此前需等服务端解码完）。
- **大文件哈希不再卡死/OOM**：`computeHash` 从 `readFileSync` 改为流式分块 MD5（异步），GB 级 `.pkg` 不会再把整个文件读进内存；工坊目录清单增加内容哈希预算，避免扫描数百 MB 纹理。缓存哈希格式保持不变，已有缓存仍命中。
- **导入失败/卡死修复**：
  - WE 渲染窗口标题每次导入唯一（`WE_Render_<pid>_<seq>`），残留窗口不会被误当成新窗口录制；等待时间 15s → 30s 并给出中文排查提示。
  - 新增「取消导入」按钮与 `/api/import-cancel`、15 分钟硬超时；AbortSignal 贯穿 ffmpeg/PowerShell，取消后立即杀掉进程。
  - 中断导入留下的 `loop.mp4.tmp.mp4` / `raw-*.mp4` 会重试删除（Windows 句柄延迟释放导致 EBUSY），并在下次导入时清理 30 分钟前的残留。
  - 海报抽帧失败不再判定整个导入失败（回退到第 0 帧，最终可无海报）；黑屏自检与抽帧并行；录屏超时放宽到 `2×时长+120s`。
  - 面板显示已用时长、阶段长时间不变提示、服务断线 10 次后停止轮询、导入完成/失败后刷新壁纸库；文件选择器 190s 无响应自动解绑并提示直接粘贴路径。
- **媒体 MIME 修复**：`sendMediaFile` 之前用不带点的扩展名查表，导致所有文件（含场景循环视频）以 `application/octet-stream` 返回；现在 `.jpg/.png/.webp/.bmp/.gif/.mp4/.webm` 均返回正确类型。

## 0.3.1

- **快捷方式 CDP 标志自动持久化**：新增 `src/core/shortcuts.ts`，扫描桌面（含一层子文件夹、OneDrive 重定向）、用户/全局开始菜单、任务栏固定区的 `ZCode*.lnk`，自动补 `--remote-debugging-port`；接入 `launch` 命令与 MCP bootstrap（每次 ZCode 启动自愈）。上游同名提交只有文档，此为实现。
- **serve 数据目录统一**：MCP 启动的 serve 不再继承插件级 `ZCODE_BEAUTIFY_DATA_DIR`（`<plugin>@<marketplace>` 目录），手动/自动启动共用默认数据目录——修复"重启后面板壁纸库为空"。
- **壁纸库重命名/删除**：场景条目改名存 `name.json` 附属文件（不影响缓存身份），两段式删除，正在使用的条目拒绝删除；库列表不再按 `wallpaper*` 前缀过滤（修复"重命名后图片消失"）。
- **子进程不再弹终端窗**：统一 `windowsHide`（`src/core/exec.ts` 共享 helper，替换 5 处重复包装器）。

## 功能概述

- 支持导入 Wallpaper Engine **场景壁纸**（`.pkg` 或含 `project.json` 的工坊目录）：
  WE 专属窗口渲染 → ffmpeg ddagrab 录制 → 交叉淡化无缝循环 → 本地缓存 → 注入 `<video>` 动态背景。
- 静态图片壁纸流程、面板、CLI、MCP 行为不变；场景壁纸复用同一注入层（增量字段）。

## 新增模块（src/core/）

| 文件 | 职责 |
|---|---|
| `wallpaperType.ts` | 输入类型检测（image/scene/video/web/unknown），覆盖真实工坊目录的多种 project.json 布局（含无 type/file 字段、资产在 files/ 子目录的情况） |
| `dependencyCheck.ts` | WE 检测（运行进程 → 注册表 → libraryfolders.vdf → 多盘扫描 → PATH）；ffmpeg 检测（PATH 或 `ZCODE_BEAUTIFY_FFMPEG` 环境变量覆盖，版本 ≥5.0 校验，ddagrab 需要）；安装引导文案 |
| `weLauncher.ts` | WE 专属窗口开关：`-control openWallpaper -playInWindow`；窗口等待/定位（EnumWindows 精确匹配 + SetWindowPos，实测客户区）；关闭走 `-control closeWallpaper`（spawn 句柄不可靠，仅诊断用） |
| `recorder.ts` | ddagrab 捕获（置顶窗口 → `hwdownload,format=bgra → crop → scale` → libx264）；blackdetect/signalstats 黑屏自检 |
| `loopProcessor.ts` | 无缝循环：`crossfade(尾部淡出, 开头淡入) ++ 主体` 构造，首尾帧严格相等（SSIM 实测 0.999996）；`-movflags +faststart -an` |
| `cacheManager.ts` | 内容寻址缓存（MD5 of 内容/清单 + opts），`~/.zcode/cli/plugins/data/zcode-beautify/scenes/<hash>/loop.mp4`；LRU（mtime 记账，NTFS atime 默认禁用不可依赖）10GB 上限 |
| `media.ts` | serve 模式媒体端点实现（HTTP Range 206，全区间/后缀/开区间） |
| `scenePipeline.ts` | 端到端流水线 importScene()：detect → deps → cache → open → record → loop → poster → save → LRU；每步 onProgress |

## 修改文件

- `src/core/cdp.ts`：`InjectionPayload` 新增 `videoSrc`；bootstrap 脚本支持 `<video>` 层（autoplay/loop/muted/playsinline，`document.hidden` 暂停/恢复，视频跳过 localStorage 持久化）；reset 清理 video 状态。**图片路径行为不变。**
- `src/core/inject.ts`：`BeautifyConfig` 新增 `sceneVideoUrl / mediaType / sceneHash / apiPort`；`buildPayload` 支持 video 源；新增 `buildInjectScript` 便捷封装。
- `src/core/session.ts`：`applyWallpaper` 自动识别场景输入并路由到新 `applySceneWallpaper`；`buildPayloadFromConfig` 视频分支（Monet 取色来自 poster.jpg，视频走 http 流）。图片应用逻辑等价重构（baseConfig 提取）。
- `src/core/scenePipeline.ts`：`resolveSceneInput` 接受 `.pkg`、壁纸目录、或目录内任意文件（文件对话框场景下向上查找 project.json）。
- `src/core/server.ts`：新增 `POST /api/pick-scene`（原生文件对话框，供面板「选择并导入」使用）、`POST /api/import-scene`（后台任务）、`GET /api/import-status`、`GET /api/library`（image/scene 分组）、`POST /api/apply-wallpaper`（按 hash 或 path）、`GET /media/scene/<hash>.mp4`（Range）；注入会话透传 videoSrc。
- `src/panel/panelScript.ts`：新增场景导入（「选择并导入…」按钮调起原生文件选择器 + 路径输入 + 进度条 + 失败依赖引导「已安装，重试」）、壁纸库分组列表。原有滑杆/开关不变。
- `src/cli.ts`：新增 `apply-scene` 子命令。
- `src/mcp/server.ts`：新增 `import_scene_wallpaper` 工具；`set_background` 自动识别场景输入；导出 `TOOL_NAMES` 注册表。
- `commands/beautify.md`：支持「导入场景壁纸」意图与依赖引导说明。
- `package.json`：devDependencies 增加 `tsx`（验证脚本运行器；构建产物不含）。

## 关键技术事实（详见 docs/spike-notes.md）

- crop 必须在 `hwdownload` 之后（d3d11 帧上 crop 被静默忽略）。
- ddagrab 抓合成屏幕：录制期间必须把 WE 窗口置顶。
- WE `-playInWindow` 窗口标题=参数值，但窗口归属已运行实例，关闭必须走控制命令。
- 原任务包的淡化滤镜链会丢弃 overlay 帧（overlay 随主输入结束），已替换为数学上首尾相等的构造。
- 渲染器 video 走 http://127.0.0.1 流（file:/// 不可靠、data URI 超配额）。

## 回滚方式

- 单文件独立，`git revert` 或按上表删除新增文件、还原修改文件即可。
- 缓存数据在 `~/.zcode/cli/plugins/data/zcode-beautify/scenes/`，删除该目录即完全清除动态壁纸缓存。
- 新增配置字段（mediaType/sceneHash/apiPort/sceneVideoUrl）均为可选，旧配置文件无需迁移。

## 验证

各任务验证脚本位于 `test/t*-verify.ts`（`npx tsx test/tX-verify.ts` 运行）。
T3/T4/T8 需要本机装有 Wallpaper Engine 与 ffmpeg（或设置 `ZCODE_BEAUTIFY_FFMPEG`）。
