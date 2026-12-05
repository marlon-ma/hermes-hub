"use client";

import Link from "next/link";
import { Inbox } from "lucide-react";
import { useState } from "react";
import { LearningReviewDrawer, type LearningCandidateView, type LearningReview } from "./learning-review-drawer";
import { Panel, SearchField, TileList, Toolbar } from "@/components/ui";
import { filterLearningCandidates } from "@/lib/hermes/manage-views";

const filters = [{ id: "submitted", label: "To review" }, { id: "needs_changes", label: "Changes requested" }, { id: "approved", label: "Approved" }, { id: "all", label: "All submissions" }];

export function LearningInbox({ candidates, reviews, isOperator }: { candidates: LearningCandidateView[]; reviews: Record<string, LearningReview[]>; isOperator: boolean }) {
  const [view, setView] = useState("submitted");
  const [query, setQuery] = useState("");
  const visible = filterLearningCandidates(candidates, view, query);
  return (
    <div className="learning-inbox">
      <Panel as="section" className="learning-inbox-main" pad="md">
        <Toolbar>
          <SearchField aria-label="Search knowledge submissions" onChange={(event) => setQuery(event.target.value)} placeholder="Search submissions…" value={query} />
        </Toolbar>
        <div className="workspace-filters" aria-label="Submission status">
          {filters.map((filter) => <button key={filter.id} type="button" aria-pressed={view === filter.id} onClick={() => setView(filter.id)}>{filter.label}<em>{filterLearningCandidates(candidates, filter.id, "").length}</em></button>)}
        </div>
        {visible.length ? (
          <TileList well>
            {visible.map((candidate, index) => <LearningReviewDrawer key={`${candidate.id}:${candidate.status}`} candidate={candidate} index={index} isOperator={isOperator} reviews={reviews[candidate.id] ?? []} />)}
          </TileList>
        ) : (
          <div className="ui-empty">
            <span className="ui-empty-icon"><Inbox aria-hidden="true" /></span>
            <h2 className="ui-empty-title">{query ? "No matching submissions" : view === "submitted" ? "The queue is clear" : "Nothing in this view"}</h2>
            <p className="ui-empty-description">{query ? "Search a different title or clear the filters." : "New knowledge shared from Saad conversations appears here for review."}</p>
            <div className="ui-empty-actions">
              {query || view !== "all"
                ? <button className="secondary-button" type="button" onClick={() => { setQuery(""); setView("all"); }}>View all submissions</button>
                : <Link className="secondary-button" href="/home?workspace=company">Open Ask Stack</Link>}
            </div>
          </div>
        )}
        {visible.length ? <p className="learning-result-count">{visible.length} shown · latest {candidates.length} submissions</p> : null}
      </Panel>
      <Panel as="aside" className="learning-inbox-aside" pad="md" tone="soft">
        <strong>Good knowledge earns its place.</strong>
        <p>Review the source, read the proposed learning, and check any redactions before approving.</p>
        <strong>Approval is the first step.</strong>
        <p>Approved submissions move into a release. Evaluation and activation happen in Publishing.</p>
        <Link href="/knowledge">Browse published knowledge →</Link>
      </Panel>
    </div>
  );
}
