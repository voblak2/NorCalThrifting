// dateUtils.js — date-math helper shared by server.js (submission expiry)
// and estatesales.js (sale expiry), previously defined identically in both.
export function addDays(isoDate, n) {
  const d = new Date(isoDate + 'T12:00:00');
  d.setDate(d.getDate() + n);
  return d.toISOString().slice(0, 10);
}

// Today's date (YYYY-MM-DD) in California. Every "is this sale still
// upcoming?" check must use this rather than SQLite's date('now') or
// toISOString(), which are UTC: from 4pm PST / 5pm PDT onward, UTC is already
// tomorrow, so the rest of today's sales would vanish from the site.
export function pacificToday() {
  return new Intl.DateTimeFormat('en-CA', { timeZone: 'America/Los_Angeles' }).format(new Date());
}
