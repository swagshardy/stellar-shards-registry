const express = require('express');
const { Pool } = require('pg');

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

function parseSerial(serial) {
  const key = normalizeSerial(serial);
  const match = key.match(/^SS-2027-(BZ|SL|GL)-(\d{4})$/);
  if (!match) {
    return { serial: key, tier: null, editionSize: null };
  }
  const meta = OFFICIAL[match[1]];
  return { serial: key, tier: meta.tier, editionSize: meta.editionSize };
}

function officialSerials() {
  const rows = [];
  for (const [prefix, meta] of Object.entries(OFFICIAL)) {
    for (let n = 1; n <= meta.editionSize; n += 1) {
      rows.push({
        serial: `SS-2027-${prefix}-${String(n).padStart(4, '0')}`,
        tier: meta.tier,
        editionSize: meta.editionSize,
      });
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
  `);

  const official = officialSerials();
  for (const row of official) {
    await client.query(
      `INSERT INTO shards (serial, tier, edition_size, status)
       VALUES ($1, $2, $3, 'unclaimed')
       ON CONFLICT (serial) DO NOTHING`,
      [row.serial, row.tier, row.editionSize]
    );
  }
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

async function getClaim(serial) {
  const result = await pool.query(
    `SELECT s.serial, s.status, s.owner_name, s.claimed_at, o.email
     FROM shards s
     LEFT JOIN owners o ON o.id = s.current_owner_id
     WHERE s.serial = $1`,
    [serial]
  );
  return result.rows[0] || null;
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

const app = express();
app.use(express.json());

app.use((req, res, next) => {
  res.header('Access-Control-Allow-Origin', '*');
  res.header('Access-Control-Allow-Headers', 'Content-Type');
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
      return res.json({ claimed: true, owner: claim.owner_name, email: claim.email });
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
      return res.status(409).json({ error: 'This serial is already claimed', owner: shard.owner_name });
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

app.get('/shard/:serial', async (req, res) => {
  try {
    const parsed = parseSerial(req.params.serial);
    const result = await pool.query(
      `SELECT s.serial, s.tier, s.edition_size, s.status, s.claimed_at, s.owner_name,
              o.show_name, o.display_name
       FROM shards s
       LEFT JOIN owners o ON o.id = s.current_owner_id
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
