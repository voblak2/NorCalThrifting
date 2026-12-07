// db.js — SQLite via Turso/libSQL (@libsql/client).
//
// TURSO_DATABASE_URL  — libsql://... from Turso dashboard (or file:./data/sales.db for local)
// TURSO_AUTH_TOKEN    — auth token from Turso dashboard (not needed for file: URLs)
//
// All exported functions are async. Schema is created on module load (top-level await).

import { createClient } from '@libsql/client';
import { sameStoreName } from './dedupe.js';
import { pacificToday, addDays } from './dateUtils.js';

const client = createClient({
  url:       process.env.TURSO_DATABASE_URL || 'file:./data/sales.db',
  authToken: process.env.TURSO_AUTH_TOKEN,
});

// Schema — all columns declared upfront; IF NOT EXISTS is safe to re-run on every start.
const SCHEMA = [
  `CREATE TABLE IF NOT EXISTS sales (
    id              INTEGER PRIMARY KEY AUTOINCREMENT,
    source          TEXT    NOT NULL,
    source_url      TEXT,
    source_id       TEXT,
    title           TEXT    NOT NULL,
    description     TEXT    NOT NULL DEFAULT '',
    address         TEXT,
    city            TEXT    NOT NULL,
    state           TEXT    NOT NULL,
    zip             TEXT,
    lat             REAL,
    lng             REAL,
    sale_date       TEXT,
    end_date        TEXT,
    start_time      TEXT,
    end_time        TEXT,
    categories      TEXT    NOT NULL DEFAULT '[]',
    address_visible INTEGER NOT NULL DEFAULT 1,
    location_approx INTEGER NOT NULL DEFAULT 0,
    created_at      TEXT    NOT NULL DEFAULT (datetime('now')),
    expires_at      TEXT,
    posted_by       INTEGER,
    sale_type       TEXT    DEFAULT 'garage_sale',
    status          TEXT    DEFAULT 'active',
    photo_urls      TEXT    DEFAULT '[]',
    UNIQUE(source, source_id)
  )`,
  `CREATE INDEX IF NOT EXISTS idx_sales_state   ON sales(state)`,
  `CREATE INDEX IF NOT EXISTS idx_sales_city    ON sales(city)`,
  `CREATE INDEX IF NOT EXISTS idx_sales_zip     ON sales(zip)`,
  `CREATE INDEX IF NOT EXISTS idx_sales_date    ON sales(sale_date)`,
  `CREATE INDEX IF NOT EXISTS idx_sales_expires ON sales(expires_at)`,
  `CREATE INDEX IF NOT EXISTS idx_sales_type    ON sales(sale_type)`,
  `CREATE INDEX IF NOT EXISTS idx_sales_status  ON sales(status)`,
  `CREATE TABLE IF NOT EXISTS users (
    id            INTEGER PRIMARY KEY AUTOINCREMENT,
    name          TEXT    NOT NULL,
    email         TEXT    NOT NULL UNIQUE,
    password_hash TEXT    NOT NULL,
    role          TEXT    NOT NULL DEFAULT 'customer',
    created_at    TEXT    NOT NULL DEFAULT (datetime('now'))
  )`,
  `CREATE TABLE IF NOT EXISTS favorites (
    user_id    INTEGER NOT NULL,
    sale_id    INTEGER NOT NULL,
    created_at TEXT    NOT NULL DEFAULT (datetime('now')),
    PRIMARY KEY (user_id, sale_id),
    FOREIGN KEY (user_id) REFERENCES users(id) ON DELETE CASCADE,
    FOREIGN KEY (sale_id) REFERENCES sales(id) ON DELETE CASCADE
  )`,
  `CREATE TABLE IF NOT EXISTS store_suggestions (
    id           INTEGER PRIMARY KEY AUTOINCREMENT,
    name         TEXT    NOT NULL,
    address      TEXT    NOT NULL,
    city         TEXT    NOT NULL,
    state        TEXT    NOT NULL,
    zip          TEXT,
    website      TEXT,
    store_type   TEXT    NOT NULL DEFAULT 'Other',
    notes        TEXT,
    submitted_at TEXT    NOT NULL DEFAULT (datetime('now')),
    status       TEXT    NOT NULL DEFAULT 'pending'
  )`,
  `CREATE INDEX IF NOT EXISTS idx_suggestions_status ON store_suggestions(status)`,
  `CREATE TABLE IF NOT EXISTS contact_messages (
    id           INTEGER PRIMARY KEY AUTOINCREMENT,
    name         TEXT    NOT NULL,
    email        TEXT    NOT NULL,
    subject      TEXT    NOT NULL DEFAULT 'General Question',
    message      TEXT    NOT NULL,
    submitted_at TEXT    NOT NULL DEFAULT (datetime('now')),
    ip_address   TEXT
  )`,
  // One row per scraper per refreshAll() run — the admin Analytics tab's
  // scraper-health panel reads this. `ok` means the scraper ran to completion
  // without throwing; per-item failures it caught internally land in `errors`.
  `CREATE TABLE IF NOT EXISTS scraper_runs (
    id            INTEGER PRIMARY KEY AUTOINCREMENT,
    scraper       TEXT    NOT NULL,
    started_at    TEXT    NOT NULL,
    finished_at   TEXT    NOT NULL DEFAULT (datetime('now')),
    ok            INTEGER NOT NULL,
    processed     INTEGER NOT NULL DEFAULT 0,
    added         INTEGER NOT NULL DEFAULT 0,
    errors        INTEGER NOT NULL DEFAULT 0,
    error_message TEXT
  )`,
  `CREATE INDEX IF NOT EXISTS idx_scraper_runs_scraper ON scraper_runs(scraper, finished_at)`,
];

// Turso occasionally 502s transiently; without a retry here, that blip crashes
// the process before Express can bind to a port, which turns a few seconds of
// Turso flakiness into a full Render deploy failure.
async function initSchema(attempts = 5, delayMs = 2000) {
  for (let i = 1; i <= attempts; i++) {
    try {
      await client.batch(SCHEMA, 'write');
      return;
    } catch (err) {
      if (i === attempts) throw err;
      console.error(`[db] schema init failed (attempt ${i}/${attempts}): ${err.message}. Retrying in ${delayMs}ms...`);
      await new Promise(r => setTimeout(r, delayMs));
      delayMs *= 2;
    }
  }
}

await initSchema();

// CREATE TABLE IF NOT EXISTS above doesn't add new columns to a table that
// already exists — needed once when location_approx was introduced, and
// harmless (swallows "duplicate column") on every boot after.
try {
  await client.execute(`ALTER TABLE sales ADD COLUMN location_approx INTEGER NOT NULL DEFAULT 0`);
} catch (err) {
  if (!/duplicate column/i.test(err.message)) throw err;
}

// end_date is the last day of a multi-day sale (estate sales usually run
// Thu–Sat or Fri–Sun); NULL means a one-day sale, so COALESCE(end_date,
// sale_date) is always "the last day this sale is open". Without it, a sale
// was hidden from its second day onward and hard-deleted by the nightly
// cleanup while still running.
try {
  await client.execute(`ALTER TABLE sales ADD COLUMN end_date TEXT`);
} catch (err) {
  if (!/duplicate column/i.test(err.message)) throw err;
}
// One-time backfill for estate sales scraped before end_date existed: their
// expires_at was always set to endDate + 2 days. Idempotent (only NULL rows),
// and the next scrape overwrites it with the real value anyway.
await client.execute(`
  UPDATE sales SET end_date = date(expires_at, '-2 days')
  WHERE source = 'estatesales' AND end_date IS NULL AND expires_at IS NOT NULL
    AND date(expires_at, '-2 days') > sale_date`);

// TOTP-based 2FA, admin accounts only. totp_secret is staged on 2fa/setup and
// only takes effect once totp_enabled flips to 1 on 2fa/confirm — a half-finished
// setup sitting in totp_secret never affects login. backup_codes is a JSON array
// of bcrypt hashes, one per unused one-time code (used codes are removed, not
// just marked, so "still present" always means "still redeemable").
//
// google_id is the Google OAuth subject ID for Sign In With Google. has_password
// distinguishes "this account has a real password the user chose" (1, the default
// — every pre-existing row already has one) from "created via Google with no
// password" (0) — password_hash stays NOT NULL either way (a Google-only account
// gets an unguessable random placeholder hash) so no existing column's
// constraint has to change, but has_password is the real signal any future
// change/reset-password UI should check before letting someone in via a
// password at all.
for (const stmt of [
  `ALTER TABLE users ADD COLUMN totp_secret TEXT`,
  `ALTER TABLE users ADD COLUMN totp_enabled INTEGER NOT NULL DEFAULT 0`,
  `ALTER TABLE users ADD COLUMN backup_codes TEXT`,
  `ALTER TABLE users ADD COLUMN google_id TEXT`,
  `ALTER TABLE users ADD COLUMN has_password INTEGER NOT NULL DEFAULT 1`,
]) {
  try {
    await client.execute(stmt);
  } catch (err) {
    if (!/duplicate column/i.test(err.message)) throw err;
  }
}
await client.execute(`CREATE INDEX IF NOT EXISTS idx_users_google_id ON users(google_id)`);

// ---------- Insert / upsert ----------

export async function upsertSale(sale) {
  const result = await client.execute({
    sql: `
      INSERT INTO sales (
        source, source_url, source_id, title, description, address,
        city, state, zip, lat, lng, sale_date, end_date, start_time, end_time,
        categories, address_visible, location_approx, expires_at, sale_type, status, posted_by, photo_urls
      ) VALUES (?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?)
      ON CONFLICT(source, source_id) DO UPDATE SET
        title=excluded.title,
        description=excluded.description,
        address=excluded.address,
        city=excluded.city,
        state=excluded.state,
        zip=excluded.zip,
        lat=excluded.lat,
        lng=excluded.lng,
        sale_date=excluded.sale_date,
        end_date=excluded.end_date,
        start_time=excluded.start_time,
        end_time=excluded.end_time,
        categories=excluded.categories,
        address_visible=excluded.address_visible,
        location_approx=excluded.location_approx,
        expires_at=excluded.expires_at,
        sale_type=excluded.sale_type,
        -- Preserve admin moderation: a nightly re-scrape must not flip a
        -- rejected/pending listing back to active.
        status=CASE WHEN sales.status IN ('rejected', 'pending') THEN sales.status ELSE excluded.status END`,
    args: [
      sale.source,
      sale.source_url       ?? null,
      sale.source_id        ?? null,
      sale.title,
      sale.description      ?? '',
      sale.address          ?? null,
      sale.city,
      (sale.state || '').toUpperCase(),
      sale.zip              ?? null,
      sale.lat              ?? null,
      sale.lng              ?? null,
      sale.sale_date        ?? null,
      sale.end_date && sale.end_date > (sale.sale_date ?? '') ? sale.end_date : null,
      sale.start_time       ?? null,
      sale.end_time         ?? null,
      JSON.stringify(sale.categories  ?? []),
      sale.address_visible === false ? 0 : 1,
      sale.location_approx === true ? 1 : 0,
      sale.expires_at       ?? null,
      sale.sale_type        ?? 'garage_sale',
      sale.status           ?? 'active',
      sale.posted_by        ?? null,
      JSON.stringify(sale.photo_urls  ?? []),
    ],
  });
  return { lastInsertRowid: Number(result.lastInsertRowid) };
}

// Used by the OSM directory scraper to avoid double-pinning a physical store
// that's already in the DB from another source (e.g. the hand-curated chain
// list) — a coarse bounding-box pre-filter in SQL, then exact haversine
// distance in JS for the small candidate set. No spatial extension needed
// at this data volume.
function haversineMeters(lat1, lon1, lat2, lon2) {
  const R = 6371000, toRad = d => d * Math.PI / 180;
  const dLat = toRad(lat2 - lat1), dLon = toRad(lon2 - lon1);
  const a = Math.sin(dLat / 2) ** 2 + Math.cos(toRad(lat1)) * Math.cos(toRad(lat2)) * Math.sin(dLon / 2) ** 2;
  return R * 2 * Math.atan2(Math.sqrt(a), Math.sqrt(1 - a));
}

// Chain thrift stores legitimately cluster within a few hundred meters of
// unrelated independent shops in the same commercial district (observed
// directly: a Goodwill and an unrelated "Totally Recycled" 322m apart) —
// distance alone isn't a safe duplicate signal, since a false positive here
// means silently dropping a real, distinct store. Require a shared known-
// chain keyword too, so two different businesses that happen to be close
// never get treated as the same store.
const KNOWN_CHAINS = ['goodwill', 'salvation army', 'habitat for humanity', 'st vincent de paul', 'savers', 'value village'];
function chainKeyword(name) {
  const n = (name || '').toLowerCase();
  return KNOWN_CHAINS.find(k => n.includes(k)) || null;
}

export async function findNearbyThriftStore(lat, lng, name, radiusMeters = 400) {
  const keyword = chainKeyword(name);
  if (!keyword) return false; // not a recognized chain — never treat as a duplicate of something else

  // A degree of longitude covers fewer meters than a degree of latitude
  // except at the equator — using the same delta for both under-widens the
  // longitude bound at NorCal's latitude (~36-41°N), letting real nearby
  // matches fall outside the box before the haversine check ever runs.
  const latDeg = radiusMeters / 111000;
  const lngDeg = radiusMeters / (111000 * Math.cos(lat * Math.PI / 180));
  const result = await client.execute({
    sql: `SELECT lat, lng, title FROM sales WHERE sale_type = 'thrift_store' AND lat BETWEEN ? AND ? AND lng BETWEEN ? AND ?`,
    args: [lat - latDeg, lat + latDeg, lng - lngDeg, lng + lngDeg],
  });
  return result.rows.some(row =>
    chainKeyword(row.title) === keyword && haversineMeters(lat, lng, row.lat, row.lng) < radiusMeters
  );
}

// Generic duplicate finder — unlike findNearbyThriftStore() above (tuned
// specifically for recognized chains at a wider 400m radius), this matches
// ANY thrift-store row by name similarity within a tight 150m radius, so
// it's safe to use for arbitrary independent stores without a keyword
// allowlist (used by directory.js's node/way merge; written generically so
// a future second store-discovery source could plug into the same check).
// Returns the matching row (deserialized) or null.
export async function findDuplicateThriftStore(lat, lng, name, radiusMeters = 150) {
  if (lat == null || lng == null || !name) return null;
  const latDeg = radiusMeters / 111000;
  const lngDeg = radiusMeters / (111000 * Math.cos(lat * Math.PI / 180));
  const result = await client.execute({
    sql: `SELECT * FROM sales WHERE sale_type = 'thrift_store' AND lat BETWEEN ? AND ? AND lng BETWEEN ? AND ?`,
    args: [lat - latDeg, lat + latDeg, lng - lngDeg, lng + lngDeg],
  });
  let best = null, bestDist = Infinity;
  for (const row of result.rows) {
    if (row.lat == null || row.lng == null) continue;
    // Titles for every thrift-store-producing source follow the "Name —
    // City" convention (see directory.js/seed-thrift-stores*.js) — splitting
    // on the em dash recovers just the business name to compare.
    const storedName = String(row.title || '').split(' — ')[0];
    if (!sameStoreName(storedName, name)) continue;
    const dist = haversineMeters(lat, lng, row.lat, row.lng);
    if (dist < radiusMeters && dist < bestDist) { best = row; bestDist = dist; }
  }
  return best ? deserialize(best) : null;
}

// Narrow, safe enrichment for merging a richer cross-source match into an
// existing thrift-store row (see scrapers/storeDedupe.js) — deliberately
// touches only description/categories, never source/source_id/lat/lng/title,
// so it can never corrupt another source's row identity or position.
export async function enrichThriftStoreDescription(id, { description, categories }) {
  await client.execute({
    sql: `UPDATE sales SET description = ?, categories = ? WHERE id = ?`,
    args: [description, JSON.stringify(categories ?? []), id],
  });
}

// ---------- Query ----------

// Which listings the public can see, shared by searchSales() and the sitemap
// so the two can't drift apart. Binds two parameters, both pacificToday().
const PUBLICLY_CURRENT = `((expires_at IS NULL OR expires_at >= ?) AND (sale_date IS NULL OR COALESCE(end_date, sale_date) >= ?))`;

export async function searchSales(opts = {}) {
  const today = pacificToday();
  const where = [
    // Hide anything dated before today, but never touch listings with no
    // sale_date at all (thrift stores, other permanent directory entries,
    // and undated submissions) — those pass through unfiltered. Was
    // accidentally dropped in commit d1991d3 while splitting this query
    // into dated/permanent halves — restored here so both that legacy path
    // and the offset-based pagination path (which spreads this same `where`
    // array) inherit it again. Compares the sale's LAST day (end_date for
    // multi-day sales) against today in Pacific time — see pacificToday().
    // Also hides rows past expires_at.
    PUBLICLY_CURRENT,
    ...(opts.status === 'all' ? [] : [`status = 'active'`]),
  ];
  const args = [today, today]; // PUBLICLY_CURRENT's two placeholders

  if (opts.state && opts.state !== 'All') {
    where.push('state = ?');
    args.push(opts.state.toUpperCase());
  }
  if (opts.city) {
    where.push('LOWER(city) LIKE ?');
    args.push(`%${opts.city.toLowerCase()}%`);
  }
  if (opts.zip) {
    where.push('zip = ?');
    args.push(opts.zip);
  }
  if (opts.q) {
    where.push('(LOWER(title) LIKE ? OR LOWER(description) LIKE ? OR LOWER(categories) LIKE ? OR LOWER(city) LIKE ? OR zip LIKE ?)');
    const q = `%${opts.q.toLowerCase()}%`;
    args.push(q, q, q, q, q);
  }
  if (opts.sale_type) {
    where.push('sale_type = ?');
    args.push(opts.sale_type);
  }

  // Offset-based pagination (homepage infinite scroll): opting in by passing
  // `offset` (even 0) switches to a single query over the full combined
  // dated+permanent set, ordered deterministically, so each page is exactly
  // the next N rows with no gaps or duplicates. Unlike the legacy path below,
  // permanent (undated) rows ARE reachable here — the client just has to
  // page far enough to reach them — so there's no need to split the query.
  // Callers that never pass `offset` (every pre-existing call site) fall
  // through to the unchanged legacy path further down.
  if (opts.offset != null) {
    const pagWhere = [...where];
    const pagArgs = [...args];
    // Undated (permanent) rows always pass a date filter, matching the
    // legacy path's behavior — a thrift store has no date to fall outside
    // a range.
    // A multi-day sale matches a range it overlaps: open on or after `from`
    // (by its last day) and starting on or before `to`.
    if (opts.from) { pagWhere.push('(sale_date IS NULL OR COALESCE(end_date, sale_date) >= ?)'); pagArgs.push(opts.from); }
    if (opts.to)   { pagWhere.push('(sale_date IS NULL OR sale_date <= ?)'); pagArgs.push(opts.to); }

    const pageLimit = Math.min(Math.max(parseInt(opts.limit) || 20, 1), 500);
    const offset = Math.max(parseInt(opts.offset) || 0, 0);
    const result = await client.execute({
      sql: `
        SELECT * FROM sales
        WHERE ${pagWhere.join(' AND ')}
        ORDER BY
          CASE WHEN sale_date IS NULL THEN 1 ELSE 0 END,
          sale_date ASC,
          created_at DESC,
          id ASC
        LIMIT ${pageLimit} OFFSET ${offset}`,
      args: pagArgs,
    });
    return result.rows.map(deserialize);
  }

  // Legacy path (no `offset`): dated listings (garage/estate sales) are the volatile, fast-growing set —
  // subject to `limit` and to an explicit from/to date range when given.
  const datedWhere = [...where, 'sale_date IS NOT NULL'];
  const datedArgs = [...args];
  if (opts.from) { datedWhere.push('COALESCE(end_date, sale_date) >= ?'); datedArgs.push(opts.from); }
  if (opts.to)   { datedWhere.push('sale_date <= ?'); datedArgs.push(opts.to); }

  // No pagination UI exists, so a caller that omits limit should get
  // everything up to this safety ceiling.
  const limit = Math.min(Math.max(parseInt(opts.limit) || 500, 1), 500);
  const datedResult = await client.execute({
    sql: `
      SELECT * FROM sales
      WHERE ${datedWhere.join(' AND ')}
      ORDER BY sale_date ASC, created_at DESC
      LIMIT ${limit}`,
    args: datedArgs,
  });

  // Permanent listings (thrift stores, other directory entries with no
  // sale_date) are a small, slow-growing set — deliberately NEVER subject to
  // `limit`, so they can't be crowded out as dated listings accumulate. This
  // silently happened twice before this fix: at LIMIT 100 (2026-08-07) and
  // again at LIMIT 500 once real volume passed it (2026-08-16) — a fixed cap
  // on a combined query will always eventually be crossed again. Also never
  // filtered by from/to — an undated row has no date to fall inside or
  // outside a range, matching the previous behavior where a date filter
  // always let `sale_date IS NULL` rows through regardless of the bound.
  const permanentWhere = [...where, 'sale_date IS NULL'];
  const permanentResult = await client.execute({
    sql: `
      SELECT * FROM sales
      WHERE ${permanentWhere.join(' AND ')}
      ORDER BY created_at DESC
      LIMIT 2000`,
    args,
  });

  return [...datedResult.rows, ...permanentResult.rows].map(deserialize);
}

// Every publicly visible listing (id + first-seen date), for the sitemap.
// No limit: unlike the feed, the sitemap must list everything.
export async function getSitemapListings() {
  const today = pacificToday();
  const result = await client.execute({
    sql: `SELECT id, created_at FROM sales WHERE status = 'active' AND ${PUBLICLY_CURRENT} ORDER BY id`,
    args: [today, today],
  });
  return result.rows.map(r => ({ id: Number(r.id), created_at: r.created_at }));
}

export async function getSaleById(id) {
  const result = await client.execute({
    sql: 'SELECT * FROM sales WHERE id = ? LIMIT 1',
    args: [id],
  });
  return result.rows.length ? deserialize(result.rows[0]) : null;
}

export async function deleteExpired() {
  const before = await countSales();
  const today = pacificToday();
  await client.execute({ sql: `DELETE FROM sales WHERE expires_at < ?`, args: [today] });
  // Belt-and-suspenders cleanup: expires_at is source-specific (e.g. Craigslist
  // sets a flat 14-day expiry from scrape time, decoupled from the actual
  // sale_date), so a dated listing can outlive its sale_date there. Hard-delete
  // anything more than 1 day past its last day (end_date for multi-day sales),
  // leaving sale_date IS NULL rows (thrift stores, other permanent directory
  // entries) untouched.
  await client.execute({
    sql: `DELETE FROM sales WHERE sale_date IS NOT NULL AND COALESCE(end_date, sale_date) < ?`,
    args: [addDays(today, -1)],
  });
  return before - await countSales();
}

export async function countSales() {
  const result = await client.execute(`SELECT COUNT(*) as n FROM sales`);
  return Number(result.rows[0]?.n ?? 0);
}

function deserialize(row) {
  return {
    id:              row.id,
    source:          row.source,
    source_url:      row.source_url,
    source_id:       row.source_id,
    title:           row.title,
    description:     row.description,
    address:         row.address,
    city:            row.city,
    state:           row.state,
    zip:             row.zip,
    lat:             row.lat,
    lng:             row.lng,
    sale_date:       row.sale_date,
    end_date:        row.end_date,
    start_time:      row.start_time,
    end_time:        row.end_time,
    categories:      JSON.parse(row.categories  || '[]'),
    address_visible: !!row.address_visible,
    location_approx: !!row.location_approx,
    created_at:      row.created_at,
    expires_at:      row.expires_at,
    posted_by:       row.posted_by,
    sale_type:       row.sale_type,
    status:          row.status,
    photo_urls:      JSON.parse(row.photo_urls  || '[]'),
  };
}

// ---------- Users ----------

export async function createUser({ name, email, passwordHash, role = 'customer' }) {
  try {
    const result = await client.execute({
      sql: `INSERT INTO users (name, email, password_hash, role) VALUES (?, ?, ?, ?)`,
      args: [name, email.toLowerCase(), passwordHash, role],
    });
    const id = Number(result.lastInsertRowid);
    // has_password isn't a column this INSERT sets explicitly — it always
    // defaults to 1 for a real password/email signup — so this constructed
    // return value states that directly rather than a re-fetch just for it.
    return { id, name, email: email.toLowerCase(), role, has_password: 1 };
  } catch (err) {
    if (err.message?.includes('UNIQUE constraint failed')) throw new Error('email_taken');
    throw err;
  }
}

export async function getUserByEmail(email) {
  const result = await client.execute({
    sql: 'SELECT * FROM users WHERE LOWER(email) = LOWER(?) LIMIT 1',
    args: [email],
  });
  return result.rows.length ? result.rows[0] : null;
}

export async function getUserById(id) {
  const result = await client.execute({
    sql: 'SELECT * FROM users WHERE id = ? LIMIT 1',
    args: [id],
  });
  return result.rows.length ? result.rows[0] : null;
}

export async function getUserByGoogleId(googleId) {
  const result = await client.execute({
    sql: 'SELECT * FROM users WHERE google_id = ? LIMIT 1',
    args: [googleId],
  });
  return result.rows.length ? result.rows[0] : null;
}

export async function linkGoogleId(userId, googleId) {
  await client.execute({
    sql: 'UPDATE users SET google_id = ? WHERE id = ?',
    args: [googleId, userId],
  });
}

// Google-only account — always role 'customer' (Google Sign-In can never
// create or grant admin; see routes/auth.js). passwordHash is a caller-supplied
// random placeholder, never a real password the user could enter.
export async function createGoogleUser({ name, email, passwordHash, googleId }) {
  const result = await client.execute({
    sql: `INSERT INTO users (name, email, password_hash, role, google_id, has_password) VALUES (?, ?, ?, 'customer', ?, 0)`,
    args: [name, email.toLowerCase(), passwordHash, googleId],
  });
  const id = Number(result.lastInsertRowid);
  return { id, name, email: email.toLowerCase(), role: 'customer', google_id: googleId, has_password: 0 };
}

export async function countUsers() {
  const result = await client.execute(`SELECT COUNT(*) as n FROM users`);
  return Number(result.rows[0]?.n ?? 0);
}

// ---------- 2FA (TOTP) ----------
// Hashing/verifying the actual TOTP codes and backup codes stays in the route
// layer (bcrypt, otplib) — same split as password_hash, where db.js only ever
// stores/reads the hash and never touches plaintext or comparison logic.

// Stages a new secret without enabling 2FA — takes effect only once
// enableTotp() flips totp_enabled after the admin confirms a valid code.
export async function setTotpSecret(userId, secret) {
  await client.execute({
    sql: `UPDATE users SET totp_secret = ? WHERE id = ?`,
    args: [secret, userId],
  });
}

export async function enableTotp(userId, hashedBackupCodes) {
  await client.execute({
    sql: `UPDATE users SET totp_enabled = 1, backup_codes = ? WHERE id = ?`,
    args: [JSON.stringify(hashedBackupCodes), userId],
  });
}

export async function disableTotp(userId) {
  await client.execute({
    sql: `UPDATE users SET totp_enabled = 0, totp_secret = NULL, backup_codes = NULL WHERE id = ?`,
    args: [userId],
  });
}

// Overwrites the stored backup-code hash list — used after a code is redeemed
// (the redeemed hash removed) so it can never be reused.
export async function updateBackupCodes(userId, hashedBackupCodes) {
  await client.execute({
    sql: `UPDATE users SET backup_codes = ? WHERE id = ?`,
    args: [JSON.stringify(hashedBackupCodes), userId],
  });
}

// ---------- Favorites ----------

export async function getFavoriteIds(userId) {
  const result = await client.execute({
    sql: 'SELECT sale_id FROM favorites WHERE user_id = ?',
    args: [userId],
  });
  return result.rows.map(r => Number(r.sale_id));
}

export async function addFavorite(userId, saleId) {
  await client.execute({
    sql: 'INSERT OR IGNORE INTO favorites (user_id, sale_id) VALUES (?, ?)',
    args: [userId, saleId],
  });
}

export async function removeFavorite(userId, saleId) {
  await client.execute({
    sql: 'DELETE FROM favorites WHERE user_id = ? AND sale_id = ?',
    args: [userId, saleId],
  });
}

export async function hasFavorite(userId, saleId) {
  const result = await client.execute({
    sql: 'SELECT 1 FROM favorites WHERE user_id = ? AND sale_id = ? LIMIT 1',
    args: [userId, saleId],
  });
  return result.rows.length > 0;
}

// ---------- Admin ----------

// Admin listings view. `q` searches every unexpired listing (not just the
// first page): each whitespace-separated word must appear in at least one of
// title/description/address/city/zip/source (case-insensitive), and a bare
// number also matches the listing id exactly. Returns the page of rows plus
// `total`, the full match count, so the UI can say "showing 200 of 731".
export async function getAdminSales({ status = null, q = '', limit = 200 } = {}) {
  const where = [`(expires_at IS NULL OR expires_at >= ?)`];
  const args = [pacificToday()];
  if (status && status !== 'all') {
    where.push('status = ?');
    args.push(status);
  }
  const terms = String(q || '').trim().split(/\s+/).filter(Boolean).slice(0, 8);
  if (terms.length) {
    const textCols = ['title', 'description', 'address', 'city', 'zip', 'source'];
    const termClauses = terms.map(term => {
      const like = `%${term.toLowerCase().replace(/[\\%_]/g, c => '\\' + c)}%`;
      const parts = textCols.map(col => `LOWER(COALESCE(${col}, '')) LIKE ? ESCAPE '\\'`);
      args.push(...textCols.map(() => like));
      if (/^\d+$/.test(term)) { parts.push('id = ?'); args.push(parseInt(term, 10)); }
      return `(${parts.join(' OR ')})`;
    });
    where.push(termClauses.join(' AND '));
  }
  const whereSql = where.join(' AND ');
  const [rows, count] = await client.batch([
    {
      sql: `
        SELECT * FROM sales
        WHERE ${whereSql}
        ORDER BY
          CASE WHEN status = 'pending' THEN 0 ELSE 1 END,
          created_at DESC
        LIMIT ${Math.min(parseInt(limit) || 200, 500)}`,
      args,
    },
    { sql: `SELECT COUNT(*) AS n FROM sales WHERE ${whereSql}`, args },
  ], 'read');
  return { sales: rows.rows.map(deserialize), total: Number(count.rows[0].n) };
}

export async function updateSaleStatus(id, status) {
  await client.execute({
    sql: `UPDATE sales SET status = ? WHERE id = ?`,
    args: [status, id],
  });
}

// Hard-delete one listing. Favorites are removed explicitly in the same
// write transaction rather than relying on the ON DELETE CASCADE, which
// SQLite only honors when PRAGMA foreign_keys is on for the connection
// (true on Turso, not guaranteed for a local file: DB). Returns whether a
// sales row was actually deleted.
export async function deleteSale(id) {
  const [, result] = await client.batch([
    { sql: 'DELETE FROM favorites WHERE sale_id = ?', args: [id] },
    { sql: 'DELETE FROM sales WHERE id = ?',          args: [id] },
  ], 'write');
  return result.rowsAffected > 0;
}

export async function getAllUsers() {
  const result = await client.execute(
    `SELECT id, name, email, role, created_at FROM users ORDER BY created_at DESC`
  );
  return result.rows.map(r => ({
    id:         r.id,
    name:       r.name,
    email:      r.email,
    role:       r.role,
    created_at: r.created_at,
  }));
}

export async function updateUserRole(userId, role) {
  await client.execute({
    sql: `UPDATE users SET role = ? WHERE id = ?`,
    args: [role, userId],
  });
}

export async function countPendingSales() {
  const result = await client.execute({
    sql: `SELECT COUNT(*) as n FROM sales WHERE status = 'pending' AND (expires_at IS NULL OR expires_at >= ?)`,
    args: [pacificToday()],
  });
  return Number(result.rows[0]?.n ?? 0);
}

export async function getLastScraperRun() {
  const result = await client.execute(
    `SELECT MAX(created_at) as last_run FROM sales WHERE source != 'submission'`
  );
  return result.rows[0]?.last_run ?? null;
}

export async function getLastDirectoryRefresh() {
  const result = await client.execute(
    `SELECT MAX(created_at) as last_run FROM sales WHERE source = 'osm_directory'`
  );
  return result.rows[0]?.last_run ?? null;
}

// ---------- Store suggestions (crowdsourced "Suggest a Store") ----------

export async function createStoreSuggestion({ name, address, city, state, zip, website, store_type, notes }) {
  const result = await client.execute({
    sql: `INSERT INTO store_suggestions (name, address, city, state, zip, website, store_type, notes)
          VALUES (?, ?, ?, ?, ?, ?, ?, ?)`,
    args: [name, address, city, state, zip ?? null, website ?? null, store_type, notes ?? null],
  });
  return { id: Number(result.lastInsertRowid) };
}

export async function getStoreSuggestions({ status = 'pending' } = {}) {
  const where = status && status !== 'all' ? 'WHERE status = ?' : '';
  const args = status && status !== 'all' ? [status] : [];
  const result = await client.execute({
    sql: `SELECT * FROM store_suggestions ${where} ORDER BY submitted_at DESC LIMIT 500`,
    args,
  });
  return result.rows;
}

export async function getStoreSuggestionById(id) {
  const result = await client.execute({
    sql: `SELECT * FROM store_suggestions WHERE id = ? LIMIT 1`,
    args: [id],
  });
  return result.rows[0] ?? null;
}

export async function updateStoreSuggestionStatus(id, status) {
  await client.execute({
    sql: `UPDATE store_suggestions SET status = ? WHERE id = ?`,
    args: [status, id],
  });
}

export async function countPendingStoreSuggestions() {
  const result = await client.execute(`SELECT COUNT(*) as n FROM store_suggestions WHERE status = 'pending'`);
  return Number(result.rows[0]?.n ?? 0);
}

// ---------- Contact form ----------
// Every submission is persisted here regardless of whether email delivery
// succeeds, so a message is never silently lost to an SMTP outage.

export async function createContactMessage({ name, email, subject, message, ip_address }) {
  const result = await client.execute({
    sql: `INSERT INTO contact_messages (name, email, subject, message, ip_address)
          VALUES (?, ?, ?, ?, ?)`,
    args: [name, email, subject, message, ip_address ?? null],
  });
  return { id: Number(result.lastInsertRowid) };
}

export async function getContactMessages() {
  const result = await client.execute(
    `SELECT * FROM contact_messages ORDER BY submitted_at DESC LIMIT 500`
  );
  return result.rows;
}

// ---------- Scraper runs / analytics ----------

export async function countSalesBySource(source) {
  const result = await client.execute({
    sql: `SELECT COUNT(*) as n FROM sales WHERE source = ?`,
    args: [source],
  });
  return Number(result.rows[0]?.n ?? 0);
}

export async function recordScraperRun({ scraper, started_at, ok, processed = 0, added = 0, errors = 0, error_message = null }) {
  await client.execute({
    sql: `INSERT INTO scraper_runs (scraper, started_at, ok, processed, added, errors, error_message)
          VALUES (?, ?, ?, ?, ?, ?, ?)`,
    args: [scraper, started_at, ok ? 1 : 0, processed, added, errors, error_message],
  });
}

// Everything the admin Analytics tab shows, in one batched round-trip —
// Turso is a network hop away, so a dozen sequential execute() calls would
// add up. Light shaping (bucketing, zero-filling) happens in routes/admin.js.
export async function getAnalyticsData() {
  const [
    bySource, byType, perDay, byState, topCities,
    userTotals, recentUsers,
    favTotal, topFavorites,
    recentContact,
    suggestionCounts, recentSuggestions,
    lastRuns, lastOkRuns, recentFailures, lastListingBySource,
    tableCounts,
  ] = await client.batch([
    `SELECT source, COUNT(*) as n FROM sales GROUP BY source ORDER BY n DESC`,
    `SELECT COALESCE(sale_type, 'garage_sale') as sale_type, COUNT(*) as n FROM sales GROUP BY 1 ORDER BY n DESC`,
    `SELECT date(created_at) as day, COUNT(*) as n FROM sales
       WHERE created_at >= date('now', '-29 days') GROUP BY day`,
    `SELECT state, COUNT(*) as n FROM sales GROUP BY state ORDER BY n DESC`,
    // Some scraped rows differ only by casing ("CHICO" vs "Chico") — group
    // case-insensitively; routes/admin.js title-cases the label.
    `SELECT MAX(TRIM(city)) as city, state, COUNT(*) as n FROM sales
       GROUP BY LOWER(TRIM(city)), state ORDER BY n DESC LIMIT 10`,
    `SELECT COUNT(*) as total,
            SUM(CASE WHEN google_id IS NOT NULL AND has_password = 0 THEN 1 ELSE 0 END) as google_only,
            SUM(CASE WHEN google_id IS NOT NULL AND has_password = 1 THEN 1 ELSE 0 END) as linked,
            SUM(CASE WHEN google_id IS NULL THEN 1 ELSE 0 END) as email_only
       FROM users`,
    `SELECT created_at FROM users WHERE created_at >= datetime('now', '-56 days')`,
    `SELECT COUNT(*) as n FROM favorites`,
    `SELECT s.id, s.title, s.city, s.sale_type, s.status, COUNT(*) as n
       FROM favorites f JOIN sales s ON s.id = f.sale_id
       GROUP BY f.sale_id ORDER BY n DESC, s.id LIMIT 10`,
    `SELECT submitted_at FROM contact_messages WHERE submitted_at >= datetime('now', '-56 days')`,
    `SELECT status, COUNT(*) as n FROM store_suggestions GROUP BY status`,
    `SELECT id, name, city, state, store_type, status, submitted_at FROM store_suggestions
       ORDER BY submitted_at DESC LIMIT 8`,
    `SELECT r.* FROM scraper_runs r
       JOIN (SELECT scraper, MAX(id) as id FROM scraper_runs GROUP BY scraper) m ON m.id = r.id`,
    `SELECT scraper, MAX(finished_at) as finished_at FROM scraper_runs WHERE ok = 1 GROUP BY scraper`,
    `SELECT * FROM scraper_runs WHERE ok = 0 OR errors > 0 ORDER BY id DESC LIMIT 10`,
    // Fallback "last activity" for scrapers with no scraper_runs history yet
    // (everything before that table existed).
    `SELECT source, MAX(created_at) as last_at FROM sales
       WHERE source IN ('craigslist', 'estatesales', 'osm_directory') GROUP BY source`,
    `SELECT 'sales' as tbl, COUNT(*) as n FROM sales
       UNION ALL SELECT 'users', COUNT(*) FROM users
       UNION ALL SELECT 'favorites', COUNT(*) FROM favorites
       UNION ALL SELECT 'store_suggestions', COUNT(*) FROM store_suggestions
       UNION ALL SELECT 'contact_messages', COUNT(*) FROM contact_messages
       UNION ALL SELECT 'scraper_runs', COUNT(*) FROM scraper_runs`,
  ], 'read');

  // libSQL rows are array-like objects with extra non-enumerable accessors —
  // spread into plain objects so res.json() serializes them predictably, and
  // coerce COUNT/SUM results (which can come back as bigint) to numbers.
  const plain = rs => rs.rows.map(r => Object.fromEntries(
    rs.columns.map((c, i) => [c, typeof r[i] === 'bigint' ? Number(r[i]) : r[i]])
  ));

  return {
    bySource:            plain(bySource),
    byType:              plain(byType),
    perDay:              plain(perDay),
    byState:             plain(byState),
    topCities:           plain(topCities),
    userTotals:          plain(userTotals)[0],
    recentUsers:         plain(recentUsers),
    favoritesTotal:      plain(favTotal)[0].n,
    topFavorites:        plain(topFavorites),
    recentContact:       plain(recentContact),
    suggestionCounts:    plain(suggestionCounts),
    recentSuggestions:   plain(recentSuggestions),
    lastRuns:            plain(lastRuns),
    lastOkRuns:          plain(lastOkRuns),
    recentFailures:      plain(recentFailures),
    lastListingBySource: plain(lastListingBySource),
    tableCounts:         plain(tableCounts),
  };
}
