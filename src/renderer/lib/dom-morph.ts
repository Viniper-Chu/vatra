/**
 * 就地更新已渲染的 Markdown：只改动与新 HTML 不同的节点。
 * 流式输出时逐字重写 innerHTML 会销毁并重建全部图片与公式（图片闪烁的根因），
 * 这里保留未变化的节点；图片以 data-img-key 判同，键相同即原样保留（含加载结果与兜底地址）。
 */
const IMG_KEY = "data-img-key";

function canPatch(from: Node, to: Node): boolean {
  if (from.nodeType !== to.nodeType || from.nodeName !== to.nodeName) return false;
  if (from instanceof Element && to instanceof Element) {
    return from.getAttribute(IMG_KEY) === to.getAttribute(IMG_KEY);
  }
  return true;
}

function syncAttributes(from: Element, to: Element): void {
  for (const { name } of [...from.attributes]) {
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
  next.forEach((node, idx) => {
    const current = from.childNodes[idx];
    if (!current) from.appendChild(node);
    else if (canPatch(current, node)) patchNode(current, node);
    else from.replaceChild(node, current);
  });
  while (from.childNodes.length > next.length) from.removeChild(from.lastChild!);
}

export function morphInnerHtml(root: Element, html: string): void {
  const tpl = document.createElement("template");
  tpl.innerHTML = html;
  patchChildren(root, tpl.content);
}
