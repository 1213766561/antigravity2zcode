---
description: 把 Antigravity 模型注册进 ZCode 的模型选择器（加 --remove 则移除）
argument-hint: "[--remove | --preview]"
skills: antigravity2zcode
---

Use the `antigravity2zcode` skill for this request:

$ARGUMENTS

Put the Antigravity models into ZCode's model picker by calling the `agy_register` tool once. Pass `apply: true`, unless the arguments ask for a preview (preview、预览、--preview), in which case leave it out. When the arguments ask to remove or uninstall (remove、移除、卸载、去掉、--remove), also pass `remove: true`.

The context window and thinking level of every model are read from agy itself during the call, so never state them from memory: report the lines the tool returns. Tell the user, in their language, what was written or would be written, the models with their context windows and thinking levels, the backup file, and that the models are listed under the provider “Antigravity (agy CLI)” in the model picker. If the tool reports an error, show its text as is: it already carries the hint (sign in by running `agy` in a terminal, install the CLI, or set the plugin's agyPath setting).
