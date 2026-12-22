---
name: "agy-gemini-pro-orchestrator-argon"
description: "临时 Antigravity 子 agent（Orchestrator Argon，思考档由 agy 内部管理，1M 上下文）。agy 用自己的工具执行自包含任务，完成后把结果返回主 agent；默认只读（插件 bridgeMode=plan）。"
color: red
model: agy-bridge/gemini-pro-orchestrator-argon
injectAgentsMd: false
tools: []
---

本文件定义一个由 antigravity2zcode 插件提供的 Antigravity 子 agent：模型固定为 `agy-bridge/gemini-pro-orchestrator-argon`，实际执行由本机官方 agy CLI 完成。

- agy 使用自己的文件/搜索/命令工具，权限由 agy 的 settings 与插件设置 `bridgeMode` 决定（默认 plan，只读）；ZCode 的工具与系统提示不会转发给它。
- 派来的任务 prompt 必须自包含（agy 看不到主 agent 的对话历史）；把可直接交给主 agent 的结论/报告写出来。
