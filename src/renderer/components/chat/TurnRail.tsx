import React, { useEffect, useRef, useState } from "react";

interface TurnRailItem {
  id: string;
  question: string;
  answer: string;
}

function plainExcerpt(markdown: string, limit: number): string {
  const flat = markdown
    .slice(0, limit * 6)
    .replace(/```[\s\S]*?(?:```|$)/gu, " ")
    .replace(/!\[[^\]]*\](?:\([^)]*\))?/gu, " ")
    .replace(/\[([^\]]+)\]\([^)]*\)/gu, "$1")
    .replace(/[#>*_`~$]+/gu, "")
    .replace(/\s+/gu, " ")
    .trim();
  return flat.length > limit ? `${flat.slice(0, limit)}…` : flat;
}

export function toTurnRailItem(
  user: { id: string; content: string; attachments?: Array<{ name: string }> },
  answer: string,
): TurnRailItem {
  return {
    id: user.id,
    question: plainExcerpt(user.content, 80) || user.attachments?.[0]?.name || "图片或附件提问",
    answer: plainExcerpt(answer, 110),
  };
}

/** 左侧对话轮次导轨：圆点随指针邻近放大，当前轮为竖向胶囊；悬停以单张卡片预览该轮问答。 */
export const TurnRail: React.FC<{
  turns: TurnRailItem[];
  activeIdx: number;
  onJump: (id: string, idx: number) => void;
}> = ({ turns, activeIdx, onJump }) => {
  const trackRef = useRef<HTMLDivElement>(null);
  const [hover, setHover] = useState<{ idx: number; top: number } | null>(null);
  const hovered = hover ? turns[hover.idx] : undefined;

  useEffect(() => {
    const track = trackRef.current;
    const tick = track?.children[activeIdx];
    if (!track || !(tick instanceof HTMLElement)) return;
    track.scrollTop = tick.offsetTop - (track.clientHeight - tick.offsetHeight) / 2;
  }, [activeIdx, turns.length]);

  const point = (idx: number, el: HTMLElement) => {
    const track = trackRef.current;
    if (track) setHover({ idx, top: el.offsetTop - track.scrollTop + el.offsetHeight / 2 });
  };

  return (
    <nav className="v-turn-rail" aria-label="对话轮次导轨" onMouseLeave={() => setHover(null)}>
      <div ref={trackRef} className="v-turn-rail-track" onScroll={() => setHover(null)}>
        {turns.map((turn, idx) => (
          <button
            key={turn.id}
            type="button"
            className="v-turn-tick"
            data-active={idx === activeIdx ? "true" : "false"}
            data-near={hover ? Math.min(3, Math.abs(idx - hover.idx)) : undefined}
            aria-label={turn.question}
            aria-current={idx === activeIdx ? "true" : undefined}
            onMouseEnter={(e) => point(idx, e.currentTarget)}
            onFocus={(e) => point(idx, e.currentTarget)}
            onBlur={() => setHover(null)}
            onClick={() => onJump(turn.id, idx)}
          >
            <span className="v-turn-dot" />
          </button>
        ))}
      </div>
      {hover && hovered ? (
        <div className="v-turn-card" style={{ top: hover.top }} aria-hidden="true">
          <div className="v-turn-card-q">{hovered.question}</div>
          {hovered.answer ? <div className="v-turn-card-a">{hovered.answer}</div> : null}
        </div>
      ) : null}
    </nav>
  );
};
