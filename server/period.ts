const DAY_MS = 86_400_000;

export function periodStart(days: number, now = Date.now()): number {
  return days > 0 ? now - days * DAY_MS : 0;
}
