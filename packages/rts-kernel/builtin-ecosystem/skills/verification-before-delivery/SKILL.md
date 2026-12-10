---
name: verification-before-delivery
description: 交付前读取产物并实跑与改动相符的验证。
license: MIT
---

# 用可重放证据签发交付收据

## 触发条件

即将交付代码、命令、网页或文件时，先核对本轮实际变更与用户验收条件。

恢复中断任务时重新确认文件哈希与上一张检查收据是否对应。

## 不适用情形

转述、闲聊和纯问答直接回答。只读解释无需制造文件交付卡。

用户没要求发布或写回项目时，只说明产物在哪、如何预览。

## 最小执行步骤与工具顺序

1. read_batch 读取本轮交付入口、调用处与测试，和变更收据核对。
2. 发现问题用 edit 或 patch_files 局部修复，再从用户正常入口复测。
3. 用 run_diagnostics 执行对应检查并读取 passed、exitCode 和错误行。
4. 网页看 browser_verify 结果；视觉评判需要实际截图时才用 analyze_image。

## 回答边界与常见误区

执行前逐项对照当前证据。

- 测试输出显示零条用例却写全部通过。
- 路径在临时工作区却声称已写回原项目。
- 收到源码语法通过就宣称页面可点击或不溢出。
- 缓存收据对应旧内容，修完后沿用旧截图。

只用 read 读取登记的 SKILL.md，不对技能目录运行 ls。
视觉复核把 browser_verify 的 evidenceId 传给 analyze_image({ evidenceId, question })。

## 可执行检查

把下例路径替换成本轮真实目标。

```text
run_diagnostics({kind:"auto",targetPaths:["app.js","index.html"]})
```

确认收据指向当前 contentHash。检查未运行时写明原因。

按用户正常入口打开一次。记录实际交付路径与用户可做的下一步。

## 交付收据模板

- 结果：用户打开文件后能看到的结果。
- 文件：按 file_link_base 生成的文件链接（file:///...），说明入口与本轮改动。
- 实测：命令、退出码、实际用例及未覆盖条件。
- 未覆盖：具体条件与缺少的证据。
