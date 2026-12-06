"use client";

import { useSearchParams } from "next/navigation";
import { useState } from "react";
import { FilterChips, Skeleton, useAdminData, type Chip } from "@/components/admin/ui";
import type { NotConfigured, RecordingLearnersRes, RecordingSort, RecordingsRes } from "@/lib/analytics/journeys";
import { fmtDuration, parseRecordingSort, RECORDING_SORTS } from "@/lib/analytics/recordingFilter";
import { DaysPicker, cx, useDays, useSetParams, PhErrorState } from "./bits";
import { CourseFilterBar, useCourseFilter } from "./CourseFilter";
import LearnerPicker, { learnerLabel } from "./LearnerPicker";
import RecordingList from "./RecordingList";
import { ShowIdleToggle, useShowIdle } from "./useShowIdle";
import SetupCard from "./SetupCard";

/**
 * Recordings: session replays, newest first or by active time / length (?sort=active|longest), filterable by person
 * (?person=: a PostHog person id, or a learner's Supabase id from /admin/learners) and page (?path=).
 */
export default function RecordingsTab() {
  const params = useSearchParams();
  const setParams = useSetParams();
  const days = useDays("7d");
  const person = params.get("person");
  const path = params.get("path");
  const sort = parseRecordingSort(params.get("sort"));
  const [pathDraft, setPathDraft] = useState(path || "");
  const [page, setPage] = useState(0);
  const [showIdle, setShowIdle] = useShowIdle();
  const cf = useCourseFilter();

  const qs = new URLSearchParams({ days: String(days), offset: String(page * 50) });
  if (person) qs.set("person", person);
  if (path) qs.set("path", path);
  if (showIdle) qs.set("idle", "1");
  if (cf.course !== "all") qs.set("course", cf.course);
  if (cf.includeStaging) qs.set("staging", "1");
  if (sort !== "newest") qs.set("order", sort);
  const { data, error, loading, refresh } = useAdminData<RecordingsRes | NotConfigured>(`/api/admin/posthog/recordings?${qs}`);
  // signed-in learners with replays in the window (the picker, and the name on the filter chip): one shared-cached query
  const learnersRes = useAdminData<RecordingLearnersRes | NotConfigured>(`/api/admin/posthog/recordings/learners?days=${days}`);
  if (data && data.configured === false) return <SetupCard status={data.status} />;
  const res = data as RecordingsRes | undefined;
  const learners = learnersRes.data?.configured ? learnersRes.data.learners : [];

  // ?person= may be a learner's Supabase id: the list answers with the PostHog person it means
  const personId = person ? (res?.person ?? person) : null;
  const learner = personId ? learners.find((l) => l.personId === personId || l.personId === person) : undefined;
  const sample = personId ? res?.recordings.find((r) => r.personId === personId) : undefined;
  const who = person ? (learner ? learnerLabel(learner) : sample?.who || `${person.slice(0, 8)}…`) : null;

  const chips: Chip[] = [];
  if (person) chips.push({ key: "person", label: "recordings of", value: learner ? learner.name || learner.email : who });
  if (path) chips.push({ key: "path", label: "page", value: path });
  const byTime = sort === "newest";

  return (
    <div className="flex flex-col gap-4">
      <div className="flex flex-wrap items-center gap-2">
        <form
          className="flex min-w-0 flex-[1_1_260px]"
          onSubmit={(e) => {
            e.preventDefault();
            setPage(0);
            const v = pathDraft.trim();
            setParams({ path: v ? (v.startsWith("/") ? v : `/${v}`) : null });
          }}
        >
          <label className="min-w-0 flex-1">
            <span className="sr-only">Filter by page path</span>
            <input
              value={pathDraft}
              onChange={(e) => setPathDraft(e.target.value)}
              placeholder="visited page, e.g. /"
              className="min-h-10 w-full border border-line-strong bg-surface px-3 font-mono text-[13px] text-fg placeholder:text-fg-4 focus:border-signal focus:outline-none"
            />
          </label>
          <button type="submit" className="min-h-10 border border-l-0 border-line-strong px-3 font-mono text-xs text-fg-2 hover:bg-surface-2">
            filter
          </button>
        </form>
        <LearnerPicker
          learners={learners}
          value={learner?.personId ?? personId}
          current={who}
          loading={learnersRes.loading}
          failed={!!learnersRes.error}
          truncated={learnersRes.data?.configured ? learnersRes.data.truncated : false}
          onPick={(id) => {
            setPage(0);
            setParams({ person: id });
          }}
        />
        <SortBar
          sort={sort}
          onSort={(v) => {
            setPage(0);
            setParams({ sort: v === "newest" ? null : v });
          }}
        />
        <DaysPicker fallback="7d" />
        <ShowIdleToggle on={showIdle} onChange={(v) => { setPage(0); setShowIdle(v); }} />
        <CourseFilterBar course={cf.course} includeStaging={cf.includeStaging} onCourse={(c) => { setPage(0); cf.setCourse(c); }} onStaging={(v) => { setPage(0); cf.setIncludeStaging(v); }} />
      </div>
      <FilterChips
        chips={chips}
        onRemove={(k) => {
          setPage(0);
          if (k === "path") setPathDraft("");
          setParams({ [k]: null });
        }}
        onClear={() => {
          setPage(0);
          setPathDraft("");
          setParams({ person: null, path: null });
        }}
      />
      {learner && (
        <p className="-mt-2 font-mono text-[11px] text-fg-3">
          {learner.recordings} recording{learner.recordings === 1 ? "" : "s"} · {fmtDuration(learner.active)} active · {fmtDuration(learner.duration)} total in this window
        </p>
      )}
      {error ? (
        <PhErrorState error={error} onRetry={refresh} />
      ) : loading && !res ? (
        <div className="flex flex-col gap-2">
          {Array.from({ length: 6 }, (_, i) => (
            <Skeleton key={i} className="h-[74px] w-full" />
          ))}
        </div>
      ) : res ? (
        <>
          <RecordingList
            includeIdle
            emphasis={sort === "active" ? "active" : "duration"}
            recordings={res.recordings}
            empty={person ? `No recordings of ${who} in this window` : path ? `No recordings that visited ${path}` : cf.course !== "all" ? "No recordings for this course filter in this window" : "No recordings in this window"}
          />
          {(page > 0 || res.hasNext) && (
            <div className="flex items-center justify-between gap-2">
              <button type="button" disabled={page === 0} onClick={() => setPage((p) => Math.max(0, p - 1))} className="min-h-10 border border-line-strong px-3 font-mono text-xs text-fg-2 hover:bg-surface-2 disabled:opacity-40">
                {byTime ? "← newer" : "← previous"}
              </button>
              <span className="font-mono text-[11px] text-fg-4">page {page + 1}</span>
              <button type="button" disabled={!res.hasNext} onClick={() => setPage((p) => p + 1)} className="min-h-10 border border-line-strong px-3 font-mono text-xs text-fg-2 hover:bg-surface-2 disabled:opacity-40">
                {byTime ? "older →" : "next →"}
              </button>
            </div>
          )}
        </>
      ) : null}
    </div>
  );
}

/** Newest / Most active / Longest (?sort=): the server orders the whole list, so every page follows it. */
function SortBar({ sort, onSort }: { sort: RecordingSort; onSort: (s: RecordingSort) => void }) {
  return (
    <div role="radiogroup" aria-label="Sort recordings" className="inline-flex max-w-full overflow-x-auto border border-line-strong [scrollbar-width:none]">
      {RECORDING_SORTS.map((o, i) => {
        const on = o.id === sort;
        return (
          <button
            key={o.id}
            type="button"
            role="radio"
            aria-checked={on}
            title={o.hint}
            onClick={() => onSort(o.id)}
            className={cx("min-h-10 shrink-0 whitespace-nowrap px-2.5 font-mono text-xs", i > 0 && "border-l border-line-strong", on ? "bg-signal font-semibold text-on-signal" : "text-fg-2 hover:bg-surface-2 hover:text-fg")}
          >
            {o.label}
          </button>
        );
      })}
    </div>
  );
}
