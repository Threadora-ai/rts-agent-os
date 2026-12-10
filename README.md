# RTS-Agent OS (`v0.5.0`)

> 专为国产大模型打造的深度思考与红蓝对抗 Harness —— 通过 **RTS 思维链降噪隔离**、**严苛按轮文件所有权** 与 **Chromium 实证式红蓝攻防闭环**，让轻量 / 国产大模型也能稳定交付结构严谨、交互完整、经得起真实验证的工程作品。

---

## `v0.5.0` 新增核心升级

1. **真机 Chromium 分阶段实证验收（40 页语料 100% 精确率 / 100% 召回率）**
   - 修复隐藏窗口下连续 SVG/CSS 动画探针等待 `requestAnimationFrame` 超时与周期旋转频闪；`t1` / `t7` 实测从 `10.2s timed_out` 降至 **`2.1–2.4s loaded`** 且真实按钮点击全部生效。
   - `browser_verify` 严格校验入口参数（拒收错参键，不再静默回退到无关文件）、解耦 `executionStatus` 与 `verificationStatus` 双态交付卡，并上报交互控件覆盖与安全跳过明细（`interactionCoverage`）；签发线程级只读 `evidenceId` 句柄打通 `analyze_image` 闭环而不放宽工作区路径围栏。
2. **完整会话生命周期治理与工作区缓存清理**
   - 支持会话归档 / 取消归档与侧栏「收纳箱」一键还原、14 天回收站软删与整会话恢复（含消息与 Checkpoint 备份）、批量删除预演与单卡确认、追加式审计日志，以及工作区目录名/绝对路径别名解析与稳定错误码。
   - 新增工作区 `.ud_*` / `_preview*.png` 临时缓存安全扫描与侧栏一键清理；常规 `find` 自动过滤浏览器缓存噪声并返回被忽略统计。
3. **国模高杠杆精简上下文与“大白话先问透再动手”温柔陪伴**
   - 清理全部内置技能过期引用与自由对话（`--unbound`）静态提示词泄漏；三层输出截断统一标明原始字节/行数与精确续读偏移，长会话压缩自动核验并剔除已删文件、保留首轮锁定约束。
   - 升级 `claude` 与 `claude-gentle-companion` 提示词：专业底层术语先自己嚼碎、全程用细腻大白话沟通，需求有歧义先成熟追问 1–2 轮，关键分歧主动弹 `ask_user` 选择卡拍板后再动手。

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
