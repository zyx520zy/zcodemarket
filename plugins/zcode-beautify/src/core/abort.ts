/**
 * Abort helper shared by the import pipeline, the HTTP job and the CLI.
 * child_process rejects with an AbortError when its `signal` fires; callers
 * need to recognise that error instead of reporting it as a failure.
 */

export function isAbortError(err: unknown): boolean {
  if (!err || typeof err !== "object") return false;
  const e = err as { name?: string; code?: string; message?: string };
  return e.name === "AbortError" || e.code === "ABORT_ERR" || /aborted/i.test(e.message ?? "");
}