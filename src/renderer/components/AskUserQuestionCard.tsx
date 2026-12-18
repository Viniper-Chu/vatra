import React, { useEffect, useMemo, useState } from "react";
import type {
  CompletedQuestionRecord,
  PendingUserQuestion,
  UserQuestionAnswer,
} from "../../shared/protocol";
import { renderMarkdownHtml } from "../lib/markdown";
import { CheckIcon, ChevronIcon, ChevronLeftIcon, ChevronRightIcon, GrillChatIcon } from "./Icons";

interface AskUserQuestionCardProps {
  question: PendingUserQuestion;
  onRespond: (
    questionRequestId: string,
    answers: UserQuestionAnswer[],
    skipped?: boolean,
  ) => Promise<void>;
}

export const AskUserQuestionCard: React.FC<AskUserQuestionCardProps> = ({
  question,
  onRespond,
}) => {
  const [stepIdx, setStepIdx] = useState(0);
  const [selectedByQ, setSelectedByQ] = useState<Record<string, string[]>>({});
  const [customByQ, setCustomByQ] = useState<Record<string, string>>({});
  const [submitting, setSubmitting] = useState(false);

  useEffect(() => {
    setStepIdx(0);
    setSelectedByQ({});
    setCustomByQ({});
    setSubmitting(false);
  }, [question.id]);

  const total = question.questions.length;
  const activeQ = question.questions[stepIdx] ?? question.questions[0];

  const questionHtmlMap = useMemo(() => {
    const out: Record<string, string> = {};
    for (const q of question.questions) {
      out[q.id] = renderMarkdownHtml(q.question);
    }
    return out;
  }, [question.questions]);

  if (!activeQ) return null;

  const selectedIds = selectedByQ[activeQ.id] ?? [];
  const customText = customByQ[activeQ.id] ?? "";

  const toggleOption = (optionId: string) => {
    setSelectedByQ((prev) => {
      const cur = prev[activeQ.id] ?? [];
      if (activeQ.multiSelect) {
        return {
          ...prev,
          [activeQ.id]: cur.includes(optionId)
            ? cur.filter((id) => id !== optionId)
            : [...cur, optionId],
        };
      }
      return {
        ...prev,
        [activeQ.id]: [optionId],
      };
    });
  };

  const buildAnswers = (): UserQuestionAnswer[] =>
    question.questions.map((q) => {
      const chosen = selectedByQ[q.id] ?? [];
      const custom = (customByQ[q.id] ?? "").trim();
      if (chosen.length === 0 && !custom) {
        const recOpt = q.options.find((o) => o.recommended) ?? q.options[0];
        return {
          questionId: q.id,
          selectedOptionIds: recOpt ? [recOpt.id] : [],
        };
      }
      return {
        questionId: q.id,
        selectedOptionIds: chosen,
        ...(custom ? { customText: custom } : {}),
      };
    });

  const handleSubmit = async (skipped = false) => {
    if (submitting) return;
    setSubmitting(true);
    try {
      await onRespond(question.id, skipped ? [] : buildAnswers(), skipped);
    } finally {
      setSubmitting(false);
    }
  };

  return (
    <section className="v-question-card" aria-label="交互式澄清问询">
      <div className="v-question-head">
        <div className="v-question-head-left">
          <span className="v-question-badge">
            <GrillChatIcon size={13} />
            <span>{activeQ.header || question.title || "需求对齐"}</span>
          </span>
          {total > 1 ? (
            <div className="v-question-steps v-tabular" role="tablist" aria-label="问题步骤">
              {question.questions.map((q, idx) => {
                const answered =
                  (selectedByQ[q.id]?.length ?? 0) > 0 || Boolean((customByQ[q.id] ?? "").trim());
                return (
                  <button
                    key={q.id}
                    type="button"
                    role="tab"
                    aria-selected={idx === stepIdx}
                    className="v-question-step-pill"
                    data-active={idx === stepIdx ? "true" : "false"}
                    data-done={answered ? "true" : "false"}
                    onClick={() => setStepIdx(idx)}
                  >
                    {idx + 1}
                  </button>
                );
              })}
              <span className="v-question-step-count">
                {stepIdx + 1} / {total}
              </span>
            </div>
          ) : null}
        </div>

        <button
          type="button"
          className="v-ghost-btn"
          style={{ padding: "3px 8px", fontSize: 12, color: "var(--text-muted)" }}
          disabled={submitting}
          onClick={() => void handleSubmit(true)}
        >
          跳过并继续
        </button>
      </div>

      {questionHtmlMap[activeQ.id] ? (
        <div
          className="v-question-prompt v-prose"
          dangerouslySetInnerHTML={{ __html: questionHtmlMap[activeQ.id] }}
        />
      ) : (
        // Markdown 渲染为空（如只有链接定义）时按纯文本显示，绝不把模型原文当 HTML 注入。
        <div className="v-question-prompt v-prose">{activeQ.question}</div>
      )}

      <div className="v-question-options">
        {activeQ.options.map((opt, idx) => {
          const isSelected = selectedIds.includes(opt.id);
          return (
            <button
              key={opt.id}
              type="button"
              className="v-question-option"
              data-selected={isSelected ? "true" : "false"}
              data-multi={activeQ.multiSelect ? "true" : "false"}
              onClick={() => toggleOption(opt.id)}
            >
              <span className="v-question-indicator" aria-hidden="true">
                {isSelected ? <CheckIcon size={11} /> : null}
              </span>
              <div className="v-question-opt-body">
                <div className="v-question-opt-title">
                  <span>{opt.label}</span>
                  {opt.recommended ? <span className="v-question-rec-pill">推荐</span> : null}
                </div>
                {opt.description ? (
                  <div className="v-question-opt-desc">{opt.description}</div>
                ) : null}
              </div>
              <span className="v-question-keycap v-tabular">{idx + 1}</span>
            </button>
          );
        })}
      </div>

      {activeQ.allowCustom !== false ? (
        <input
          type="text"
          className="v-question-custom-input"
          value={customText}
          placeholder="补充其他想法、边界或具体约束（可选）"
          onChange={(e) =>
            setCustomByQ((prev) => ({
              ...prev,
              [activeQ.id]: e.target.value,
            }))
          }
          onKeyDown={(e) => {
            if (e.key === "Enter" && !e.nativeEvent.isComposing && !e.shiftKey) {
              e.preventDefault();
              if (stepIdx < total - 1) setStepIdx(stepIdx + 1);
              else void handleSubmit(false);
            }
          }}
        />
      ) : null}

      <div className="v-question-foot">
        <div className="v-question-foot-hint">
          {activeQ.multiSelect ? "可多选" : "单选"}
        </div>
        <div style={{ display: "flex", alignItems: "center", gap: 6 }}>
          {total > 1 && stepIdx > 0 ? (
            <button
              type="button"
              className="v-ghost-btn"
              style={{ padding: "5px 10px", fontSize: 12.5 }}
              disabled={submitting}
              onClick={() => setStepIdx((s) => Math.max(0, s - 1))}
            >
              <ChevronLeftIcon size={12} />
              <span>上一题</span>
            </button>
          ) : null}

          {total > 1 && stepIdx < total - 1 ? (
            <button
              type="button"
              className="v-primary-btn"
              style={{ padding: "5px 12px", fontSize: 12.5 }}
              disabled={submitting}
              onClick={() => setStepIdx((s) => Math.min(total - 1, s + 1))}
            >
              <span>下一题</span>
              <ChevronRightIcon size={12} />
            </button>
          ) : (
            <button
              type="button"
              className="v-primary-btn"
              style={{ padding: "5px 14px", fontSize: 12.5 }}
              disabled={submitting}
              onClick={() => void handleSubmit(false)}
            >
              {submitting ? "提交中…" : "提交回答"}
            </button>
          )}
        </div>
      </div>
    </section>
  );
};

export const CompletedQuestionStrip: React.FC<{ records: CompletedQuestionRecord[] }> = ({
  records,
}) => {
  const [expanded, setExpanded] = useState(false);
  if (!records || records.length === 0) return null;

  const totalCount = records.reduce((s, r) => s + r.questions.length, 0);

  return (
    <div className="v-question-done-wrap">
      <button
        type="button"
        className="v-ghost-btn v-thinking-toggle"
        onClick={() => setExpanded((o) => !o)}
      >
        <ChevronIcon size={12} rotated={expanded} />
        <GrillChatIcon size={13} />
        <span className="v-tabular">已完成澄清确认（{totalCount} 题）</span>
      </button>

      {expanded ? (
        <div className="v-question-done-list">
          {records.map((rec) =>
            rec.questions.map((q) => {
              const ans = rec.answers.find((a) => a.questionId === q.id);
              const chosenLabels = (ans?.selectedOptionIds ?? [])
                .map((oid) => q.options.find((o) => o.id === oid)?.label ?? oid)
                .filter(Boolean);
              const answerSummary = rec.skipped
                ? "已跳过"
                : [chosenLabels.join("、"), ans?.customText?.trim()].filter(Boolean).join(" — ") ||
                  "默认推荐";
              return (
                <div key={`${rec.id}-${q.id}`} className="v-question-done-row">
                  <span className="v-question-done-q">{q.header || q.question}</span>
                  <span className="v-question-done-a">{answerSummary}</span>
                </div>
              );
            }),
          )}
        </div>
      ) : null}
    </div>
  );
};
