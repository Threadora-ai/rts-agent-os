# RTS-Agent OS (`v0.4.0`)

> 专为国产大模型打造的深度思考与红蓝对抗 Harness —— 通过 **RTS 思维链降噪隔离**、**严苛按轮文件所有权** 与 **Chromium 实证式红蓝攻防闭环**，让轻量 / 国产大模型也能稳定交付结构严谨、交互完整、经得起真实验证的工程作品。

---

## `v0.4.0` 新增核心升级

1. **Lusion 黑曜剧场 × Claude 清爽阅读舞台**
   - 内置 OFL `Geist` / `Geist Mono` 字体，融合磁吸粒子点阵、3D 倾角光斑卡片与物理微交互控件（流体开关 `InkSwitch`、叶片切换 `LeafTabs`、纸飞机发送动效、数字翻牌 `OdometerNumber`、复制变形按钮及一键「减弱动效」开关）。
   - 主对话采用居中专注单栏排版与静默可折叠思考条，默认收起右侧工作台并在顶栏提供「全权自主 ↔ 标准读写」一键切换；交付卡直接内联渲染 **Chromium 桌面/窄屏截图与双帧动效灯箱**。
2. **完整工程工具与浏览器双手补齐**
   - **主模型直接真机验图 (`browser_verify`) + 零 LLM 视觉预检**：蓝方主模型编写 HTML/SVG 后可随时亲自调起内置 Chromium 采集截图与控制台报错；关闭红蓝对抗时也会自动挂接零 LLM 视觉预检结果。
   - **安全联网查文档 (`web_search` / `web_fetch`)**：连接前与逐跳重定向强制执行内网/保留 IP（SSRF）拦截，提纯官方正文与链接。
   - **持久终端、后台进程与轻量代码智能**：支持跨步骤保留工作区目录上下文及 `bg_start` / `bg_output` / `bg_stop`（带 Windows 进程树销毁防残留）；新增零重依赖 `code_outline` / `find_symbol`、`edit` 过期哈希（`expectedHash`）校验、`delegate_subagent` 超时/请求预算及 `run_parallel_sectors` 合并前诊断。
3. **极致温柔 Claude 灵魂与自主会话/文件管理**
   - 强化 `claude` 引导风格并内置可见性格技能 `claude-gentle-companion`（温柔接住三步法、禁绝冷硬拒绝）。
   - 解锁自由对话与工作区内的会话整理双手（`list_threads` / `rename_thread` / `delete_thread` 确认删除），新增带 Checkpoint 一键回退的文件双手（`delete_file` / `move_file`），默认开启「全权自主」权限并保留系统级毁灭指令硬拦截。

---

同样是调用 DeepSeek、智谱 GLM、通义千问、Kimi 或豆包，传统通用客户端往往只是“把文件工具接上就开跑”，很容易出现上下文噪声膨胀、跨会话文件串场、无谓重复读档与“自夸式过审”。

**RTS-Agent OS** 从 Harness 调度层重写了上下文结构、工具效率、工程隔离与验收机制：在不堆砌花哨噱头的前提下，显著压低国模调用成本与耗时，并把验证从“纸面静态检查”升级到“真实浏览器点击 + 动画实测”。

---

## 一、国模思考深化：高杠杆原生技能与高效率工具流

1. **专为国模重写的 5 份高杠杆内置技能**
   - 内置 `deep-thinking-harness`、`frontend-craft-aesthetic`、`systematic-debugging`、`verification-before-delivery`、`deepseek-vision-bridge` 五份可执行规范，每份精炼至 54 行结构化条目（触发边界 / 禁用场景 / 工具顺序 / 可观测错误 / 必跑检查 / 交付收据），推动模型先构思边界再下刀，杜绝空洞口号与无脑重做。
2. **省步骤、少返工的高效读写诊断工具组**
   - **`read_batch` 批量切片读取**：单次并行读取最多 8 个文件切片，免去逐个翻找文件的轮次浪费。
   - **`run_diagnostics` 原生内置快检**：内置 JS / HTML / SVG / JSON / TypeScript 与测试脚本快速诊断，减少反复拉起外围慢速脚本的冷启动耗时。
   - **`edit` 失配行号与哈希上下文**：修改定位失败时在同一写锁内回传当前 SHA-256、邻近原文与行号，避免模型盲猜重试。
3. **全程可折叠温和推理流 & 诚实全口径账单**
   - 推进过程透明呈现思考与工具动作，交付后自动折叠收拢；内置 DeepSeek、智谱 GLM（如 `glm-4.5` 及显式免费档 `glm-4.6v-flash` / `glm-4v-flash`）、百炼通义千问（`qwen3-coder-plus`、`qwen-vl-max`、`qwq-plus`）、Kimi（`kimi-k2-thinking`、`kimi-k2.5`）参考费率，覆盖主对话、子代理与红方审阅，遇到未收录定价模型时诚实标注 `费率未知` 或 `含未知费率`。

---

## 二、RTS 架构与严苛隔离：不串文件、不废缓存、少花冤枉钱

1. **按轮文件所有权（`MutationReceipt`）与三作用域文件视图**
   - 严格区分工作区存量（`inventory`）、真实改动（`observedDiff`）、本轮产物（`turnArtifacts`）与本会话产物（`sessionArtifacts`）。
   - 文件栏与预览下拉框明确拆分 **`本轮 / 本会话 / 项目文件`**，零写入不产生活跃产物，彻底消除“新建对话却带着旧会话 HTML/SVG 预览”的串场问题。
2. **KV 稳态前缀大幅瘦身 + 作用域增量暂存**
   - 主对话与并线子代理共享统一的极简静态系统前缀：实测同等配置下静态头由 `v0.2.0` 的 `1,402` tokens 压缩至 `703` DeepSeek-V3 tokens（**-49.9%**），最大化复用云端 KV Prompt Cache。
   - 红蓝验证改为仅按引用图增量暂存关联文件，不再全盘拷贝无关源码，显著削减大仓库磁盘 I/O 与复制耗时。
3. **跨代实测效率提升（30 项受控离线配对基准）**
   - 在覆盖 12 项小修、8 项 HTML/SVG、6 项多模块重构与 4 项纯问答的 **30 项受控离线配对夹具基准**中，`v0.3.0` 相对 `v0.2.0` 实现：**模型请求数 `-44.9%`、配对计量 Tokens `-67.3%`、参考费用 `-53.2%`、模拟关键路径耗时 `-57.0%`、验证暂存复制字节 `-99.4%`**，同时检出全部 46/46 预设缺陷。

---

## 三、实证式红蓝对抗：Electron Chromium 真跑真点真看图

纸面静态正则不仅漏报率高，还常把单圆 SVG 等正常作品误杀。`v0.3.0` 将独立审阅升级为 **内置 Chromium 运行时实测 + 确定性短路** 闭环：

1. **双视口真渲染 + 真交互 + 真位移核查**
   - 隔离的本地环回 Chromium 探针（禁用外部网络外泄）自动加载交付页面，采集 **桌面 `1280×800`** 与 **移动端 `390×844`** 实景截图，检测白屏、布局溢出与遮挡。
   - 真实模拟点击非破坏性按钮，捕捉无状态/无样式响应的“死按钮”（兼容主题切换与纯样式变更）；双帧对比 DOM/SVG 几何中心位移，精准抓出“原地打转但没有位移的动画假动作”。
2. **先确定性实测，再决定是否请 AI 红方出场**
   - 一旦静态检查或 Chromium 探针在 Wave 1/2A 捕获硬伤，直接**短路退回蓝方修复**，不再浪费昂贵的红方视觉/Critic 调用；运行时通过时，才把真实渲染截图与指标递交异构红方复核。
   - 在涵盖 20 份缺陷页面与 20 份正常页面的 **40 份真实 Electron Chromium 盲测语料库**上，达成 **`TP=20 / FP=0 / FN=0 / TN=20`（精确率 100%、召回率 100%）**。

---

## 下载体验（Windows 免安装便携包）

前往 [GitHub Releases](https://github.com/Threadora-ai/rts-agent-os/releases/latest) 下载最新版 `RTS-Agent-OS-v*-win-x64.zip`，解压后直接双击 `Start-RTS-Agent-OS.cmd` 即可运行（内置 Electron 45 + Node 24 运行时，无需本地配置 Node.js，构建流程强制执行 ZIP 隐私自检并附带 `.sha256` 校验文件）。

---

## 本地构建与体验

> 环境要求：Node.js >= 22.19.0（Windows 桌面端基于 Electron 运行）。

```bash
# 1. 构建后端调度内核（@rts/kernel）
npm --prefix packages/rts-kernel run build

# 2. 校验、构建、打包便携版并验收入口（@rts/desktop）
npm --prefix apps/rts-desktop run typecheck
npm --prefix apps/rts-desktop run build
npm --prefix apps/rts-desktop run stage:beta
npm --prefix apps/rts-desktop run package:portable
npm --prefix apps/rts-desktop run verify:beta-launch
```

---

## 欢迎体验与反馈（v0.4.0）

这是面向国产大模型工程化体验的 **`0.4.0`** 版本。欢迎下载试用并随时在 [GitHub Issues](../../issues/new/choose) 分享你在思考深度、按轮隔离效率、Chromium 实测或桌面端手感中的 Bug 与建议！

---

## 开源协议与致谢（License & Attribution）

本项目采用 **MIT License** 开源，底层运行时与部分基础包架构衍生自开源项目 [`earendil-works/pi`](https://github.com/earendil-works/pi)（详见 [LICENSE](./LICENSE)）。
