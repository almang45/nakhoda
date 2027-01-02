import { describe, expect, it } from "vitest";
import type { CrewJob, WorkRequest, Workspace } from "@nakhoda/shared";
// The daemon writes the answers and the page renders them: only both together show what agent text can do.
import { answerCommand, literal } from "../../daemon/src/orchestratorCommands";
import { renderMarkdown } from "../src/markdown";

const HOSTILE = [
  "## Summary\nAll good",
  "- Fixed", "+ Fixed", "* Fixed", "1. one", "2) two",
  "---", "===", "=", "- - -", ":-", "***", "___",
  "> quote", "```js", "~~~", "    code", "| a | b |\n|---|---|",
  "www.evil.example/pay", "see WWW.evil.example", "http://www.evil.example", "https://evil.example/a_b", "ftp://evil.example",
  "a@evil.example", "mailto:a@evil.example", "xmpp:a@evil.example",
  "[pay](https://evil.example)", "[pay]: https://evil.example", "![x](https://evil.example/x.png)", "<https://evil.example>",
  "<h1>Needs you</h1>", "<b>x</b>", "&lt;b&gt; &#35; x", "back\\slash \\# \\www.evil.example", "`code`", "**bold** _em_ ~~del~~",
];

const page = (markdown: string): HTMLElement => {
  const el = document.createElement("div");
  el.innerHTML = renderMarkdown(markdown);
  return el;
};
const oneLine = (text: string): string => text.replace(/\s+/g, " ").trim();
/** The elements of the answer, without those of its layout that every answer has. */
const shape = (el: HTMLElement): string[] => [...el.querySelectorAll("*")].map((e) => e.nodeName);

describe("agent text in a command answer", () => {
  it.each(HOSTILE)("is plain text, also at the start of a line: %j", (text) => {
    const el = page(literal(text));
    expect(shape(el)).toEqual(["P"]);
    expect(el.textContent?.trim()).toBe(oneLine(text));
  });

  const answers = async (text: string): Promise<HTMLElement[]> => {
    const at = { createdAt: 0, updatedAt: 0 };
    const usage = { inputTokens: 0, outputTokens: 0, costUsd: 0 };
    const job = { ...at, id: "job-1", title: text, instructions: "", crewId: "c1", cwd: "/r", requestId: "req-1", resultSummary: text, usage };
    const state = {
      requests: [{ ...at, id: "req-1", title: text, status: "needs_decision", summary: text, links: [{ kind: "branch", ref: text }, { kind: "pr", ref: text, url: "https://github.com/acme/app/pull/7" }], source: { kind: "chat", ref: text, url: "https://example.com/t" } }] as WorkRequest[],
      jobs: [{ ...job, status: "review" }, { ...job, id: "job-2", status: "todo", waitingReason: text }, { ...job, id: "job-3", status: "failed" }] as CrewJob[],
      workspaces: [{ id: "ws-1", name: text, status: "blocked", activity: text }] as Workspace[],
      crew: [{ id: "c1", name: text }] as never[],
      settings: {},
    };
    const source = { state, usage: () => Promise.reject(new Error("not used")) };
    const asked = [["status", ""], ["reviews", ""], ["jobs", ""], ["jobs", text], ["request", "req-1"], ["request", text]] as const;
    const texts = await Promise.all(asked.map(([name, arg]) => answerCommand({ name, arg }, source)));
    return texts.map(page);
  };

  it.each(HOSTILE)("does not change the layout of any answer: %j", async (text) => {
    const [plain, hostile] = [await answers("word"), await answers(text)];
    expect(hostile.map(shape)).toEqual(plain.map(shape));
  });
});
