---
name: vatra-browser-and-code
description: Use code_intelligence for fast outline/batch_read/batch_search and atomic multi-file multi_edit, and browser_automate for headless Chrome DevTools verification of local or web frontends.
---

# Vatra 代码工程与内置浏览器联合工作流

## 1. 高效代码理解与原子批量修改 (`code_intelligence`)
- **先看大纲后切片读**：面对多个源码文件或长文件时，优先调用 `code_intelligence({ action: "outline", paths: [...] })` 一次性获取函数/类/章节与行号范围 `[Lstart-Lend]`，再用 `code_intelligence({ action: "batch_read", slices: [...] })` 并发读精准区间，节省大量上下文与轮次。
- **并发检索调用方**：需要查多个符号或调用点时，用 `code_intelligence({ action: "batch_search", queries: [...] })`。
- **多文件原子替换**：需要同时改动多个文件（例如同步改接口、后端实现与调用方）时，使用 `code_intelligence({ action: "multi_edit", edits: [...] })`；全量内存预演通过才统一写入并记录同一检查点，避免半成品破坏编译。
- **沙盒命令校验**：运行构建、类型检查或单测脚本时，可在 `run_command({ command: "...", sandbox: true })` 开启工作区写入隔离沙盒。

## 2. 内置无头浏览器验收 (`browser_automate`)
- **标准前端验收闭环**：
  1. `navigate` 打开目标 URL（支持 `http://127.0.0.1:<port>` 本地前端服务与公开网址）；
  2. 根据返回的 `[ref]` 编号交互清单与控制台报错，调用 `fill` / `click` / `select` / `press` 验证真实界面逻辑（React/Vue 受控表单均可触发原生 `input`/`change` 事件）；
  3. 观察返回中的「控制台错误」确认零运行时异常，必要时调用 `screenshot` 自动保存截图并推送至右侧工作台视觉预览；
  4. 任务收尾时调用 `close` 释放该会话的浏览器实例。
