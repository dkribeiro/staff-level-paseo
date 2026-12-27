const WEEK_MINUTES = 7 * 24 * 60;

/**
 * A usage window's length. Paseo supplies it for some providers; for the rest, a `weekly` window is a
 * week and a `monthly` window runs one calendar month back from its reset.
 */
export function windowDurationMinutes(id: string, durationSeconds: number | null | undefined, resetsAt: string | null): number | null {
  if (durationSeconds) return durationSeconds / 60;
  if (id === "weekly") return WEEK_MINUTES;
  if (id === "monthly" && resetsAt) {
    const end = new Date(resetsAt);
    const start = new Date(end);
    start.setUTCMonth(start.getUTCMonth() - 1);
    return (end.getTime() - start.getTime()) / 60_000;
  }
  return null;
}
