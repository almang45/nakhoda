import { expect, it } from "vitest";
import type { RequestCard, RequestGoal, RequestLane, RequestsView } from "@nakhoda/shared";
import { waitingCount } from "../src/requestText";

const card = (lane: RequestLane, goal?: RequestLane) => ({ lane, ...(goal ? { goal: { lane: goal } as RequestGoal } : {}) }) as RequestCard;
const other = [{ kind: "workspace", title: "w" }] as RequestsView["other"];

it("counts a goal once, and each card of a daemon that knows no goals", () => {
  expect(waitingCount(null)).toBe(0);
  // One goal with two parts that wait, one goal that runs.
  expect(waitingCount({ cards: [card("in_progress", "needs_you"), card("needs_you"), card("needs_you"), card("in_progress", "in_progress")], other })).toBe(2);
  expect(waitingCount({ cards: [card("needs_you"), card("needs_you"), card("in_progress")], other })).toBe(3);
});
