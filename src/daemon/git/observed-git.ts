import { STDIO_DRAIN_MS } from "../../shared/limits.ts";
import { streamClosed } from "../driver/process.ts";
import type { BoundLaunch } from "../worker-exit.ts";
import { GitError, type GitRun } from "./git.ts";

export async function observedGit(
  launch: BoundLaunch, command: string, args: readonly string[], env: NodeJS.ProcessEnv,
  timeoutMs: number, maxBuffer: number, stdin?: string, signal?: AbortSignal,
): Promise<GitRun> {
  const timeout = AbortSignal.timeout(timeoutMs);
  const stop = signal ? AbortSignal.any([signal, timeout]) : timeout;
  const cancelled = () => signal?.aborted
    ? new DOMException("Git operation aborted", "AbortError")
    : new GitError("timeout", `git 超过 ${Math.round(timeoutMs / 1000)} 秒没有结束，已中止。`);
  const target = await launch.start({ command, args, cwd: process.cwd(), env, mode: "inherit" }, () => !stop.aborted)
    .catch((error: NodeJS.ErrnoException) => {
      if (stop.aborted) throw cancelled();
      if (error.code === "ENOENT") throw new GitError("git_missing", "找不到 git 程序，请先安装 git，并确认它在 PATH 里。");
      throw new GitError("git_failed", `git 没能运行：${error.message}`);
    });
  const kill = () => target.signal("SIGKILL");
  if (stop.aborted) kill();
  stop.addEventListener("abort", kill, { once: true });
  let failure: Error | undefined;
  function collect(stream: typeof target.stdout) {
    const chunks: Buffer[] = [];
    let bytes = 0;
    stream.on("error", (error) => { failure ??= error; kill(); });
    stream.on("data", (chunk: Buffer) => {
      bytes += chunk.length;
      if (bytes <= maxBuffer) chunks.push(chunk);
      else if (!failure) {
        failure = new GitError("git_failed", "git 输出超过上限");
        kill();
      }
    });
    return () => Buffer.concat(chunks).toString();
  }
  const stdout = collect(target.stdout);
  const stderr = collect(target.stderr);
  target.stdin?.end(stdin);
  const { code } = await target.main;
  stop.removeEventListener("abort", kill);
  const timer = setTimeout(() => {
    failure ??= new GitError("git_failed", "git 输出未结束");
    target.stdout.destroy();
    target.stderr.destroy();
  }, STDIO_DRAIN_MS);
  await Promise.all([streamClosed(target.stdout), streamClosed(target.stderr)]);
  clearTimeout(timer);
  if (stop.aborted) throw cancelled();
  if (failure) throw failure;
  if (code === null) throw new GitError("git_failed", "git 异常退出");
  return { code, stdout: stdout(), stderr: stderr() };
}
