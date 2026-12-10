# RTS-Agent OS (`v0.1.0-beta.1`)

> 专为国产大模型打造的深度思考与红蓝实证桌面 Harness（Deep-Thinking & Red-Blue Verification Desktop Harness for Chinese LLMs）。

RTS-Agent OS 致力于把**普通轻量/国模 API（如 DeepSeek、智谱 GLM、通义千问、Kimi、豆包，以及任意 OpenAI 兼容中转节点）**的工程交付质量、审美上限和稳定性提升到接近顶级编程 Harness 的水准，同时提供清晰轻量的对话体验、可控的过程折叠、按轮安全回退与独立红蓝对抗审查。

欢迎下载试用、提 Issue 反馈 Bug 与建议——当前正面向 **v0.1 Beta** 持续打磨体验！

---

## 核心特性（v0.1.0-beta.1）

1. **自由调节思考深度（Reasoning Depth）**
   - 原生支持 DeepSeek (`deepseek-chat` / `deepseek-reasoner` / V3/V4/R 系列)、智谱 GLM、阿里云百炼 Qwen、月之暗面 Kimi、火山方舟豆包以及 OpenAI / Anthropic / Google / 自定义中转节点的最新模型自动发现（`/models`）。
   - 输入框工具栏直出「思考深度」调节胶囊，支持自由切换 `off / minimal / low / medium / high / xhigh`；自定义节点默认开放深度思考开关，不再被预设白名单锁死。

2. **独立红蓝对抗审查（Red-Blue Arena Split View）**
   - 蓝方完成改动后，右侧红方分栏流式执行自动化语法/单测 + 安全扫描 + 异构 AI 挑刺审阅。
   - 支持**独立指定红方审查模型与红队思考深度**（全局默认 + 单会话即时切换），可用强推理或跨家模型交叉把关。

3. **DeepSeek 看图 · 原生视觉桥接（`analyze_image` + 图片直传）**
   - 当 DeepSeek 等纯文本主模型收到图片附件或需要查看界面截图时，自动通过用户自选的视觉模型（优先智谱 `GLM-4.6V-Flash`、百炼 `Qwen-VL-Max`、豆包、Gemini 或 GPT）完成解析并回传上下文。
   - 内置沙箱受控的 `analyze_image` 工作区读图工具，同时在「设置 -> 插件与生态」提供社区 `@guorui99/vision-mcp` 纯净配置模板。

4. **Claude 温润交互 & 轻量紧凑页面**
   - 过程胶囊自动收拢与展开：运行时透明展示思考/操作步数，交付后自动折叠为干净结论卡。
   - 连续会话持久化、单轮编辑重发 / Worktree 检查点回退。

5. **本地密钥安全与纯净生态隔离**
   - API 密钥仅保存在用户本机 Data 目录并通过 **Windows DPAPI (`safeStorage`)** 加密；公开分发包与仓库默认严格关闭 `~/.claude` / `~/.codex` 本机私人扫描，仅内置 5 个开源纯净技能（深度思考约束、DeepSeek 视觉桥接、前端交互质感、系统化排错、交付前实证验收）。

6. **多智能体调度与实时并发控制**
   - 支持 `单兵 Only`（在工具边界结构性禁用子代理工具）、`智能编队 Auto`、`全力并发 Ultra`（可在设置与会话顶部随时切换，并实时查看本地内核并发数）。

---

## 本地开发与构建

> 环境要求：Node.js >= 22.19.0（Windows 桌面端打包运行于 Electron）。

```bash
# 1. 构建内核（@rts/kernel）
cd packages/rts-kernel
npm run build

# 2. 类型检查、构建桌面端与单元测试（@rts/desktop）
cd ../../apps/rts-desktop
npm run typecheck
npm run build
node --test test/model-discovery.test.ts test/model-resolver.test.ts

# 3. 打包测试与启动校验
npm run stage:beta
npm run verify:beta-launch
```

---

## 问题反馈（Feedback & Bug Reports）

这是早期 `0.1.0-beta.1` 公测版本，如果你在使用国产模型或中转 API 时遇到任何交互卡顿、界面错位、模型捕捉失败或红蓝审查问题，非常欢迎直接提交 [GitHub Issue](../../issues/new/choose) 告诉我们！

---

## 开源协议与致谢（License & Attribution）

本项目基于 **MIT License** 开源，底层运行时与部分基础包架构衍生并致谢上游项目 [`earendil-works/pi`](https://github.com/earendil-works/pi)（详见 [LICENSE](./LICENSE)）。
