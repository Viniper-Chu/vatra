import type { ChatMessage } from "./protocol";

export interface BranchSiblingInfo {
  index: number;
  total: number;
  prevMessageId: string | null;
  nextMessageId: string | null;
  siblingIds: string[];
}

export interface ResolvedBranchView {
  visibleMessages: ChatMessage[];
  branchByMessageId: Record<string, BranchSiblingInfo>;
  effectiveLeafId: string | null;
}

const ROOT_PARENT_KEY = "__root__";

function compareMessagesChronologically(a: ChatMessage, b: ChatMessage): number {
  if (a.createdAt !== b.createdAt) return a.createdAt - b.createdAt;
  return a.id.localeCompare(b.id);
}

function buildGraph(allMessages: ChatMessage[]): {
  sorted: ChatMessage[];
  byId: Map<string, ChatMessage>;
  childrenMap: Map<string, ChatMessage[]>;
} {
  const sorted = [...allMessages].sort(compareMessagesChronologically);
  const byId = new Map<string, ChatMessage>();
  const childrenMap = new Map<string, ChatMessage[]>();

  for (const msg of sorted) {
    byId.set(msg.id, msg);
    const parentKey = msg.parentId ?? ROOT_PARENT_KEY;
    const list = childrenMap.get(parentKey);
    if (list) list.push(msg);
    else childrenMap.set(parentKey, [msg]);
  }

  return { sorted, byId, childrenMap };
}

function descendToLatestLeaf(
  startId: string,
  byId: Map<string, ChatMessage>,
  childrenMap: Map<string, ChatMessage[]>,
): string {
  let currentId = startId;
  const visited = new Set<string>();
  while (currentId && !visited.has(currentId)) {
    visited.add(currentId);
    const children = childrenMap.get(currentId);
    if (!children || children.length === 0) break;
    // 子节点已按 createdAt ASC 排序，取最新分支继续向下落叶
    currentId = children[children.length - 1].id;
  }
  return byId.has(currentId) ? currentId : startId;
}

export function resolveLatestDescendantLeafId(
  allMessages: ChatMessage[],
  startMessageId: string,
): string {
  if (allMessages.length === 0) return startMessageId;
  const { byId, childrenMap } = buildGraph(allMessages);
  if (!byId.has(startMessageId)) return startMessageId;
  return descendToLatestLeaf(startMessageId, byId, childrenMap);
}

export function collectAncestorChain(
  allMessages: ChatMessage[],
  upToMessageId: string,
): ChatMessage[] {
  if (allMessages.length === 0) return [];
  const { byId } = buildGraph(allMessages);
  const chain: ChatMessage[] = [];
  const visited = new Set<string>();

  let cursor: ChatMessage | undefined = byId.get(upToMessageId);
  while (cursor && !visited.has(cursor.id)) {
    visited.add(cursor.id);
    chain.push(cursor);
    cursor = cursor.parentId ? byId.get(cursor.parentId) : undefined;
  }

  chain.reverse();
  return chain;
}

export function resolveBranchView(
  allMessages: ChatMessage[],
  activeLeafId?: string | null,
): ResolvedBranchView {
  if (allMessages.length === 0) {
    return {
      visibleMessages: [],
      branchByMessageId: {},
      effectiveLeafId: null,
    };
  }

  const { sorted, byId, childrenMap } = buildGraph(allMessages);
  const anchorId =
    activeLeafId && byId.has(activeLeafId) ? activeLeafId : sorted[sorted.length - 1].id;
  const effectiveLeafId = descendToLatestLeaf(anchorId, byId, childrenMap);

  const visibleMessages = collectAncestorChain(sorted, effectiveLeafId);
  const branchByMessageId: Record<string, BranchSiblingInfo> = {};

  for (const msg of visibleMessages) {
    const parentKey = msg.parentId ?? ROOT_PARENT_KEY;
    const siblings = childrenMap.get(parentKey) ?? [];
    if (siblings.length > 1) {
      const index = siblings.findIndex((s) => s.id === msg.id);
      if (index >= 0) {
        branchByMessageId[msg.id] = {
          index,
          total: siblings.length,
          prevMessageId: index > 0 ? siblings[index - 1].id : null,
          nextMessageId: index < siblings.length - 1 ? siblings[index + 1].id : null,
          siblingIds: siblings.map((s) => s.id),
        };
      }
    }
  }

  return {
    visibleMessages,
    branchByMessageId,
    effectiveLeafId,
  };
}
