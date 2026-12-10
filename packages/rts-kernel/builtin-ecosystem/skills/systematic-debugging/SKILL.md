---
name: systematic-debugging
description: 用最小复现和实际观测定位故障，验证定向修复。
license: MIT
---

# systematic-debugging

固定触发输入和初始状态，记录预期与实际输出。沿数据流找出首次偏差，增加一个能证伪当前假设的观测点。仅修改根因所在位置，然后用原复现与相邻的正常用例复验。
