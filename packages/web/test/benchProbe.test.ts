import { statSync } from "node:fs";
import path from "node:path";
import { afterEach, describe, expect, it, vi } from "vitest";
import type { Terminal } from "@xterm/xterm";
import {
  FIXTURE_BYTES,
  clickWorkspace,
  createBenchProbe,
  installBenchProbe,
  latencyStats,
  measureEcho,
  measureFlood,
  measureSwitch,
  percentile,
} from "../src/benchProbe";
import { registerTerminal } from "../src/terminalRegistry";

/** Just enough of xterm: one line of text, its cursor, and the parse/render events the probe listens to. */
class FakeTerm {
  line = "";
  inputs: string[] = [];
  /** One visible row: the probe scans the viewport, which here is the single line. */
  readonly rows = 1;
  private parsed = new Set<() => void>();
  private rendered = new Set<() => void>();
  readonly buffer: { active: object };
  constructor(private onInput: (term: FakeTerm, data: string) => void = () => undefined) {
    const line = () => this.line;
    this.buffer = {
      active: {
        baseY: 0,
        cursorY: 0,
        viewportY: 0,
        get cursorX() {
          return line().length;
        },
        getLine: () => ({
          getCell: (x: number) => (x >= 0 && x < line().length ? { getChars: () => line()[x] } : undefined),
          translateToString: () => line(),
        }),
      },
    };
  }
  onWriteParsed = (fn: () => void) => this.listen(this.parsed, fn);
  onRender = (fn: () => void) => this.listen(this.rendered, fn);
  input = (data: string) => {
    this.inputs.push(data);
    this.onInput(this, data);
  };
  /** What the pty sends back, then xterm's parse and render callbacks. */
  write(text: string, render = true) {
    this.line = text === "\x7f" ? this.line.slice(0, -1) : this.line + text;
    for (const fn of [...this.parsed]) fn();
    if (render) this.render();
  }
  render() {
    for (const fn of [...this.rendered]) fn();
  }
  private listen(set: Set<() => void>, fn: () => void) {
    set.add(fn);
    return { dispose: () => set.delete(fn) };
  }
  asTerminal() {
    return this as unknown as Terminal;
  }
}
function fakeTerm(onInput?: (t: FakeTerm, data: string) => void): FakeTerm {
  return new FakeTerm(onInput);
}

/** A clock the fakes advance, so latencies are exact. */
function clock() {
  let t = 0;
  return { now: () => t, advance: (ms: number) => (t += ms) };
}

let cleanups: (() => void)[] = [];
afterEach(() => {
  for (const off of cleanups) off();
  cleanups = [];
  document.body.innerHTML = "";
  delete window.__nakhodaBench;
});

describe("percentile and latencyStats", () => {
  it("use nearest rank and report empty runs as null", () => {
    expect(percentile([15, 20, 35, 40, 50], 50)).toBe(35);
    expect(percentile([15, 20, 35, 40, 50], 95)).toBe(50);
    expect(percentile([], 50)).toBeNull();
    expect(latencyStats([3, 1, 2], 1)).toEqual({ n: 3, rejected: 1, p50: 2, p95: 3, max: 3 });
    expect(latencyStats([], 2)).toEqual({ n: 0, rejected: 2, p50: null, p95: null, max: null });
  });
});

describe("measureEcho", () => {
  it("pairs each keystroke with the render after its own echo and erases it again", async () => {
    const c = clock();
    const t = fakeTerm((self, data) =>
      queueMicrotask(() => {
        c.advance(data === "\x7f" ? 1 : 4);
        self.write(data);
      })
    );
    const stats = await measureEcho(t.asTerminal(), 3, { now: c.now, intervalMs: 0 });
    expect(stats).toEqual({ n: 3, rejected: 0, p50: 4, p95: 4, max: 4 });
    expect(t.inputs).toEqual(["a", "\x7f", "b", "\x7f", "c", "\x7f"]);
    expect(t.line).toBe("");
  });

  it("waits for the render that follows the parse, not an earlier one", async () => {
    const c = clock();
    const t = fakeTerm((self, data) =>
      queueMicrotask(() => {
        if (data === "\x7f") return self.write(data);
        self.render();
        c.advance(2);
        self.write(data, false);
        c.advance(3);
        self.render();
      })
    );
    const stats = await measureEcho(t.asTerminal(), 1, { now: c.now, intervalMs: 0 });
    expect(stats.p50).toBe(5);
  });

  it("rejects a sample whose own letter never comes back (other output, or a late echo)", async () => {
    const t = fakeTerm((self, data) => queueMicrotask(() => self.write(data === "\x7f" ? data : "z")));
    const stats = await measureEcho(t.asTerminal(), 2, { intervalMs: 0, timeoutMs: 5 });
    expect(stats).toMatchObject({ n: 0, rejected: 2, p50: null });
  });
});

describe("measureSwitch", () => {
  it("times click → first render after the new pane parses its snapshot", async () => {
    const c = clock();
    let shown: (() => void) | undefined;
    const click = (id: string) => {
      shown?.();
      const t = fakeTerm();
      queueMicrotask(() => {
        shown = registerTerminal(id, t.asTerminal());
        setTimeout(() => {
          c.advance(id === "ws-a" ? 30 : 50);
          t.write("snapshot");
        }, 0);
      });
    };
    const stats = await measureSwitch(["ws-a", "ws-b"], 2, { now: c.now, click, settleMs: 0 });
    cleanups.push(() => shown?.());
    expect(stats).toEqual({ n: 4, rejected: 0, p50: 30, p95: 50, max: 50 });
  });

  it("watches the pane that re-registered right after mounting, not the disposed first one", async () => {
    const c = clock();
    const live = fakeTerm();
    let offs: (() => void)[] = [];
    const click = (id: string) =>
      queueMicrotask(() => {
        offs = [registerTerminal(id, fakeTerm().asTerminal()), registerTerminal(id, live.asTerminal())];
        setTimeout(() => {
          c.advance(40);
          live.write("snapshot");
        }, 0);
      });
    const stats = await measureSwitch(["ws-s"], 1, { now: c.now, click, settleMs: 0 });
    cleanups.push(() => offs.forEach((off) => off()));
    expect(stats).toMatchObject({ n: 1, rejected: 0, p50: 40 });
  });

  it("rejects an attach that shows an error or an exit note instead of, or right after, its snapshot", async () => {
    let offs: (() => void)[] = [];
    const attach = (lines: string[]) => (id: string) =>
      queueMicrotask(() => {
        const t = fakeTerm();
        offs.push(registerTerminal(id, t.asTerminal()));
        setTimeout(() => {
          for (const line of lines) {
            t.line = "";
            t.write(line);
          }
        }, 0);
      });
    // An error note whose message holds "]" still counts as an end note.
    const failed = await measureSwitch(["ws-e"], 1, { click: attach(["[terminal error: [x] refused]"]), timeoutMs: 20, settleMs: 0 });
    offs.forEach((off) => off());
    offs = [];
    const ended = await measureSwitch(["ws-x"], 1, { click: attach(["$ ", "[session ended]"]), settleMs: 5 });
    cleanups.push(() => offs.forEach((off) => off()));
    expect(failed).toMatchObject({ n: 0, rejected: 1 });
    expect(ended).toMatchObject({ n: 0, rejected: 1 });
  });

  it("rejects a workspace already on screen and a click that mounts nothing", async () => {
    cleanups.push(registerTerminal("ws-a", fakeTerm().asTerminal()));
    const clicked: string[] = [];
    const stats = await measureSwitch(["ws-a", "ws-z"], 1, { click: (id) => clicked.push(id), timeoutMs: 5, settleMs: 0 });
    expect(stats).toMatchObject({ n: 0, rejected: 2 });
    expect(clicked).toEqual(["ws-z"]);
  });
});

describe("clickWorkspace", () => {
  it("clicks the sidebar row of the workspace", () => {
    document.body.innerHTML = '<button data-workspace-id="ws-a1"></button>';
    let clicks = 0;
    document.querySelector("button")!.addEventListener("click", () => clicks++);
    clickWorkspace("ws-a1");
    expect(clicks).toBe(1);
  });

  it("refuses ids that are not workspace ids and rows that do not exist", () => {
    expect(() => clickWorkspace('x"] , *')).toThrow(/not a workspace id/);
    expect(() => clickWorkspace("ws-missing")).toThrow(/no sidebar row/);
  });

  it("checks every row exists before the first switch, so no samples are lost midway", async () => {
    document.body.innerHTML = '<button data-workspace-id="ws-a1"></button>';
    let clicks = 0;
    document.querySelector("button")!.addEventListener("click", () => clicks++);
    await expect(createBenchProbe().switch(["ws-a1", "ws-hidden"], 1)).rejects.toThrow(/no sidebar row for workspace ws-hidden/);
    expect(clicks).toBe(0);
  });
});

describe("measureFlood", () => {
  const MiB = 1024 * 1024;
  /** A shell that echoes the command, prints `bytes` of fixture (then `extra`) and its end marker. */
  const flooder = (c: ReturnType<typeof clock>, bytes: number, extra = "") =>
    fakeTerm((self, data) =>
      queueMicrotask(() => {
        self.write(data);
        self.write("x".repeat(bytes) + extra);
        c.advance(2000);
        self.line = "";
        self.write(`BENCH_DONE_${markerOf(data)}`);
      })
    );
  const fixture = "/repo/docs/bench/fixtures/claude-session.typescript";
  /** The run id the probe typed after `BENCH DONE`. */
  const markerOf = (typed: string) => /BENCH DONE (\S+)\r$/.exec(typed)?.[1] ?? "none";

  it("types the cat loop and times it to its own rendered end marker", async () => {
    const c = clock();
    const t = flooder(c, 2 * MiB);
    const result = await measureFlood(t.asTerminal(), fixture, { now: c.now, loops: 2, fixtureBytes: MiB });
    expect(result).toEqual({ ms: 2000, mib: 2, mibPerSec: 1 });
    expect(t.inputs[0]).toMatch(
      /^clear; for i in \$\(seq 2\); do cat '\/repo\/docs\/bench\/fixtures\/claude-session\.typescript'; done; printf '%s_%s_%s\\n' BENCH DONE \d+_\d+\r$/
    );
    // The probe's own write wrapper is gone afterwards.
    expect(t.write).toBe(FakeTerm.prototype.write);
  });

  it("never ends on an earlier run's marker, from this page load or an earlier one", async () => {
    const c = clock();
    const first = flooder(c, 1);
    await measureFlood(first.asTerminal(), fixture, { now: c.now, loops: 1, fixtureBytes: 1 });
    const firstMarker = `BENCH_DONE_${markerOf(first.inputs[0])}`;
    // After a reload the counter starts at 1 again; the reattach snapshot may still show the old marker.
    const stale = fakeTerm((self) =>
      queueMicrotask(() => {
        self.write(firstMarker);
        self.line = "";
        self.write(`BENCH_DONE_${Date.now() - 60_000}_1`);
      })
    );
    await expect(measureFlood(stale.asTerminal(), fixture, { loops: 1, fixtureBytes: 1, timeoutMs: 20 })).rejects.toThrow(
      /did not finish/
    );
  });

  it("puts the time in the marker, so a reload never repeats it", async () => {
    const c = clock();
    const now = vi.spyOn(Date, "now").mockReturnValue(1_700_000_000_000);
    try {
      const t = flooder(c, 1);
      await measureFlood(t.asTerminal(), fixture, { now: c.now, loops: 1, fixtureBytes: 1 });
      expect(markerOf(t.inputs[0])).toMatch(/^1700000000000_\d+$/);
    } finally {
      now.mockRestore();
    }
  });

  it("fails when tmux dropped output: fewer bytes than the loop prints, or a resync redraw", async () => {
    const c = clock();
    await expect(
      measureFlood(flooder(c, MiB).asTerminal(), fixture, { now: c.now, loops: 2, fixtureBytes: MiB })
    ).rejects.toThrow(/dropped output.*wrote 1\.0 of 2\.0 MiB/);
    await expect(
      measureFlood(flooder(c, 2 * MiB, "\x1bc$ ").asTerminal(), fixture, { now: c.now, loops: 2, fixtureBytes: MiB })
    ).rejects.toThrow(/paused\/resynced/);
  });

  it("knows the committed fixture's size, so MiB/s stays right if the fixture is regenerated", () => {
    // Vitest runs from packages/web; under jsdom import.meta.url is not a file: URL.
    const fixture = path.resolve(process.cwd(), "../../docs/bench/fixtures/claude-session.typescript");
    expect(statSync(fixture).size).toBe(FIXTURE_BYTES);
  });

  it("refuses a path that could break out of the quotes and fails on timeout", async () => {
    await expect(measureFlood(fakeTerm().asTerminal(), "/tmp/x'; rm -rf ~")).rejects.toThrow(/fixture path/);
    await expect(measureFlood(fakeTerm().asTerminal(), "/tmp/fixture", { timeoutMs: 5 })).rejects.toThrow(/did not finish/);
  });
});

describe("the window probe", () => {
  it("installs on window, measures the only pane on screen and keeps results as JSON", async () => {
    const t = fakeTerm((self, data) => queueMicrotask(() => self.write(data)));
    cleanups.push(registerTerminal("ws-echo", t.asTerminal()));
    const probe = installBenchProbe(window);
    expect(window.__nakhodaBench).toBe(probe);
    const echo = await probe.echo(2);
    expect(echo).toMatchObject({ n: 2, rejected: 0 });
    expect(JSON.parse(probe.json())).toEqual({ echo });
  });

  it("needs an id when not exactly one pane is on screen, and a pane for that id", async () => {
    const probe = createBenchProbe();
    await expect(probe.echo(1)).rejects.toThrow(/pass a workspace id: 0 terminals/);
    await expect(probe.flood("/tmp/f", "ws-gone")).rejects.toThrow(/not on screen/);
    await expect(probe.switch([], 1)).resolves.toMatchObject({ n: 0, rejected: 0 });
  });
});
