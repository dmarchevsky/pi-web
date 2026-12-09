import { spawn } from "node:child_process";

// A scheduled job's check script (docs/agents/schedules.md): a shell command run in the
// job's folder before the agent, so a slot with nothing to do costs no model turn.
// Exit 0 runs the agent, exit 1 skips the run, anything else fails it.

export type ScheduleCheckOutcome = "run" | "skip" | "error";

export interface ScheduleCheckResult {
  outcome: ScheduleCheckOutcome;
  stdout: string;
  /** stdout and stderr together, in the order they came. */
  output: string;
  exitCode: number | null;
  /** Set when the outcome is error. */
  error?: string;
}

export interface ScheduleCheckOptions {
  cwd: string;
  /** Added to the server's environment. */
  env?: Record<string, string>;
  timeoutMs: number;
}

// Kept per stream: a chatty check must not hold the server's memory.
const MAX_CAPTURE_BYTES = 64 * 1024;
// After SIGTERM, how long a check has before SIGKILL.
const KILL_GRACE_MS = 2_000;

function describeTimeout(ms: number): string {
  return ms >= 60_000 && ms % 60_000 === 0 ? `${ms / 60_000} min` : `${Math.round(ms / 1000)} s`;
}

/** Keeps the newest bytes once a stream passes the cap, since a script's verdict is usually last. */
class Capture {
  private chunks: Buffer[] = [];
  private size = 0;

  push(chunk: Buffer): void {
    this.chunks.push(chunk);
    this.size += chunk.length;
    while (this.size > MAX_CAPTURE_BYTES && this.chunks.length > 1) {
      this.size -= this.chunks.shift()!.length;
    }
  }

  text(): string {
    const all = Buffer.concat(this.chunks);
    return all.subarray(Math.max(0, all.length - MAX_CAPTURE_BYTES)).toString("utf8");
  }
}

/** Runs `command` through the user's shell and reads its exit code as the run's verdict. */
export function runScheduleCheck(command: string, options: ScheduleCheckOptions): Promise<ScheduleCheckResult> {
  const windows = process.platform === "win32";
  return new Promise((resolve) => {
    const stdout = new Capture();
    const output = new Capture();
    let settled = false;
    let timedOut = false;
    let killTimer: ReturnType<typeof setTimeout> | undefined;
    const finish = (result: ScheduleCheckResult) => {
      if (settled) return;
      settled = true;
      clearTimeout(timer);
      if (killTimer) clearTimeout(killTimer);
      resolve(result);
    };

    const child = windows
      ? spawn(command, { cwd: options.cwd, env: { ...process.env, ...options.env }, shell: true, stdio: ["ignore", "pipe", "pipe"], windowsHide: true })
      // Its own process group, so a timeout ends whatever the script started too.
      : spawn(process.env.SHELL || "/bin/sh", ["-c", command], { cwd: options.cwd, env: { ...process.env, ...options.env }, stdio: ["ignore", "pipe", "pipe"], detached: true });

    const signal = (name: NodeJS.Signals) => {
      try {
        if (!windows && child.pid) process.kill(-child.pid, name);
        else child.kill(name);
      } catch {
        // Already gone.
      }
    };

    const timer = setTimeout(() => {
      timedOut = true;
      signal("SIGTERM");
      killTimer = setTimeout(() => signal("SIGKILL"), KILL_GRACE_MS);
      killTimer.unref?.();
    }, options.timeoutMs);
    timer.unref?.();

    child.stdout?.on("data", (chunk: Buffer) => {
      stdout.push(chunk);
      output.push(chunk);
    });
    child.stderr?.on("data", (chunk: Buffer) => output.push(chunk));

    child.on("error", (error) => {
      finish({ outcome: "error", stdout: stdout.text(), output: output.text(), exitCode: null, error: `Check could not start: ${error.message}` });
    });
    child.on("close", (code, signalName) => {
      const base = { stdout: stdout.text(), output: output.text(), exitCode: code };
      if (timedOut) {
        finish({ ...base, outcome: "error", error: `Check timed out after ${describeTimeout(options.timeoutMs)}` });
      } else if (code === 0) {
        finish({ ...base, outcome: "run" });
      } else if (code === 1) {
        finish({ ...base, outcome: "skip" });
      } else {
        finish({ ...base, outcome: "error", error: code === null ? `Check was killed by ${signalName ?? "a signal"}` : `Check exited with code ${code}` });
      }
    });
  });
}
