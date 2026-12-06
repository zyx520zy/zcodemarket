/**
 * Abort plumbing shared by the import pipeline, the HTTP job and the CLI.
 * child_process rejects with an AbortError when its `signal` fires; the
 * pipeline and panel need one consistent, human-readable outcome.
 */

export function isAbortError(err: unknown): boolean {
  if (!err || typeof err !== "object") return false;
  const e = err as { name?: string; code?: string; message?: string };
  return e.name === "AbortError" || e.code === "ABORT_ERR" || /aborted/i.test(e.message ?? "");
}

export function abortedError(message = "导入已取消"): Error {
  const err = new Error(message);
  err.name = "AbortError";
  return err;
}