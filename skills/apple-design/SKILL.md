---
name: apple-design
description: >
  Vatre macOS 桌面端 Apple HIG 与流体交互设计规范技能（融合 GitHub 上游
  emilkowalski/skills apple-design、naplesblue/apple-design-skill apple-liquid-glass
  与 dickwu/apple-design-skill macOS HIG 指南）。在设计、实现或审查任何 Vatre
  前端组件、样式、弹窗与动效时强制遵循。
---

# Vatre Apple Design Skill

> 上游依据（2026-12 检索引入）：
> 1. `emilkowalski/skills`（`skills/apple-design/SKILL.md`）：WWDC *Designing Fluid Interfaces* 响应延迟、弹簧阻尼参数、可中断过渡与光学排版。
> 2. `naplesblue/apple-design-skill`（`apple-liquid-glass`）：统一表面优于碎片卡片、克制毛玻璃、同心圆角阶梯、双层阴影与 `tabular-nums`。
> 3. `dickwu/apple-design-skill`：Apple HIG 跨平台翻译至 macOS Electron 桌面规范（分段控制器、系统设置分组表单、三项无障碍媒体查询）。

---

## 一、核心设计哲学

1. **统一表面优于碎片边框卡片（Unified Surface > Fragmented Cards）**：
   - 同类设置项或表单项集中放在**一块完整圆角面板内，用 `1px` 极细水平分割线（`--border-hairline`）区隔行**，禁止为每个字段套独立方框或灰卡片。
   - 助手回答正文直接排在画布上，常态操控控件全部采用**无框幽灵胶囊（仅悬停显柔底）**。
2. **克制的液态毛玻璃（Restrained Liquid Glass）**：
   - `backdrop-filter: saturate(180%) blur(20px)` 仅用于**真实跨层遮罩/悬浮元素**（悬浮顶栏 `.v-topbar`、下拉菜单 `.v-popover`、模态对话框 `.v-modal` / 遮罩），让滚动正文在下方柔和透出；普通内容块、消息区与输入正文保持纯净实色，绝不滥用模糊。
3. **同心圆角阶梯（Concentric Corner Radii）**：
   - 外层圆角 = 内层圆角 + 内边距（`outerR = innerR + padding`），避免同框内圆角弧度打架：
     - 悬浮输入框：外 `20px`，内边距 `10px～12px`，内部胶囊/发送键 `10px` 或正圆 `999px`；
     - 弹出菜单 / 列表：外 `14px`，内边距 `5px`，菜单项 `9px`；
     - 设置分组面板：外 `12px`，行内交互控件 `7px`；
     - 分段控制器：外轨 `9px`，内边距 `2.5px`，滑块 `6.5px`。
4. **双层自然阴影（Two-Layer Shadows）**：
   - 浮层与输入区一律采用“**紧贴微接触影 + 柔和环境扩散影**”两层叠加，不用单层生硬深黑投影。

---

## 二、流体动效与交互手感

1. **零延迟按压反馈**：`.v-ghost-btn:active`、`.v-send-btn:active` 在指针按下瞬间给予微缩反馈（`transform: scale(0.97)`，`100ms ease-out`），不等待抬起才反应。
2. **Apple 弹簧阻尼曲线**：
   - `--ease-spring: cubic-bezier(0.32, 0.72, 0, 1)`（弹层/模态面板出入，critically damped 无多余弹跳）；
   - `--ease-out-quart: cubic-bezier(0.25, 1, 0.5, 1)`（悬停、分段切换、思考块展开）。
3. **空间一致性与锚点起源（Anchored Origin）**：
   - 向下展开的模型菜单/弹出卡设置 `transform-origin` 指向触发按钮侧（如向上展开设为 `bottom left`，右上菜单设为 `top right`），确保菜单从按钮原位“生长出来”。
4. **克制的 Glass Materialize 动画**：模态框与弹层显隐同步过渡 `opacity` 与轻微 `transform: scale(0.97) translateY(...)`，只动合成层属性（`transform` / `opacity`）。

---

## 三、光学排版与数字防抖

1. **字距随字号微调**：大标题与空状态主标题用微负字距（`letter-spacing: -0.022em`），正文保持舒适行高（对话正文 `1.76`），次要标注与小标签用 `12px～12.5px` 略宽字距保可读性。
2. **等宽数字防抖（`tabular-nums`）**：思考实时跳秒计时、`tokens` 数量、缓存命中率百分比、生成速度 `tok/s` 与延迟毫秒数**全部强制应用 `.v-tabular`（`font-variant-numeric: tabular-nums`）**，流式刷新时数字不左右颤动。
3. **macOS 系统设置式分组表单与分段控制器**：
   - 外观模式、协议选择等 `2～4` 项互斥开关优先用 **Segmented Control（`.v-segmented`）**；
   - 设置连接参数采用 **Grouped Inset Panel（`.v-grouped-panel` + `.v-grouped-row`）**：左对齐语义标签，右对齐无框内联输入控件（`.v-row-input`）。

---

## 四、三项系统级无障碍媒体查询（必检门禁）

每个交互样式文件必须包含：
1. `@media (prefers-reduced-motion: reduce)`：取消位移动画与弹性缩放，降级为短促柔和的淡入淡出。
2. `@media (prefers-reduced-transparency: reduce)`：关闭半透明 `backdrop-filter`，恢复实色高对比底面。
3. `@media (prefers-contrast: more)`：提高分割线、输入区和浮层边框对比度。
