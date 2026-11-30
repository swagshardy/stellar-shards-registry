const express = require('express');
const { Pool } = require('pg');
const { buildDossier, sendEmail } = require('./dossier');

const PORT = process.env.PORT || 3000;
// Keep the existing transfer key as the default so current admin transfers
// continue to work. ADMIN_KEY, if set, overrides it without changing the default.
const ADMIN_KEY = process.env.ADMIN_KEY || 'stellar-shards-admin-2027';

const OFFICIAL = {
  BZ: { tier: 'bronze', editionSize: 50 },
  SL: { tier: 'silver', editionSize: 60 },
  GL: { tier: 'gold', editionSize: 10 },
};

if (!process.env.DATABASE_URL) {
  console.error('DATABASE_URL is required');
  process.exit(1);
}

function sslOption(connectionString) {
  if (process.env.PGSSLMODE === 'disable') return false;
  if (process.env.PGSSLMODE === 'require') return { rejectUnauthorized: false };
  try {
    const host = new URL(connectionString).hostname;
    if (host === 'localhost' || host === '127.0.0.1') return false;
    if (host.endsWith('.railway.internal')) return false;
    return { rejectUnauthorized: false };
  } catch (err) {
    return false;
  }
}

const pool = new Pool({
  connectionString: process.env.DATABASE_URL,
  ssl: sslOption(process.env.DATABASE_URL),
});

function normalizeSerial(raw) {
  return String(raw || '').trim().toUpperCase();
}

// Each collection/series has its own edition sizes. Add future series here.
const SERIES = {
  '2027': { title: '2027 Series', launch: 'February 2027', editions: OFFICIAL },
};
const TIER_ORDER = ['bronze', 'silver', 'gold'];
const TIER_LABEL = { bronze: 'Bronze', silver: 'Silver', gold: 'Gold' };
const PREFIX_FOR_TIER = { bronze: 'BZ', silver: 'SL', gold: 'GL' };

function parseSerial(serial) {
  const key = normalizeSerial(serial);
  const match = key.match(/^SS-(\d{4})-(BZ|SL|GL)-(\d{4})$/);
  if (!match || !SERIES[match[1]]) {
    return { serial: key, tier: null, editionSize: null, series: null };
  }
  const meta = SERIES[match[1]].editions[match[2]];
  const number = parseInt(match[3], 10);
  if (!meta || number < 1 || number > meta.editionSize) {
    return { serial: key, tier: null, editionSize: null, series: null };
  }
  return { serial: key, tier: meta.tier, editionSize: meta.editionSize, series: match[1], number };
}

function officialSerials() {
  const rows = [];
  for (const [series, info] of Object.entries(SERIES)) {
    for (const [prefix, meta] of Object.entries(info.editions)) {
      for (let n = 1; n <= meta.editionSize; n += 1) {
        rows.push({
          serial: `SS-${series}-${prefix}-${String(n).padStart(4, '0')}`,
          tier: meta.tier,
          editionSize: meta.editionSize,
          series,
        });
      }
    }
  }
  return rows;
}

async function initSchema(client) {
  await client.query(`
    CREATE TABLE IF NOT EXISTS owners (
      id UUID PRIMARY KEY DEFAULT gen_random_uuid(),
      email TEXT UNIQUE NOT NULL,
      display_name TEXT,
      show_name BOOLEAN NOT NULL DEFAULT false,
      hall_of_owners BOOLEAN NOT NULL DEFAULT false,
      created_at TIMESTAMPTZ NOT NULL DEFAULT now()
    );

    CREATE TABLE IF NOT EXISTS shards (
      serial TEXT PRIMARY KEY,
      tier TEXT CHECK (tier IS NULL OR tier IN ('bronze', 'silver', 'gold')),
      edition_size INTEGER,
      status TEXT NOT NULL DEFAULT 'unclaimed'
        CHECK (status IN ('unclaimed', 'claimed', 'reserved_auction')),
      lore_public TEXT,
      lore_owner TEXT,
      claimed_at TIMESTAMPTZ,
      current_owner_id UUID REFERENCES owners(id),
      owner_name TEXT
    );

    CREATE TABLE IF NOT EXISTS transfers (
      id UUID PRIMARY KEY DEFAULT gen_random_uuid(),
      serial TEXT NOT NULL REFERENCES shards(serial),
      from_owner_id UUID REFERENCES owners(id),
      to_owner_id UUID REFERENCES owners(id),
      transferred_at TIMESTAMPTZ NOT NULL DEFAULT now(),
      note TEXT
    );

    CREATE TABLE IF NOT EXISTS auctions (
      id UUID PRIMARY KEY DEFAULT gen_random_uuid(),
      serial TEXT REFERENCES shards(serial),
      starts_at TIMESTAMPTZ,
      ends_at TIMESTAMPTZ,
      reserve_cents INTEGER,
      start_bid_cents INTEGER,
      status TEXT,
      winning_bid_cents INTEGER,
      winner_owner_id UUID REFERENCES owners(id),
      shopify_order_id TEXT
    );

    -- Additive changes only (safe on existing data).
    ALTER TABLE shards ADD COLUMN IF NOT EXISTS series TEXT;

    CREATE TABLE IF NOT EXISTS founders (
      id UUID PRIMARY KEY DEFAULT gen_random_uuid(),
      email TEXT UNIQUE NOT NULL,
      name TEXT,
      source TEXT,
      created_at TIMESTAMPTZ NOT NULL DEFAULT now()
    );

    CREATE TABLE IF NOT EXISTS edition_sales (
      series TEXT NOT NULL,
      tier TEXT NOT NULL CHECK (tier IN ('bronze', 'silver', 'gold')),
      sold INTEGER NOT NULL DEFAULT 0 CHECK (sold >= 0),
      updated_at TIMESTAMPTZ NOT NULL DEFAULT now(),
      PRIMARY KEY (series, tier)
    );

    CREATE TABLE IF NOT EXISTS emails_sent (
      id UUID PRIMARY KEY DEFAULT gen_random_uuid(),
      serial TEXT,
      kind TEXT NOT NULL,
      owner_id UUID REFERENCES owners(id),
      sent BOOLEAN NOT NULL,
      detail TEXT,
      created_at TIMESTAMPTZ NOT NULL DEFAULT now()
    );
  `);

  const official = officialSerials();
  for (const row of official) {
    await client.query(
      `INSERT INTO shards (serial, tier, edition_size, status, series)
       VALUES ($1, $2, $3, 'unclaimed', $4)
       ON CONFLICT (serial) DO NOTHING`,
      [row.serial, row.tier, row.editionSize, row.series]
    );
  }
  await client.query(
    `UPDATE shards SET series = substring(serial from '^SS-([0-9]{4})-')
     WHERE series IS NULL AND serial ~ '^SS-[0-9]{4}-'`
  );
}

function parseShowName(value) {
  return value === true || value === 'true' || value === 1 || value === '1';
}

async function upsertOwner(client, email, displayName, showName) {
  const result = await client.query(
    `INSERT INTO owners (email, display_name, show_name)
     VALUES ($1, $2, $3)
     ON CONFLICT (email) DO UPDATE SET
       display_name = EXCLUDED.display_name,
       show_name = EXCLUDED.show_name
     RETURNING *`,
    [email, displayName, showName === true]
  );
  return result.rows[0];
}

async function ensureShard(client, parsed) {
  await client.query(
    `INSERT INTO shards (serial, tier, edition_size, status)
     VALUES ($1, $2, $3, 'unclaimed')
     ON CONFLICT (serial) DO NOTHING`,
    [parsed.serial, parsed.tier, parsed.editionSize]
  );
  const result = await client.query(
    'SELECT * FROM shards WHERE serial = $1 FOR UPDATE',
    [parsed.serial]
  );
  return result.rows[0];
}

// Public-safe claim lookup: never selects email. Owner name only when the owner opted in.
async function getClaim(serial) {
  const result = await pool.query(
    `SELECT s.serial, s.status, s.claimed_at, o.show_name,
            COALESCE(o.display_name, s.owner_name) AS public_name
     FROM shards s
     LEFT JOIN owners o ON o.id = s.current_owner_id
     WHERE s.serial = $1`,
    [serial]
  );
  return result.rows[0] || null;
}

function publicOwnerName(row) {
  return row && row.show_name === true && row.public_name ? row.public_name : null;
}

async function seedFromBackup() {
  const backupPath = process.env.BACKUP_PATH;
  if (!backupPath) return 0;

  const fs = require('fs');
  if (!fs.existsSync(backupPath)) {
    console.warn('BACKUP_PATH not found, skipping seed:', backupPath);
    return 0;
  }

  const backup = JSON.parse(fs.readFileSync(backupPath, 'utf8'));
  const entries = (backup.results || []).filter((row) => row.response && row.response.claimed === true);
  let seeded = 0;

  for (const entry of entries) {
    const parsed = parseSerial(entry.serial);
    const name = entry.response.owner;
    const email = entry.response.email;
    if (!parsed.serial || !name || !email) continue;

    const client = await pool.connect();
    try {
      await client.query('BEGIN');
      const shard = await ensureShard(client, parsed);
      if (shard.status === 'claimed') {
        await client.query('COMMIT');
        continue;
      }
      const owner = await upsertOwner(client, email, name);
      const claimedAt = entry.response.date || new Date().toISOString();
      await client.query(
        `UPDATE shards
         SET status = 'claimed',
             current_owner_id = $2,
             owner_name = $3,
             claimed_at = $4
         WHERE serial = $1`,
        [parsed.serial, owner.id, name, claimedAt]
      );
      await client.query('COMMIT');
      seeded += 1;
    } catch (err) {
      await client.query('ROLLBACK');
      throw err;
    } finally {
      client.release();
    }
  }

  return seeded;
}

async function isFounder(email) {
  if (!email) return false;
  const r = await pool.query('SELECT 1 FROM founders WHERE lower(email) = lower($1)', [email]);
  return r.rows.length > 0;
}

async function sendClaimDossier(parsed, owner, name) {
  if (!parsed.tier) return;
  const dossier = buildDossier({
    serial: parsed.serial,
    tier: parsed.tier,
    number: parsed.number,
    editionSize: parsed.editionSize,
    name,
    founder: await isFounder(owner.email),
  });
  if (!dossier) return;
  const result = await sendEmail({ to: owner.email, ...dossier });
  await pool.query(
    'INSERT INTO emails_sent (serial, kind, owner_id, sent, detail) VALUES ($1, $2, $3, $4, $5)',
    [parsed.serial, 'dossier', owner.id, result.sent, result.sent ? result.id : result.reason]
  );
  console.log(`dossier ${parsed.serial}: ${result.sent ? 'sent' : 'not sent (' + result.reason + ')'}`);
}

const app = express();
app.set('trust proxy', true);
app.use(express.json());

app.use((req, res, next) => {
  res.header('Access-Control-Allow-Origin', '*');
  res.header('Access-Control-Allow-Headers', 'Content-Type, X-Admin-Key');
  res.header('Access-Control-Allow-Methods', 'GET, POST, OPTIONS');
  if (req.method === 'OPTIONS') return res.sendStatus(200);
  next();
});

app.get('/', (req, res) => {
  res.send('Stellar Shards Registry is running');
});

app.get('/check/:serial', async (req, res) => {
  try {
    const serial = normalizeSerial(req.params.serial);
    const claim = await getClaim(serial);
    if (claim && claim.status === 'claimed') {
      return res.json({ claimed: true, owner: publicOwnerName(claim) });
    }
    res.json({ claimed: false });
  } catch (err) {
    console.error('GET /check failed', err);
    res.status(500).json({ error: 'Internal server error' });
  }
});

app.post('/claim', async (req, res) => {
  const { serial, name, email, showName } = req.body || {};
  if (!serial || !name || !email) {
    return res.status(400).json({ error: 'Missing serial, name, or email' });
  }

  const parsed = parseSerial(serial);
  const client = await pool.connect();
  try {
    await client.query('BEGIN');
    const shard = await ensureShard(client, parsed);
    if (shard.status === 'claimed') {
      await client.query('ROLLBACK');
      const existing = await getClaim(parsed.serial);
      return res.status(409).json({ error: 'This serial is already claimed', owner: publicOwnerName(existing) });
    }
    const owner = await upsertOwner(client, email, name, parseShowName(showName));
    await client.query(
      `UPDATE shards
       SET status = 'claimed',
           current_owner_id = $2,
           owner_name = $3,
           claimed_at = now()
       WHERE serial = $1`,
      [parsed.serial, owner.id, name]
    );
    await client.query('COMMIT');
    res.json({ success: true, message: 'Serial claimed', serial: parsed.serial });
    sendClaimDossier(parsed, owner, name).catch((err) => console.error('dossier failed', err));
  } catch (err) {
    await client.query('ROLLBACK');
    console.error('POST /claim failed', err);
    res.status(500).json({ error: 'Internal server error' });
  } finally {
    client.release();
  }
});

app.post('/transfer', async (req, res) => {
  const { serial, newName, newEmail, adminKey, showName } = req.body || {};
  if (adminKey !== ADMIN_KEY) {
    return res.status(403).json({ error: 'Unauthorized' });
  }
  if (!serial || !newName || !newEmail) {
    return res.status(400).json({ error: 'Missing serial, newName, or newEmail' });
  }

  const parsed = parseSerial(serial);
  const client = await pool.connect();
  try {
    await client.query('BEGIN');
    const shardResult = await client.query(
      'SELECT * FROM shards WHERE serial = $1 FOR UPDATE',
      [parsed.serial]
    );
    const shard = shardResult.rows[0];
    if (!shard || shard.status !== 'claimed') {
      await client.query('ROLLBACK');
      return res.status(404).json({ error: 'Serial not found' });
    }

    const newOwner = await upsertOwner(client, newEmail, newName, parseShowName(showName));
    await client.query(
      `INSERT INTO transfers (serial, from_owner_id, to_owner_id)
       VALUES ($1, $2, $3)`,
      [parsed.serial, shard.current_owner_id, newOwner.id]
    );
    await client.query(
      `UPDATE shards
       SET current_owner_id = $2,
           owner_name = $3
       WHERE serial = $1`,
      [parsed.serial, newOwner.id, newName]
    );
    await client.query('COMMIT');
    res.json({ success: true, message: 'Ownership transferred', serial: parsed.serial, newOwner: newName });
  } catch (err) {
    await client.query('ROLLBACK');
    console.error('POST /transfer failed', err);
    res.status(500).json({ error: 'Internal server error' });
  } finally {
    client.release();
  }
});

function buildChain(shard, transfers) {
  const nameIf = (show, name) => (show === true && name ? name : null);
  const firstOwner = transfers.length
    ? nameIf(transfers[0].from_show, transfers[0].from_name)
    : nameIf(shard.show_name, shard.display_name || shard.owner_name);
  const chain = [{ event: 'claimed', date: shard.claimed_at, owner: firstOwner }];
  transfers.forEach((t) => {
    chain.push({ event: 'transferred', date: t.transferred_at, owner: nameIf(t.to_show, t.to_name) });
  });
  return chain;
}

app.get('/shard/:serial', async (req, res) => {
  try {
    const parsed = parseSerial(req.params.serial);
    const result = await pool.query(
      `SELECT s.serial, s.tier, s.edition_size, s.status, s.claimed_at, s.owner_name,
              o.show_name, o.display_name,
              (f.id IS NOT NULL) AS is_founder
       FROM shards s
       LEFT JOIN owners o ON o.id = s.current_owner_id
       LEFT JOIN founders f ON o.email IS NOT NULL AND lower(f.email) = lower(o.email)
       WHERE s.serial = $1`,
      [parsed.serial]
    );
    const shard = result.rows[0];
    const historyResult = await pool.query(
      `SELECT t.transferred_at,
              prev.display_name AS from_name,
              next.display_name AS to_name,
              prev.show_name AS from_show,
              next.show_name AS to_show
       FROM transfers t
       LEFT JOIN owners prev ON prev.id = t.from_owner_id
       LEFT JOIN owners next ON next.id = t.to_owner_id
       WHERE t.serial = $1
       ORDER BY t.transferred_at ASC`,
      [parsed.serial]
    );

    const claimed = !!(shard && shard.status === 'claimed');
    const showOwner = claimed && shard.show_name === true;
    const body = {
      serial: parsed.serial,
      tier: shard ? shard.tier : parsed.tier,
      editionSize: shard ? shard.edition_size : parsed.editionSize,
      status: shard ? shard.status : 'unclaimed',
      claimed,
      owner: showOwner ? (shard.display_name || shard.owner_name) : null,
      claimedAt: claimed ? shard.claimed_at : null,
      founder: claimed && shard.is_founder === true,
      chainOfCustody: claimed ? buildChain(shard, historyResult.rows) : [],
      ownershipHistory: historyResult.rows.map((row) => ({
        transferredAt: row.transferred_at,
        from: row.from_show ? row.from_name : null,
        to: row.to_show ? row.to_name : null,
      })),
    };
    res.json(body);
  } catch (err) {
    console.error('GET /shard failed', err);
    res.status(500).json({ error: 'Internal server error' });
  }
});

// ---- Live edition counter -------------------------------------------------
async function editionSummary(series) {
  const info = SERIES[series];
  const counts = await pool.query(
    `SELECT tier,
            count(*) FILTER (WHERE status = 'claimed')::int AS claimed,
            count(*) FILTER (WHERE status = 'reserved_auction')::int AS reserved
     FROM shards WHERE series = $1 GROUP BY tier`,
    [series]
  );
  const sales = await pool.query('SELECT tier, sold FROM edition_sales WHERE series = $1', [series]);
  const byTier = {};
  counts.rows.forEach((r) => { byTier[r.tier] = r; });
  const soldByTier = {};
  sales.rows.forEach((r) => { soldByTier[r.tier] = r.sold; });
  const tiers = TIER_ORDER.map((tier) => {
    const meta = info.editions[PREFIX_FOR_TIER[tier]];
    const claimed = byTier[tier] ? byTier[tier].claimed : 0;
    const reserved = byTier[tier] ? byTier[tier].reserved : 0;
    const sold = soldByTier[tier] || 0;
    const taken = Math.min(meta.editionSize, Math.max(sold, claimed + reserved));
    return {
      tier,
      label: TIER_LABEL[tier],
      editionSize: meta.editionSize,
      claimed,
      sold,
      remaining: meta.editionSize - taken,
    };
  });
  return { series, title: info.title, launch: info.launch, tiers };
}

app.get('/editions', async (req, res) => {
  try {
    const series = String(req.query.series || '2027');
    if (!SERIES[series]) return res.status(404).json({ error: 'Unknown series' });
    res.set('Cache-Control', 'public, max-age=30');
    res.json(await editionSummary(series));
  } catch (err) {
    console.error('GET /editions failed', err);
    res.status(500).json({ error: 'Internal server error' });
  }
});

// Admin: record how many of a tier have sold (e.g. synced from Shopify orders).
app.post('/editions/sold', async (req, res) => {
  const { adminKey, series = '2027', tier, sold } = req.body || {};
  if (adminKey !== ADMIN_KEY) return res.status(403).json({ error: 'Unauthorized' });
  const n = Number(sold);
  if (!SERIES[series] || !TIER_ORDER.includes(tier) || !Number.isInteger(n) || n < 0) {
    return res.status(400).json({ error: 'Need series, tier (bronze|silver|gold) and a whole-number sold' });
  }
  try {
    await pool.query(
      `INSERT INTO edition_sales (series, tier, sold, updated_at) VALUES ($1, $2, $3, now())
       ON CONFLICT (series, tier) DO UPDATE SET sold = EXCLUDED.sold, updated_at = now()`,
      [series, tier, n]
    );
    res.json(await editionSummary(series));
  } catch (err) {
    console.error('POST /editions/sold failed', err);
    res.status(500).json({ error: 'Internal server error' });
  }
});

// ---- Hall of Owners (public; display names only when the owner opted in) --
app.get('/hall', async (req, res) => {
  try {
    const result = await pool.query(
      `SELECT s.serial, s.series, s.tier, s.claimed_at,
              o.show_name, o.display_name, s.owner_name,
              (f.id IS NOT NULL) AS is_founder
       FROM shards s
       LEFT JOIN owners o ON o.id = s.current_owner_id
       LEFT JOIN founders f ON o.email IS NOT NULL AND lower(f.email) = lower(o.email)
       WHERE s.status = 'claimed'
       ORDER BY s.serial`
    );
    const rowsBySeries = {};
    result.rows.forEach((row) => {
      const parsed = parseSerial(row.serial);
      if (!parsed.series) return;
      (rowsBySeries[parsed.series] = rowsBySeries[parsed.series] || []).push({ row, parsed });
    });
    const seriesList = Object.keys(SERIES).sort().reverse().map((series) => {
      const info = SERIES[series];
      const items = rowsBySeries[series] || [];
      return {
        series,
        title: info.title,
        tiers: TIER_ORDER.map((tier) => {
          const meta = info.editions[PREFIX_FOR_TIER[tier]];
          const owners = items
            .filter((it) => it.parsed.tier === tier)
            .map(({ row, parsed }) => ({
              serial: parsed.serial,
              number: parsed.number,
              name: row.show_name === true ? (row.display_name || row.owner_name || null) : null,
              claimedAt: row.claimed_at,
              founder: row.is_founder === true,
            }));
          return { tier, label: TIER_LABEL[tier], editionSize: meta.editionSize, claimedCount: owners.length, owners };
        }),
      };
    });
    res.set('Cache-Control', 'public, max-age=30');
    res.json({ series: seriesList });
  } catch (err) {
    console.error('GET /hall failed', err);
    res.status(500).json({ error: 'Internal server error' });
  }
});

// ---- Founders waitlist ----------------------------------------------------
const founderHits = new Map();
function rateLimited(ip) {
  const now = Date.now();
  const recent = (founderHits.get(ip) || []).filter((t) => now - t < 60 * 60 * 1000);
  recent.push(now);
  founderHits.set(ip, recent);
  return recent.length > 20;
}

// Accepts JSON or a text/plain JSON body (navigator.sendBeacon from the storefront form,
// which must not intercept the native submit so Shopify's hCaptcha can run).
app.post('/founders', express.text({ type: 'text/plain', limit: '4kb' }), async (req, res) => {
  let payload = req.body || {};
  if (typeof payload === 'string') {
    try { payload = JSON.parse(payload); } catch (e) { payload = {}; }
  }
  const { email, name, source } = payload;
  const cleanEmail = String(email || '').trim().toLowerCase();
  const cleanName = String(name || '').trim().slice(0, 80);
  if (!/^[^\s@]+@[^\s@]+\.[^\s@]+$/.test(cleanEmail) || cleanEmail.length > 254) {
    return res.status(400).json({ error: 'Please enter a valid email' });
  }
  if (!cleanName) return res.status(400).json({ error: 'Please enter your name' });
  if (rateLimited(req.ip)) {
    return res.status(429).json({ error: 'Too many signups, try again later' });
  }
  try {
    await pool.query(
      `INSERT INTO founders (email, name, source) VALUES ($1, $2, $3)
       ON CONFLICT (email) DO UPDATE SET name = EXCLUDED.name`,
      [cleanEmail, cleanName, String(source || 'site').slice(0, 40)]
    );
    res.json({ success: true, message: "You're on the Founders list" });
  } catch (err) {
    console.error('POST /founders failed', err);
    res.status(500).json({ error: 'Internal server error' });
  }
});

// Admin: count / export founders (never public).
app.get('/founders', async (req, res) => {
  if (req.get('x-admin-key') !== ADMIN_KEY) return res.status(403).json({ error: 'Unauthorized' });
  const result = await pool.query('SELECT email, name, source, created_at FROM founders ORDER BY created_at');
  res.json({ count: result.rows.length, founders: result.rows });
});

// ---- Owner dossier email: preview and admin test send -------------------
app.get('/dossier/preview/:tier', (req, res) => {
  const tier = String(req.params.tier).toLowerCase();
  const prefix = PREFIX_FOR_TIER[tier];
  if (!prefix) return res.status(404).send('Unknown tier');
  const meta = OFFICIAL[prefix];
  const d = buildDossier({ serial: `SS-2027-${prefix}-0001`, tier, number: 1, editionSize: meta.editionSize, name: 'Sample Owner', founder: true });
  res.type('html').send(d.html);
});

app.post('/dossier/test', async (req, res) => {
  const { adminKey, tier = 'gold', to } = req.body || {};
  if (adminKey !== ADMIN_KEY) return res.status(403).json({ error: 'Unauthorized' });
  const prefix = PREFIX_FOR_TIER[tier];
  if (!prefix || !/^[^\s@]+@[^\s@]+\.[^\s@]+$/.test(String(to || ''))) {
    return res.status(400).json({ error: 'Need tier and a valid to address' });
  }
  const meta = OFFICIAL[prefix];
  const d = buildDossier({ serial: `SS-2027-${prefix}-0001`, tier, number: 1, editionSize: meta.editionSize, name: 'Test Owner', founder: false });
  const result = await sendEmail({ to, subject: `[TEST] ${d.subject}`, html: d.html, text: d.text });
  res.status(result.sent ? 200 : 503).json(result);
});

async function start() {
  const client = await pool.connect();
  try {
    await initSchema(client);
  } finally {
    client.release();
  }
  const seeded = await seedFromBackup();
  if (seeded) {
    console.log(`Seeded ${seeded} claimed serial(s) from backup`);
  }
  const server = app.listen(PORT, '0.0.0.0', () => {
    console.log(`Server running on port ${PORT}`);
  });
  return server;
}

if (require.main === module) {
  start().catch((err) => {
    console.error('Failed to start', err);
    process.exit(1);
  });
}

module.exports = { app, start, pool, initSchema, parseSerial, officialSerials };
