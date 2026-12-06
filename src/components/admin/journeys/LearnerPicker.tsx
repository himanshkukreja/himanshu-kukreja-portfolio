"use client";

import { useEffect, useRef, useState } from "react";
import { fmtNum, timeAgo, useNow } from "@/components/admin/ui";
import type { RecordingLearner } from "@/lib/analytics/journeys";
import { fmtDuration } from "@/lib/analytics/recordingFilter";
import { cx } from "./bits";

/** "Name · email" (or the email alone) for a learner row, the chip and the picker button */
export const learnerLabel = (l: Pick<RecordingLearner, "name" | "email">) => (l.name && l.name.toLowerCase() !== l.email ? `${l.name} · ${l.email}` : l.email);

/**
 * Learner filter on Journeys → Recordings: the window's signed-in people with replays (recordings, active time), searchable
 * by name or email. Opens to the right of the button, or to its left when that would run off the screen (phones).
 */
export default function LearnerPicker({ learners, value, current, loading, failed, truncated, onPick }: { learners: RecordingLearner[]; value: string | null; current: string | null; loading: boolean; failed?: boolean; truncated?: boolean; onPick: (personId: string | null) => void }) {
  const [open, setOpen] = useState(false);
  const [alignRight, setAlignRight] = useState(false);
  const [q, setQ] = useState("");
  const box = useRef<HTMLDivElement>(null);
  const search = useRef<HTMLInputElement>(null);
  const now = useNow();
  useEffect(() => {
    if (!open) return;
    const away = (e: MouseEvent) => {
      if (box.current && !box.current.contains(e.target as Node)) setOpen(false);
    };
    const esc = (e: KeyboardEvent) => {
      if (e.key === "Escape") setOpen(false);
    };
    document.addEventListener("mousedown", away);
    document.addEventListener("keydown", esc);
    search.current?.focus();
    return () => {
      document.removeEventListener("mousedown", away);
      document.removeEventListener("keydown", esc);
    };
  }, [open]);
  const needle = q.trim().toLowerCase();
  const shown = needle ? learners.filter((l) => `${l.name || ""} ${l.email}`.toLowerCase().includes(needle)) : learners;
  const pick = (id: string | null) => {
    onPick(id);
    setOpen(false);
    setQ("");
  };
  return (
    <div ref={box} className="relative min-w-0">
      <button
        type="button"
        aria-haspopup="listbox"
        aria-expanded={open}
        title="Signed-in learners with recordings in this window"
        onClick={() => {
          const r = box.current?.getBoundingClientRect();
          if (r) setAlignRight(r.left + Math.min(360, window.innerWidth - 32) > window.innerWidth - 8);
          setOpen(!open);
        }}
        className={cx("flex min-h-10 max-w-[260px] items-center gap-2 border px-3 font-mono text-xs", value ? "border-signal bg-signal/10 text-fg" : "border-line-strong text-fg-2 hover:bg-surface-2 hover:text-fg")}
      >
        <span className="shrink-0 text-fg-4">learner</span>
        <span className="min-w-0 truncate">{value ? current || `${value.slice(0, 8)}…` : "all"}</span>
        <span aria-hidden className="shrink-0 text-fg-4">
          ▾
        </span>
      </button>
      {open && (
        <div className={cx("absolute top-full z-30 mt-1 flex w-[min(360px,calc(100vw-32px))] flex-col border border-line-strong bg-surface shadow-lg", alignRight ? "right-0" : "left-0")}>
          <input
            ref={search}
            type="search"
            value={q}
            onChange={(e) => setQ(e.target.value)}
            placeholder={learners.length ? `search ${fmtNum(learners.length)}${truncated ? "+" : ""} learners by name or email` : "search learners"}
            aria-label="Search learners by name or email"
            className="min-h-10 border-b border-line bg-bg px-2.5 font-mono text-xs text-fg placeholder:text-fg-4 focus:outline-none"
          />
          <ul role="listbox" aria-label="Learners with recordings" className="m-0 max-h-[320px] list-none overflow-y-auto p-0">
            <li>
              <button type="button" role="option" aria-selected={!value} onClick={() => pick(null)} className={cx("flex min-h-10 w-full items-center px-2.5 text-left font-mono text-xs hover:bg-surface-2", !value ? "text-signal-text" : "text-fg-2")}>
                all visitors
              </button>
            </li>
            {shown.map((l) => {
              const on = l.personId === value;
              return (
                <li key={l.personId}>
                  <button type="button" role="option" aria-selected={on} onClick={() => pick(l.personId)} className={cx("flex min-h-11 w-full items-center justify-between gap-3 px-2.5 py-1.5 text-left hover:bg-surface-2", on && "bg-signal/10")}>
                    <span className="min-w-0">
                      <span className={cx("block truncate text-[13px] font-semibold", on ? "text-signal-text" : "text-fg")}>{l.name || l.email}</span>
                      {l.name && <span className="block truncate font-mono text-[11px] text-fg-3">{l.email}</span>}
                    </span>
                    <span className="shrink-0 text-right font-mono text-[11px] leading-4">
                      <span className="block text-fg-2">
                        {l.recordings} rec · {fmtDuration(l.active)}
                      </span>
                      <span className="block text-fg-4">{timeAgo(l.last, now)}</span>
                    </span>
                  </button>
                </li>
              );
            })}
            {!shown.length && <li className="px-2.5 py-3 font-mono text-xs text-fg-4">{loading ? "loading…" : failed ? "couldn't load the learners, try again in a minute" : needle ? "no learner matches" : "no signed-in learners with recordings in this window"}</li>}
          </ul>
        </div>
      )}
    </div>
  );
}
