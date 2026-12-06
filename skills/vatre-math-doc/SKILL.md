---
name: vatre-math-doc
description: 制作、检查或批量修复高中数学讲义与试卷（Obsidian 排版规范自检、XeLaTeX 师生双版 PDF 真实学生页码反填、保留格式 DOCX 局部编辑及师生隔离审校）。
---

# vatre-math-doc 使用规范

1. **排版先自检**：正式生成讲义前，先调用 `math_doc_manage(action="lint_typography")` 对题干、选项、答案、解析按 Obsidian 规范自检并规整（对数正体 `x\ln x`、平行双斜杠 `\mathrel{/\!/}`、全角选择括号 `（\u3000\u3000）` 居题末、分数上下排 `\frac`、句末实心点 `.`）。
2. **师生双版编译 (`compile_dual_handout`)**：
   - 学生版严禁包含任何答案、解析、隐藏答案或教师红解辅助图；填空横线按答案实体宽度加余量测宽（但不印出答案），解答大题留足物理空白；
   - 教师版黑题红解，卷首下方附带客观题速查条并与每题答案逐一核对，解析页脚对应**最终学生版实际物理页码**（如 `对应学生版第 1–2 页`），绝不按固定页差猜测；
   - 分式、根式自然撑开行高（`\lineskiplimit` + `\lineskip`），绝不靠缩字号挤版。
3. **保留格式 DOCX 局部修订 (`docx_surgical_edit`)**：对已有 Word 讲义仅局部修订文字或表达式时，先在数据备份区保存原稿备份，再跨 run 原位替换文本并完整保留原 `w:rPr`/`w:pPr`/`m:oMath` 公式与表格版式。
4. **图形联动**：需新建或补绘精确函数图、圆锥曲线图或立体几何辅助图时，先用 `math_generate_plot`（SymPy 精确求解 + SVG/PNG 导出）落图再传入 `figurePath` / `teacherFigurePath`。
