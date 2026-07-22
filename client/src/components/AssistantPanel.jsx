/**
 * AssistantPanel.jsx
 *
 * The AI Interview Assistant panel. Rendered ONLY when this participant is the
 * active interviewer. The server never sends assistant data to the candidate,
 * and this component is never mounted for them.
 */

import React from 'react';
import { HiSparkles, HiLightBulb, HiChartBar } from 'react-icons/hi2';

function ScoreBar({ label, value }) {
  const v = typeof value === 'number' ? Math.max(0, Math.min(100, value)) : null;
  return (
    <div className="flex items-center gap-2">
      <span className="text-[11px] text-slate-400 w-24 flex-shrink-0">{label}</span>
      <div className="flex-1 h-1.5 rounded-full bg-white/10 overflow-hidden">
        <div
          className="h-full bg-gradient-to-r from-violet-500 to-cyan-400"
          style={{ width: v != null ? `${v}%` : '0%' }}
        />
      </div>
      <span className="text-[11px] text-slate-300 w-8 text-right">{v != null ? v : '—'}</span>
    </div>
  );
}

function Chips({ items, tone = 'violet' }) {
  if (!items || items.length === 0) return <span className="text-xs text-slate-500">—</span>;
  const toneClass =
    tone === 'emerald'
      ? 'border-emerald-500/30 text-emerald-300 bg-emerald-500/10'
      : tone === 'red'
      ? 'border-red-500/30 text-red-300 bg-red-500/10'
      : 'border-violet-500/30 text-violet-300 bg-violet-500/10';
  return (
    <div className="flex flex-wrap gap-1.5">
      {items.map((it, i) => (
        <span key={i} className={`text-[11px] px-2 py-0.5 rounded-full border ${toneClass}`}>
          {it}
        </span>
      ))}
    </div>
  );
}

function AssistantPanel({ recommendation, evaluation, tracking, config, onSwitchRoles, onEndInterview }) {
  return (
    <aside className="glass rounded-2xl border border-violet-500/20 p-4 w-full lg:w-80 flex-shrink-0 flex flex-col gap-4 max-h-[70vh] overflow-y-auto">
      <div className="flex items-center gap-2">
        <HiSparkles className="text-violet-300 text-lg" />
        <h2 className="text-sm font-semibold text-white">Interview Assistant</h2>
        <span className="ml-auto text-[10px] px-2 py-0.5 rounded-full border border-violet-500/30 text-violet-300">
          Interviewer only
        </span>
      </div>

      {config && (
        <div className="text-[11px] text-slate-400 flex flex-wrap gap-x-3 gap-y-1">
          <span>Domain: <span className="text-slate-200">{config.domain}</span></span>
          <span>Difficulty: <span className="text-slate-200">{config.difficulty}</span></span>
          <span>Exp: <span className="text-slate-200">{config.experience}</span></span>
        </div>
      )}

      {/* Recommendation */}
      <div className="glass-dark rounded-xl p-3">
        <div className="flex items-center gap-1.5 mb-2">
          <HiLightBulb className="text-amber-300 text-sm" />
          <h3 className="text-xs font-semibold text-white/90">Recommended question</h3>
        </div>
        {recommendation ? (
          <>
            <p className="text-sm text-slate-100 mb-2">{recommendation.question}</p>
            {recommendation.expected_answer?.length > 0 && (
              <div className="mb-2">
                <p className="text-[10px] uppercase tracking-wide text-slate-500 mb-1">Expected answer</p>
                <ul className="list-disc list-inside space-y-0.5">
                  {recommendation.expected_answer.map((pt, i) => (
                    <li key={i} className="text-[11px] text-slate-300">{pt}</li>
                  ))}
                </ul>
              </div>
            )}
            <div className="flex flex-wrap gap-x-3 gap-y-1 text-[11px] text-slate-400 mb-2">
              {recommendation.difficulty && <span>Difficulty: <span className="text-slate-200">{recommendation.difficulty}</span></span>}
              {recommendation.candidate_level && <span>Level: <span className="text-slate-200">{recommendation.candidate_level}</span></span>}
              {recommendation.confidence_estimate && <span>Confidence: <span className="text-slate-200">{recommendation.confidence_estimate}</span></span>}
            </div>
            {recommendation.skills?.length > 0 && (
              <div className="mb-2">
                <p className="text-[10px] uppercase tracking-wide text-slate-500 mb-1">Skills tested</p>
                <Chips items={recommendation.skills} />
              </div>
            )}
            {recommendation.follow_up && (
              <p className="text-[11px] text-slate-400">
                <span className="text-slate-500">Follow-up:</span> {recommendation.follow_up}
              </p>
            )}
          </>
        ) : (
          <p className="text-xs text-slate-500">Waiting for enough transcript to suggest a question…</p>
        )}
      </div>

      {/* Interview progress tracking (spec Feature 6) */}
      <div className="glass-dark rounded-xl p-3">
        <h3 className="text-xs font-semibold text-white/90 mb-2">Interview progress</h3>
        {tracking ? (
          <div className="space-y-2">
            <div>
              <p className="text-[10px] uppercase tracking-wide text-slate-500 mb-1">
                Topics covered ({tracking.topicsCovered?.length || 0})
              </p>
              <Chips items={tracking.topicsCovered} tone="emerald" />
            </div>
            <div>
              <p className="text-[10px] uppercase tracking-wide text-slate-500 mb-1">Remaining topics</p>
              <Chips items={tracking.remainingTopics} />
            </div>
            <div>
              <p className="text-[10px] uppercase tracking-wide text-slate-500 mb-1">
                Questions asked ({tracking.questionsAsked?.length || 0})
              </p>
              {tracking.questionsAsked?.length > 0 ? (
                <ol className="list-decimal list-inside space-y-0.5">
                  {tracking.questionsAsked.slice(-4).map((q, i) => (
                    <li key={i} className="text-[11px] text-slate-400 truncate">{q}</li>
                  ))}
                </ol>
              ) : (
                <span className="text-xs text-slate-500">—</span>
              )}
            </div>
            {tracking.difficultyProgression?.length > 0 && (
              <div>
                <p className="text-[10px] uppercase tracking-wide text-slate-500 mb-1">Difficulty progression</p>
                <p className="text-[11px] text-slate-300">
                  {tracking.difficultyProgression.join(' → ')}
                </p>
              </div>
            )}
          </div>
        ) : (
          <p className="text-xs text-slate-500">No progress data yet.</p>
        )}
      </div>

      {/* Evaluation */}
      <div className="glass-dark rounded-xl p-3">
        <div className="flex items-center gap-1.5 mb-2">
          <HiChartBar className="text-cyan-300 text-sm" />
          <h3 className="text-xs font-semibold text-white/90">Live evaluation</h3>
        </div>
        {evaluation ? (
          <div className="space-y-1.5">
            <ScoreBar label="Correctness" value={evaluation.correctness} />
            <ScoreBar label="Depth" value={evaluation.depth} />
            <ScoreBar label="Confidence" value={evaluation.confidence} />
            <ScoreBar label="Communication" value={evaluation.communication} />
            <ScoreBar label="Completeness" value={evaluation.completeness} />
            <ScoreBar label="Problem solving" value={evaluation.problem_solving} />
            {(evaluation.strong_areas?.length > 0) && (
              <div className="pt-2">
                <p className="text-[10px] uppercase tracking-wide text-slate-500 mb-1">Strong areas</p>
                <Chips items={evaluation.strong_areas} tone="emerald" />
              </div>
            )}
            {(evaluation.weak_areas?.length > 0) && (
              <div className="pt-1">
                <p className="text-[10px] uppercase tracking-wide text-slate-500 mb-1">Weak areas</p>
                <Chips items={evaluation.weak_areas} tone="red" />
              </div>
            )}
          </div>
        ) : (
          <p className="text-xs text-slate-500">No evaluation yet.</p>
        )}
      </div>

      <div className="flex flex-col gap-2 mt-auto">
        <button onClick={onSwitchRoles} className="glass py-2.5 rounded-xl text-xs font-medium text-slate-200 hover:text-white border border-white/10">
          Switch roles (generate candidate report)
        </button>
        <button onClick={onEndInterview} className="py-2.5 rounded-xl text-xs font-medium text-red-300 border border-red-500/30 bg-red-500/10 hover:bg-red-500/20">
          End interview
        </button>
      </div>
    </aside>
  );
}

export default AssistantPanel;
