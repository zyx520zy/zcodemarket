export function freshness(lastAt, nowMs, ttlMs) {
  if (!Number.isFinite(lastAt)) return 'miss'
  return nowMs - lastAt <= ttlMs ? 'fresh' : 'stale'
}
