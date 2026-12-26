/**
 * 就地更新已渲染的 Markdown：只改动与新 HTML 不同的节点。
 * 流式输出时逐字重写 innerHTML 会销毁并重建全部图片与公式（图片闪烁的根因），
 * 这里保留未变化的节点；图片以 data-img-key 判同，键相同即原样保留（含加载结果与兜底地址）。
 */
const IMG_KEY = "data-img-key";

function nodeImgKey(node: Node): string | null {
  if (!(node instanceof Element)) return null;
  const direct = node.getAttribute(IMG_KEY);
  if (direct) return direct;
  if (node.tagName === "FIGURE" || (node.classList.contains("v-ans-figs") && !node.hasAttribute("data-multi"))) {
    return node.querySelector(`img[${IMG_KEY}]`)?.getAttribute(IMG_KEY) ?? null;
  }
  return null;
}

function canPatch(from: Node, to: Node): boolean {
  if (from.nodeType !== to.nodeType || from.nodeName !== to.nodeName) return false;
  if (from instanceof Element && to instanceof Element) {
    return from.getAttribute(IMG_KEY) === to.getAttribute(IMG_KEY);
  }
  return true;
}

function syncAttributes(from: Element, to: Element): void {
  const preserveCopied = from.getAttribute("data-copied") === "true" && !to.hasAttribute("data-copied");
  for (const { name } of [...from.attributes]) {
    if (preserveCopied && name === "data-copied") continue;
    if (!to.hasAttribute(name)) from.removeAttribute(name);
  }
  for (const { name, value } of [...to.attributes]) {
    if (from.getAttribute(name) !== value) from.setAttribute(name, value);
  }
}

function patchNode(from: Node, to: Node): void {
  if (from.isEqualNode(to)) return;
  if (from instanceof Element && to instanceof Element) {
    if (from.hasAttribute(IMG_KEY)) return;
    syncAttributes(from, to);
    patchChildren(from, to);
  } else if (from.nodeValue !== to.nodeValue) {
    from.nodeValue = to.nodeValue;
  }
}

function patchChildren(from: Node, to: Node): void {
  const next = [...to.childNodes];
  const neededImgKeys = new Set<string>();
  for (const node of next) {
    const key = nodeImgKey(node);
    if (key) neededImgKeys.add(key);
  }
  const existingByImgKey = new Map<string, Node[]>();
  if (neededImgKeys.size > 0) {
    for (const child of [...from.childNodes]) {
      const key = nodeImgKey(child);
      if (key && neededImgKeys.has(key)) {
        const list = existingByImgKey.get(key);
        if (list) list.push(child);
        else existingByImgKey.set(key, [child]);
      }
    }
  }

  next.forEach((node, idx) => {
    const desiredKey = nodeImgKey(node);
    const matched = desiredKey ? existingByImgKey.get(desiredKey)?.shift() : undefined;
    const current = from.childNodes[idx];
    if (matched) {
      if (current !== matched) from.insertBefore(matched, current ?? null);
      patchNode(matched, node);
      return;
    }
    if (!current) {
      from.appendChild(node);
      return;
    }
    const currentKey = nodeImgKey(current);
    if (currentKey && neededImgKeys.has(currentKey)) {
      // 前方流式新增段落时在已有图片节点前插入，避免卸载重解码闪烁
      from.insertBefore(node, current);
      return;
    }
    if (canPatch(current, node)) patchNode(current, node);
    else from.replaceChild(node, current);
  });
  while (from.childNodes.length > next.length) from.removeChild(from.lastChild!);
}

export function morphInnerHtml(root: Element, html: string): void {
  const tpl = document.createElement("template");
  tpl.innerHTML = html;
  patchChildren(root, tpl.content);
}
