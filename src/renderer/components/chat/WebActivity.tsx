import React, { useState } from "react";
import { safeJsonParseObj } from "../../../shared/path-utils";
import type { ToolCallRecord } from "../../../shared/protocol";
import { ChevronIcon, ExternalOpenIcon, ToolWebGlobeIcon } from "../Icons";

function webUrl(raw: string): URL | undefined {
  try {
    const url = new URL(raw);
    if (/^https?:$/u.test(url.protocol) && !url.username && !url.password) return url;
  } catch { /* Historical output may be incomplete. */ }
}

function sourcesFromOutput(text: string) {
  const sources = [];
  for (const m of text.matchAll(/^\d+\. \*\*(.+?)\*\*\s*\n\s*链接：(\S+)(?:\s*\n\s*摘要：([^\n]+))?/gmu)) {
    const url = webUrl(m[2]);
    if (url) sources.push({ url, title: m[1], summary: m[3] });
  }
  return sources;
}

const WebRequest: React.FC<{ call: ToolCallRecord }> = ({ call }) => {
  const [open, setOpen] = useState(false);
  const args = safeJsonParseObj(call.argsJson);
  const search = call.name === "web_search";
  const target = String((search ? args.query : args.url) ?? call.target ?? "");
  const url = search ? undefined : webUrl(target);
  const output = call.output ?? "";
  const hits = search ? sourcesFromOutput(output) : [];
  const busy = call.status === "running" || call.status === "awaiting_approval";
  const failed = call.isError || call.status === "error" || call.status === "denied";
  return (
    <div className="v-web-query">
      <button type="button" className="v-ghost-btn v-web-head" aria-expanded={open} onClick={() => setOpen(!open)}>
        <span>{url?.hostname || target || call.title}</span>
        <small className="v-tabular">{busy ? "进行中" : failed ? "未成功" : search ? hits.length + " 条结果" : "已读取"}</small>
        <ChevronIcon size={12} rotated={open} />
      </button>
      {open && (
        <div className="v-web-sources v-scroll">
          {url && <a href={url.href} target="_blank" rel="noopener noreferrer">{url.href}<ExternalOpenIcon size={12} /></a>}
          {hits.length ? hits.map((hit, index) => (
            <a key={index} href={hit.url.href} target="_blank" rel="noopener noreferrer">
              <span>{hit.title} <ExternalOpenIcon size={12} /></span>
              <small>{hit.url.hostname}</small>
              {hit.summary && <span className="v-web-snippet">{hit.summary}</span>}
            </a>
          )) : <div className="v-web-excerpt">{output || (busy ? "等待网站响应…" : "没有可显示的正文")}</div>}
        </div>
      )}
    </div>
  );
};

export const WebActivity: React.FC<{ items: ToolCallRecord[] }> = ({ items }) => {
  const [open, setOpen] = useState(false);
  const searches = items.filter(c => c.name === "web_search").length;
  const busy = items.some(c => c.status === "running" || c.status === "awaiting_approval");
  const failed = items.filter(c => c.isError || c.status === "error" || c.status === "denied").length;
  const label = [searches && "搜索 " + searches + " 次", items.length - searches && "读取 " + (items.length - searches) + " 页", failed && failed + " 次未成功"].filter(Boolean).join("，");
  return (
    <div className="v-web-activity" data-open={open}>
      <button type="button" className="v-ghost-btn v-web-head" aria-expanded={open} onClick={() => setOpen(!open)}>
        <ToolWebGlobeIcon size={14} />
        <span>{busy ? "正在查阅网页" : "网页查阅"}</span>
        <small className="v-tabular">{label}</small>
        <ChevronIcon size={12} rotated={open} />
      </button>
      {open && items.map(c => <WebRequest key={c.id} call={c} />)}
    </div>
  );
};
