const IST_TIMEZONE = 'Asia/Kolkata';

/** Current calendar date in IST (YYYY-MM-DD). */
export function getTodayIST(now: Date = new Date()): string {
  return now.toLocaleDateString('en-CA', { timeZone: IST_TIMEZONE });
}

/** Add signed days to a YYYY-MM-DD calendar date string without timezone drift. */
export function addDaysToDateStr(dateStr: string, days: number): string {
  const [y, m, d] = dateStr.split('-').map(Number);
  const utc = new Date(Date.UTC(y, m - 1, d + days));
  return utc.toISOString().split('T')[0];
}

/** Tomorrow's calendar date in IST (YYYY-MM-DD). */
export function getTomorrowIST(now: Date = new Date()): string {
  return addDaysToDateStr(getTodayIST(now), 1);
}
