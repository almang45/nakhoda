import { expect, it } from "vitest";
import type { RequestCard, RequestGoal, RequestLane, RequestsView } from "@nakhoda/shared";
import { waitingCount } from "../src/requestText";

const card = (id: string, lane: RequestLane, goal?: RequestLane, parts: string[] = []) =>
  ({ id, lane, ...(goal ? { goal: { lane: goal, parts: parts.map((requestId) => ({ requestId })) } as RequestGoal } : {}) }) as RequestCard;
const other = [{ kind: "workspace", title: "w" }] as RequestsView["other"];

it("counts a goal once, and each card of a daemon that knows no goals", () => {
  expect(waitingCount(null)).toBe(0);
  // One goal with two parts that wait, one goal that runs.
  expect(waitingCount({ cards: [card("a", "in_progress", "needs_you", ["p", "q"]), card("p", "needs_you"), card("q", "needs_you"), card("b", "in_progress", "in_progress")], other })).toBe(2);
  expect(waitingCount({ cards: [card("a", "needs_you"), card("b", "needs_you"), card("c", "in_progress")], other })).toBe(3);
});
