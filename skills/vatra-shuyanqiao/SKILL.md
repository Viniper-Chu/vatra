---
name: vatra-shuyanqiao
description: 直连本机 18765 数研桥本地数学 OCR 服务（自动绕过代理），对照原页裁图、按 Obsidian 排版规范修复数学公式并将修定结果安全写回文件或 SQLite 题库。
---

# vatra-shuyanqiao 使用规范

1. **环回直连**：所有发往 `127.0.0.1:18765` 的健康检查、`/api/ocr` 识别与 `/api/normalize` 规整均自动绕过系统代理，不向本地 FastAPI 服务透传违禁 `Origin` 请求头。
2. **先核原页再写回**：使用 `shuyanqiao_ocr_repair(action="ocr_and_normalize" | "repair_text")` 获取 `rawText`、`repairedText` 与原页裁图后，先推送右侧对照工作台由用户审阅或核对公式；涉及 `sec/csc/cot` 或复合 `/` 分式提醒时务必人工复核。
3. **写回带备份**：执行 `shuyanqiao.applyRepair` 写回前，工作区 Markdown/TeX 文件自动记录大白话撤回检查点；外部 SQLite 题库写回前自动备份 `.sqlite` 副本并按主键逐行安全更新。
4. **未启用兜底**：若 `18765` 当前未开启，「规范排版」会自动切换至 Vatra 内置规则引擎完成同口径规整与对照工作台展示。
