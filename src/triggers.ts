import api, { route } from "@forge/api";
import { Queue, type AsyncEvent } from "@forge/events";
import { extractDecision } from "./ai/extract";

/**
 * Jira triggers push jobs to async queues and return at once, so model calls never run inside a trigger's time
 * limit (spec 0004, 0003). Consumers do the work.
 *
 * M1 spikes (#15, #16): guardConsumer logs queue timing; captureConsumer fetches the comment plus two comments of
 * context and runs one Forge LLM extraction call, logging latency, tokens and credit cost without logging raw
 * comment or decision text. Full guard and capture storage logic replaces these bodies in M2.
 */

export const GUARD_QUEUE = "guard-queue";
export const CAPTURE_QUEUE = "capture-queue";

/** The parts of a Jira issue event we read (avi:jira:created|updated:issue). */
export interface IssueEvent {
  eventType?: string;
  selfGenerated?: boolean;
  issue?: { id?: string; key?: string };
  changelog?: { items?: { field?: string }[] };
}

/** The parts of avi:jira:commented:issue we read. */
export interface CommentEvent {
  eventType?: string;
  selfGenerated?: boolean;
  issue?: { id?: string; key?: string };
  comment?: { id?: string };
}

export interface GuardJob extends Record<string, unknown> {
  issueKey: string;
  eventType: string;
  /** Fields the update touched; the guard uses them to decide whether the freshness key changed (spec 0004). */
  changedFields: string[];
  queuedAt: number;
}

export interface CaptureJob extends Record<string, unknown> {
  issueKey: string;
  commentId: string;
  queuedAt: number;
}

export async function onIssueEvent(event: IssueEvent): Promise<void> {
  // Events caused by the app itself (for example the sample workspace) must not start a guard run loop.
  if (event.selfGenerated) return;
  const issueKey = event.issue?.key;
  if (!issueKey) return;

  const job: GuardJob = {
    issueKey,
    eventType: event.eventType ?? "unknown",
    changedFields: (event.changelog?.items ?? []).map((i) => i.field ?? "").filter(Boolean),
    queuedAt: Date.now(),
  };
  await new Queue({ key: GUARD_QUEUE }).push({ body: job });
}

export async function onCommentEvent(event: CommentEvent): Promise<void> {
  if (event.selfGenerated) return;
  const issueKey = event.issue?.key;
  const commentId = event.comment?.id;
  if (!issueKey || !commentId) return;

  // The rule-based pre-filter (spec 0003) runs here before queueing once it is built; the spike queues every comment.
  const job: CaptureJob = { issueKey, commentId, queuedAt: Date.now() };
  await new Queue({ key: CAPTURE_QUEUE }).push({ body: job });
}

export async function guardConsumer(event: AsyncEvent<GuardJob>): Promise<void> {
  const { issueKey, eventType, changedFields, queuedAt } = event.body;
  console.log(
    JSON.stringify({
      spike: "guard-consumer",
      issueKey,
      eventType,
      changedFields,
      waitedMs: Date.now() - queuedAt,
      retry: event.retryContext?.retryCount ?? 0,
    }),
  );
}

/** Extracts plain text from a Jira v3 ADF comment body (or returns a plain string as-is). */
export function adfToText(node: unknown): string {
  if (typeof node === "string") return node;
  if (!node || typeof node !== "object") return "";
  const n = node as { type?: string; text?: string; content?: unknown[] };
  if (n.type === "text" && typeof n.text === "string") return n.text;
  if (n.type === "hardBreak") return "\n";
  if (!Array.isArray(n.content)) return "";
  const sep = n.type === "paragraph" || n.type === "heading" ? "" : "\n";
  return n.content.map(adfToText).filter(Boolean).join(sep);
}

interface JiraCommentList {
  comments?: { id?: string; body?: unknown }[];
}

export async function captureConsumer(event: AsyncEvent<CaptureJob>): Promise<void> {
  const { issueKey, commentId, queuedAt } = event.body;
  const base = {
    spike: "capture-consumer",
    issueKey,
    commentId,
    waitedMs: Date.now() - queuedAt,
    retry: event.retryContext?.retryCount ?? 0,
  };

  const res = await api.asApp().requestJira(route`/rest/api/3/issue/${issueKey}/comment`);
  if (!res.ok) {
    console.log(JSON.stringify({ ...base, fetchStatus: res.status }));
    return;
  }

  const body = (await res.json()) as JiraCommentList;
  const comments = body.comments ?? [];
  const idx = comments.findIndex((c) => String(c.id) === String(commentId));
  if (idx === -1) {
    console.log(JSON.stringify({ ...base, fetchStatus: "comment_not_found" }));
    return;
  }

  const commentText = adfToText(comments[idx]?.body).trim();
  if (!commentText) {
    console.log(JSON.stringify({ ...base, skipped: "empty_comment" }));
    return;
  }
  const contextTexts = comments
    .slice(Math.max(0, idx - 2), idx)
    .map((c) => adfToText(c.body).trim())
    .filter(Boolean);

  const extraction = await extractDecision(commentText, contextTexts);
  console.log(
    JSON.stringify({
      ...base,
      llm: extraction.ok
        ? {
            ok: true,
            ...extraction.metrics,
            candidate: extraction.candidate !== null,
            rejectedReason: extraction.rejectedReason ?? null,
            kind: extraction.candidate?.kind ?? null,
            confidence: extraction.candidate?.confidence ?? null,
          }
        : {
            ok: false,
            reason: extraction.reason,
            error: extraction.error,
            ...extraction.metrics,
          },
    }),
  );
}
