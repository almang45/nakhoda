import type { ApprovalDecision, ApprovalQuestion, PendingApproval } from "@nakhoda/shared";
import { ValidationError } from "../runtime/engines.js";
import type { PermissionReply } from "../runtime/chatRunner.js";
import type { ApprovalOutcome, DecisionExtras } from "./approvals.js";
import { sanitizeText, summarizeToolInput } from "./hookPayload.js";

// AskUserQuestion allows 1-4 questions with 2-4 options; anything bigger did not come from it.
const MAX_QUESTIONS = 4;
const MAX_OPTIONS = 4;
const MAX_LABEL_CHARS = 200;
const MAX_TEXT_CHARS = 1000;
const MAX_PLAN_CHARS = 64 * 1024;
const MAX_ANSWER_CHARS = 2000;
const MAX_MESSAGE_CHARS = 2000;

type RequestDetails = Pick<PendingApproval, "toolName" | "inputSummary" | "kind" | "questions" | "plan">;

function parseQuestions(raw: unknown): ApprovalQuestion[] | null {
  if (!Array.isArray(raw) || raw.length === 0 || raw.length > MAX_QUESTIONS) return null;
  const questions: ApprovalQuestion[] = [];
  for (const q of raw) {
    if (!q || typeof q !== "object") return null;
    const { question, header, options, multiSelect } = q as Record<string, unknown>;
    if (typeof question !== "string" || !Array.isArray(options) || options.length === 0 || options.length > MAX_OPTIONS) {
      return null;
    }
    const parsed: ApprovalQuestion["options"] = [];
    for (const o of options) {
      const label = (o as Record<string, unknown> | null)?.label;
      const description = (o as Record<string, unknown> | null)?.description;
      if (typeof label !== "string") return null;
      parsed.push({
        label: sanitizeText(label, MAX_LABEL_CHARS),
        description: typeof description === "string" ? sanitizeText(description, MAX_TEXT_CHARS) : "",
      });
    }
    questions.push({
      question: sanitizeText(question, MAX_TEXT_CHARS),
      header: typeof header === "string" ? sanitizeText(header, MAX_LABEL_CHARS) : "",
      options: parsed,
      multiSelect: multiSelect === true,
    });
  }
  return questions;
}

/** What the approval card shows for a chat permission prompt; malformed questions fall back to a plain permission. */
export function describeChatRequest(toolName: string, input: Record<string, unknown>): RequestDetails {
  const name = sanitizeText(toolName, MAX_LABEL_CHARS);
  if (toolName === "AskUserQuestion") {
    const questions = parseQuestions(input.questions);
    if (questions) return { kind: "question", toolName: name, inputSummary: "", questions };
  }
  if (toolName === "ExitPlanMode" && typeof input.plan === "string") {
    return { kind: "plan", toolName: name, inputSummary: "", plan: sanitizeText(input.plan, MAX_PLAN_CHARS) };
  }
  return { kind: "permission", toolName: name, inputSummary: summarizeToolInput(toolName, input) };
}

/**
 * Checks what came with a decision against the request it answers: answers only for an allowed question
 * (one per asked question, keyed by its text), a message only when a plan is sent back.
 */
export function validateDecisionExtras(
  approval: PendingApproval,
  decision: ApprovalDecision,
  body: { answers?: unknown; message?: unknown }
): DecisionExtras {
  const kind = approval.kind ?? "permission";
  if (kind === "question" && decision === "always") throw new ValidationError("a question is answered with allow or deny");
  if (kind === "plan" && decision === "always") throw new ValidationError("a plan is approved with allow or sent back with deny");

  const extras: DecisionExtras = {};
  if (body.answers !== undefined) {
    if (kind !== "question" || decision !== "allow") throw new ValidationError("answers only go with allow on a question");
    if (!body.answers || typeof body.answers !== "object" || Array.isArray(body.answers)) {
      throw new ValidationError("answers must be an object of question text to answer");
    }
    const asked = new Set((approval.questions ?? []).map((q) => q.question));
    const entries = Object.entries(body.answers as Record<string, unknown>);
    for (const [question, answer] of entries) {
      if (!asked.has(question)) throw new ValidationError("answers name a question that was not asked");
      if (typeof answer !== "string" || !answer.trim() || answer.length > MAX_ANSWER_CHARS) {
        throw new ValidationError(`each answer must be 1-${MAX_ANSWER_CHARS} characters`);
      }
    }
    // fromEntries defines own properties, so a question named "__proto__" stays a plain key.
    const answers = Object.fromEntries(entries) as Record<string, string>;
    if (Object.keys(answers).length !== asked.size) throw new ValidationError("answer every question");
    extras.answers = answers;
  } else if (kind === "question" && decision === "allow") {
    throw new ValidationError("answers are required to answer a question");
  }

  if (body.message !== undefined) {
    if (kind !== "plan" || decision !== "deny") throw new ValidationError("a message only goes with deny on a plan");
    if (typeof body.message !== "string" || body.message.length > MAX_MESSAGE_CHARS) {
      throw new ValidationError(`message must be at most ${MAX_MESSAGE_CHARS} characters`);
    }
    if (body.message.trim()) extras.message = body.message.trim();
  }
  return extras;
}

const DENIED = "Denied by the user from the Nakhoda web UI.";
const NO_ANSWER = "No answer from the user in the Nakhoda web UI; do not retry this call, continue without it or ask in your reply.";

/**
 * Answers come keyed by the sanitized question text the card showed; Claude matches them on its own text,
 * so map each back by re-sanitizing the original the same way describeChatRequest did.
 */
function originalKeys(input: Record<string, unknown>, answers: Record<string, string>): Record<string, string> {
  const raw: unknown[] = Array.isArray(input.questions) ? input.questions : [];
  const shown = new Map(Object.entries(answers));
  const pairs: Array<[string, string]> = [];
  for (const q of raw) {
    const original = (q as Record<string, unknown> | null)?.question;
    const answer = typeof original === "string" ? shown.get(sanitizeText(original, MAX_TEXT_CHARS)) : undefined;
    if (typeof original === "string" && answer !== undefined) pairs.push([original, answer]);
  }
  return Object.fromEntries(pairs);
}

/** Turns the user's decision into the control_response Claude gets for a can_use_tool request. */
export function permissionReply(
  toolName: string,
  input: Record<string, unknown>,
  outcome: ApprovalOutcome
): PermissionReply {
  if (outcome.kind !== "decided") return { behavior: "deny", message: NO_ANSWER };
  if (outcome.decision === "deny") {
    if (toolName === "ExitPlanMode") {
      return {
        behavior: "deny",
        message: outcome.message ? `The user sent the plan back: ${outcome.message}` : "The user sent the plan back; revise it.",
      };
    }
    return { behavior: "deny", message: DENIED };
  }
  if (toolName === "AskUserQuestion" && outcome.answers) {
    return { behavior: "allow", updatedInput: { ...input, answers: originalKeys(input, outcome.answers) } };
  }
  // "always" is remembered by Nakhoda (exact command / tool), never sent as Claude's broader rule suggestions.
  return { behavior: "allow", updatedInput: input };
}
