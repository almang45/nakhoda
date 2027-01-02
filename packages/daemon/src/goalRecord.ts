import {
  MISSING_KINDS,
  SEVERITIES,
  SOURCE_KINDS,
  type AnswerDelivery,
  type CrewJob,
  type JobRound,
  type RequestLink,
  type GoalDecision,
  type GoalRecord,
  type GoalRecordView,
  type GoalReport,
  type MissingItem,
  type MissingRecord,
  type WorkRequest,
  type WorkSource,
} from "@nakhoda/shared";
import { logEvent } from "./log.js";

/** Answered ones beyond this are dropped, oldest first; one that is open or still on its way never is. */
export const MAX_DECISIONS = 100;
export const MAX_REPORTS = 50;

export const isOpenDecision = (d: GoalDecision): boolean => d.answer === undefined;

export const openDecisions = ({ record }: WorkRequest): GoalDecision[] => (record?.decisions ?? []).filter(isOpenDecision);

/**
 * The open decisions are the truth; `needs_decision` only repeats them, also for a daemon that does not know them (up
 * to 0.3.14). One that was set without any decision is left alone.
 */
export function syncDecisionStatus(request: WorkRequest): boolean {
  const before = request.status;
  if (!request.record?.decisions?.length || (before !== "active" && before !== "needs_decision")) return false;
  request.status = openDecisions(request).length > 0 ? "needs_decision" : "active";
  return request.status !== before;
}

const DELIVERIES: readonly unknown[] = ["waiting", "sending", "sent", "unknown", "nobody"] satisfies AnswerDelivery[];

type Fields = Record<string, unknown>;
/** Notes the name of a field that was damaged, never what was in it. */
type Lost = (field: string) => void;

const isText = (v: unknown): v is string => typeof v === "string";
const isTime = (v: unknown): v is number => typeof v === "number" && !Number.isNaN(new Date(v).getTime());
export const isFields = (v: unknown): v is Fields => typeof v === "object" && v !== null && !Array.isArray(v);
const isHttpUrl = (v: unknown): boolean => isText(v) && URL.canParse(v) && ["http:", "https:"].includes(new URL(v).protocol);
const isOneOf = (list: readonly unknown[]) => (v: unknown): boolean => list.includes(v);

/** Drops `key` when it is there and damaged. */
function keepIf(from: Fields, key: string, ok: (v: unknown) => boolean, lost: Lost, name: string): void {
  if (from[key] === undefined || ok(from[key])) return;
  delete from[key];
  lost(`${name}.${key}`);
}

/** Puts `fallback` in place of a field that has to be there. */
function need(from: Fields, key: string, ok: (v: unknown) => boolean, fallback: unknown, lost: Lost, name: string): void {
  if (ok(from[key])) return;
  from[key] = fallback;
  lost(`${name}.${key}`);
}

function repairPerson(from: Fields, key: string, lost: Lost, name: string): void {
  if (!isFields(from[key])) from[key] = {};
  const who = from[key] as Fields;
  need(who, "workspaceId", isText, "", lost, `${name}.${key}`);
  need(who, "name", isText, "unknown", lost, `${name}.${key}`);
  keepIf(who, "crewId", isText, lost, `${name}.${key}`);
}

/** The entries that can be used, each repaired by `repair`, which answers whether it can. Undefined when the list is damaged, or nothing of it is left: that is not the same as an empty one. */
function repairList(value: unknown, lost: Lost, name: string, repair: (item: unknown) => boolean): unknown[] | undefined {
  if (!Array.isArray(value)) {
    lost(name);
    return undefined;
  }
  const kept = value.filter(repair);
  if (kept.length < value.length) lost(`${name}[]`);
  return kept.length > 0 || value.length === 0 ? kept : undefined;
}

function repairDecision(item: unknown, at: number, lost: Lost): boolean {
  if (!isFields(item) || !isText(item.id) || !isText(item.question)) return false;
  const name = "decisions[]";
  need(item, "reason", isText, "", lost, name);
  repairPerson(item, "askedBy" satisfies keyof GoalDecision, lost, name);
  need(item, "askedAt", isTime, at, lost, name);
  // Damaged or not, it says that there was one.
  if (item.earlierAnswer !== undefined) need(item, "earlierAnswer", (v) => v === true, true, lost, name);
  keepIf(item, "deliveryAt", isTime, lost, name);
  const parts = ["answer", "answerReason", "answeredAt", "delivery", "deliveryAt"] satisfies Array<keyof GoalDecision>;
  const reasonReads = item.answerReason === undefined || isText(item.answerReason);
  if (!isOneOf(["approve", "refuse"])(item.answer) || !reasonReads) {
    // Open again: without its reason an answer can lose a condition. What is left of it must not be sent. Only one that waits was surely read by no Lead.
    if (parts.some((key) => item[key] !== undefined) && item.delivery !== ("waiting" satisfies AnswerDelivery)) item.earlierAnswer = true;
    for (const key of parts) keepIf(item, key, () => false, lost, name);
  } else {
    need(item, "answeredAt", isTime, at, lost, name);
    // It may have been typed.
    need(item, "delivery", isOneOf(DELIVERIES), "unknown" satisfies AnswerDelivery, lost, name);
  }
  return true;
}

function repairReport(item: unknown, at: number, lost: Lost): boolean {
  if (!isFields(item) || !isText(item.text)) return false;
  need(item, "at", isTime, at, lost, "reports[]");
  repairPerson(item, "by" satisfies keyof GoalReport, lost, "reports[]");
  return true;
}

function repairMissing(item: unknown, lost: Lost): boolean {
  if (!isFields(item) || !isText(item.text)) return false;
  need(item, "kind", isOneOf(MISSING_KINDS), "other" satisfies MissingItem["kind"], lost, "missing.items[]");
  keepIf(item, "severity", isOneOf(SEVERITIES), lost, "missing.items[]");
  return true;
}

function setList(on: Fields, key: string, list: unknown[] | undefined): void {
  if (list) on[key] = list;
  else delete on[key];
}

function repairLink(item: unknown, lost: Lost): boolean {
  if (!isFields(item) || !isText(item.kind) || !isText(item.ref)) return false;
  keepIf(item, "url" satisfies keyof RequestLink, isText, lost, "links[]");
  keepIf(item, "pull" satisfies keyof RequestLink, isFields, lost, "links[]");
  return true;
}

function repairRecord(record: Fields, at: number, lost: Lost): void {
  keepIf(record, "goal", isText, lost, "record");
  if (record.acceptance !== undefined) setList(record, "acceptance", repairList(record.acceptance, lost, "acceptance", isText));
  if (record.reports !== undefined) setList(record, "reports", repairList(record.reports, lost, "reports", (r) => repairReport(r, at, lost)));
  if (record.decisions !== undefined) setList(record, "decisions", repairList(record.decisions, lost, "decisions", (d) => repairDecision(d, at, lost)));
  keepIf(record, "missing", isFields, lost, "record");
  if (!isFields(record.missing)) return;
  const { missing } = record;
  setList(missing, "items", repairList(missing.items, lost, "missing.items", (i) => repairMissing(i, lost)));
  // Without items it would read as "nothing is missing".
  if (!missing.items) return void delete record.missing;
  // 0: older than every job, so it reads as out of date.
  need(missing, "updatedAt", isTime, 0, lost, "missing");
  repairPerson(missing, "by" satisfies keyof MissingRecord, lost, "missing");
}

/** A time that is there but is none. An absent one stays absent, as in the files of older versions. */
function needTime(of: Fields, key: string, instead: number, lost: Lost, where: string): void {
  if (of[key] !== undefined) need(of, key, isTime, instead, lost, where);
}

/** A file that was edited or damaged costs what is damaged, never the start of the daemon. Answers the names of what was lost. */
function repairFields(request: WorkRequest): string[] {
  const names = new Set<string>();
  const lost: Lost = (field) => names.add(field);
  const raw = request as unknown as Fields;
  const at = isTime(request.updatedAt) ? request.updatedAt : 0;
  needTime(raw, "updatedAt", at, lost, "request");
  needTime(raw, "createdAt", at, lost, "request");
  if (raw.links !== undefined) raw.links = repairList(raw.links, lost, "links", (l) => repairLink(l, lost)) ?? [];
  keepIf(raw, "record", isFields, lost, "request");
  if (isFields(raw.record)) repairRecord(raw.record, at, lost);
  const usable = (v: unknown): boolean => isFields(v) && isText(v.ref) && isOneOf(SOURCE_KINDS)(v.kind);
  keepIf(raw, "source", usable, lost, "request");
  if (isFields(raw.source)) {
    keepIf(raw.source, "url" satisfies keyof WorkSource, isHttpUrl, lost, "source");
    for (const key of ["title", "requestedBy"] satisfies Array<keyof WorkSource>) keepIf(raw.source, key, isText, lost, "source");
  }
  return [...names];
}

function repairRound(item: unknown, job: CrewJob, lost: Lost): boolean {
  if (!isFields(item) || !isText(item.kind)) return false;
  needTime(item, "startedAt", job.createdAt ?? 0, lost, "rounds[]");
  needTime(item, "endedAt", job.updatedAt ?? 0, lost, "rounds[]");
  for (const key of ["feedback", "resultText", "freshReason"] satisfies Array<keyof JobRound>) keepIf(item, key, isText, lost, "rounds[]");
  keepIf(item, "usage" satisfies keyof JobRound, isFields, lost, "rounds[]");
  return true;
}

/** Runs on every start, before `migrateRequests`, which gives a job whose rounds are all lost a first one. True when something changed. */
export function repairJobs(jobs: CrewJob[]): boolean {
  let changed = false;
  for (const job of jobs) {
    const names = new Set<string>();
    const lost: Lost = (field) => names.add(field);
    const raw = job as unknown as Fields;
    needTime(raw, "createdAt", 0, lost, "job");
    needTime(raw, "updatedAt", job.createdAt ?? 0, lost, "job");
    for (const key of ["requestId", "parentId", "feedback", "resultSummary"] satisfies Array<keyof CrewJob>) keepIf(raw, key, isText, lost, "job");
    keepIf(raw, "usage" satisfies keyof CrewJob, isFields, lost, "job");
    if (raw.rounds !== undefined) setList(raw, "rounds", repairList(raw.rounds, lost, "rounds", (r) => repairRound(r, job, lost)));
    if (names.size === 0) continue;
    changed = true;
    logEvent("warn", "goals", "damaged_fields_dropped", { jobId: job.id, fields: [...names] });
  }
  return changed;
}

/** Runs on every start. True when something changed. */
export function repairRecords(requests: WorkRequest[]): boolean {
  let changed = false;
  for (const request of requests) {
    const lost = repairFields(request);
    if (lost.length > 0) {
      changed = true;
      logEvent("warn", "goals", "damaged_fields_dropped", { requestId: request.id, fields: lost });
    }
    if (syncDecisionStatus(request)) changed = true;
    for (const d of request.record?.decisions ?? []) {
      if (d.delivery !== "sending") continue;
      // The daemon ended while it was typed.
      d.delivery = "unknown";
      d.deliveryAt = Date.now();
      changed = true;
      logEvent("warn", "goals", "answer_delivery_unknown", { requestId: request.id, decisionId: d.id });
    }
  }
  return changed;
}

/** Drops what is over the limits, oldest first. */
export function trimHistory(record: GoalRecord): void {
  if (record.reports) record.reports = record.reports.slice(-MAX_REPORTS);
  const decisions = record.decisions ?? [];
  const over = decisions.length - MAX_DECISIONS;
  const settled = decisions.filter((d) => !isOpenDecision(d) && d.delivery !== "waiting" && d.delivery !== "sending");
  const dropped = new Set(settled.slice(0, Math.max(0, over)));
  if (dropped.size > 0) record.decisions = decisions.filter((d) => !dropped.has(d));
}

export function recordView({ missing, reports: _reports, ...rest }: GoalRecord, partsChangedSince: (at: number) => number): GoalRecordView {
  return { ...rest, ...(missing ? { missing: { ...missing, partsChanged: partsChangedSince(missing.updatedAt) } } : {}) };
}

/** Lists, events and command replies go to every client and into agents' context, so they leave the texts out. */
export function withoutRecord({ record: _record, ...request }: WorkRequest): Omit<WorkRequest, "record"> {
  return request;
}
