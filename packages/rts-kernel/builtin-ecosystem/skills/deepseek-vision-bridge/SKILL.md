---
name: deepseek-vision-bridge
description: 用视觉桥接检查界面截图和图像，协助文本模型理解画面。
license: MIT
---

# deepseek-vision-bridge

有截图时先调用 analyze_image，给出工作区相对路径和具体观察问题，例如按钮文字是否被裁切。SVG 源码说明结构，渲染截图才说明视觉效果。桥接不可用时明确缺少哪一项视觉证据。
