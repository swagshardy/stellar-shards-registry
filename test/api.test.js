const assert = require('assert');
const { spawn } = require('child_process');
const path = require('path');
const { Client } = require('pg');

const ROOT = path.join(__dirname, '..');
const PORT = 3456;
const BASE = `http://127.0.0.1:${PORT}`;
const DATABASE_URL = process.env.TEST_DATABASE_URL || 'postgres://box:ss_local_test@127.0.0.1:5432/stellar_shards_test';

function adminKey() {
  return process.env.TEST_ADMIN_KEY || require('fs').readFileSync(path.join(ROOT, 'server.js'), 'utf8').match(/process\.env\.ADMIN_KEY \|\| '([^']+)'/)[1];
}

async function json(url, options) {
  const res = await fetch(url, options);
  const text = await res.text();
  let body;
  try {
    body = JSON.parse(text);
  } catch (err) {
    body = text;
  }
  return { status: res.status, body, headers: res.headers };
}

function startServer() {
  return new Promise((resolve, reject) => {
    const child = spawn('node', ['server.js'], {
      cwd: ROOT,
      env: {
        ...process.env,
        PORT: String(PORT),
        DATABASE_URL,
        PGSSLMODE: 'disable',
      },
      stdio: ['ignore', 'pipe', 'pipe'],
    });
    let ready = false;
    const onData = (buf) => {
      const line = buf.toString();
      if (line.includes('Server running on port') && !ready) {
        ready = true;
        resolve(child);
      }
    };
    child.stdout.on('data', onData);
    child.stderr.on('data', (buf) => {
      process.stderr.write(buf);
    });
    child.on('exit', (code) => {
      if (!ready) reject(new Error(`server exited before ready: ${code}`));
    });
    setTimeout(() => {
      if (!ready) reject(new Error('server start timed out'));
    }, 10000);
  });
}

function stopServer(child) {
  return new Promise((resolve) => {
    if (!child || child.killed) return resolve();
    child.on('exit', () => resolve());
    child.kill('SIGTERM');
    setTimeout(() => {
      if (!child.killed) child.kill('SIGKILL');
    }, 2000);
  });
}

async function resetDb() {
  const admin = new Client({ connectionString: 'postgres://box:ss_local_test@127.0.0.1:5432/stellar_shards' });
  await admin.connect();
  await admin.query('DROP DATABASE IF EXISTS stellar_shards_test');
  await admin.query('CREATE DATABASE stellar_shards_test OWNER box');
  await admin.end();
}

async function run() {
  await resetDb();
  let server = await startServer();
  const key = adminKey();
  const failures = [];

  async function check(name, fn) {
    try {
      await fn();
      console.log(`ok  ${name}`);
    } catch (err) {
      failures.push(name);
      console.error(`fail ${name}: ${err.message}`);
    }
  }

  await check('health text', async () => {
    const res = await fetch(BASE + '/');
    assert.strictEqual(res.status, 200);
    assert.strictEqual(await res.text(), 'Stellar Shards Registry is running');
  });

  await check('unclaimed check shape', async () => {
    const { status, body } = await json(`${BASE}/check/SS-2027-BZ-0001`);
    assert.strictEqual(status, 200);
    assert.deepStrictEqual(body, { claimed: false });
  });

  await check('check is case insensitive', async () => {
    const { body } = await json(`${BASE}/check/ss-2027-bz-0001`);
    assert.deepStrictEqual(body, { claimed: false });
  });

  await check('claim validation', async () => {
    const { status, body } = await json(`${BASE}/claim`, {
      method: 'POST',
      headers: { 'Content-Type': 'application/json' },
      body: JSON.stringify({ serial: 'SS-2027-BZ-0001' }),
    });
    assert.strictEqual(status, 400);
    assert.deepStrictEqual(body, { error: 'Missing serial, name, or email' });
  });

  await check('claim success shape', async () => {
    const { status, body } = await json(`${BASE}/claim`, {
      method: 'POST',
      headers: { 'Content-Type': 'application/json' },
      body: JSON.stringify({
        serial: 'ss-2027-bz-0001',
        name: 'Test Owner',
        email: 'owner@example.com',
      }),
    });
    assert.strictEqual(status, 200);
    assert.deepStrictEqual(body, {
      success: true,
      message: 'Serial claimed',
      serial: 'SS-2027-BZ-0001',
    });
  });

  await check('claimed check never leaks email or a private name', async () => {
    const { status, body } = await json(`${BASE}/check/SS-2027-BZ-0001`);
    assert.strictEqual(status, 200);
    assert.deepStrictEqual(body, { claimed: true, owner: null });
    assert.ok(!JSON.stringify(body).includes('owner@example.com'));
    assert.ok(!JSON.stringify(body).includes('Test Owner'));
  });

  await check('duplicate claim is 409', async () => {
    const { status, body } = await json(`${BASE}/claim`, {
      method: 'POST',
      headers: { 'Content-Type': 'application/json' },
      body: JSON.stringify({
        serial: 'SS-2027-BZ-0001',
        name: 'Someone Else',
        email: 'other@example.com',
      }),
    });
    assert.strictEqual(status, 409);
    assert.deepStrictEqual(body, {
      error: 'This serial is already claimed',
      owner: null,
    });
  });

  await check('public shard hides email and name until opt-in', async () => {
    const { status, body } = await json(`${BASE}/shard/SS-2027-BZ-0001`);
    assert.strictEqual(status, 200);
    assert.strictEqual(body.serial, 'SS-2027-BZ-0001');
    assert.strictEqual(body.tier, 'bronze');
    assert.strictEqual(body.editionSize, 50);
    assert.strictEqual(body.claimed, true);
    assert.strictEqual(body.owner, null);
    assert.ok(body.claimedAt);
    assert.ok(Array.isArray(body.ownershipHistory));
    assert.ok(!Object.prototype.hasOwnProperty.call(body, 'email'));
    assert.ok(!JSON.stringify(body).includes('owner@example.com'));
    assert.ok(!JSON.stringify(body).includes('other@example.com'));
  });

  await check('unclaimed shard has no email', async () => {
    const { body } = await json(`${BASE}/shard/SS-2027-GL-0001`);
    assert.strictEqual(body.claimed, false);
    assert.strictEqual(body.tier, 'gold');
    assert.strictEqual(body.owner, null);
    assert.ok(!Object.prototype.hasOwnProperty.call(body, 'email'));
  });

  await check('transfer rejects bad admin key', async () => {
    const { status, body } = await json(`${BASE}/transfer`, {
      method: 'POST',
      headers: { 'Content-Type': 'application/json' },
      body: JSON.stringify({
        serial: 'SS-2027-BZ-0001',
        newName: 'New Owner',
        newEmail: 'new@example.com',
        adminKey: 'wrong-key',
      }),
    });
    assert.strictEqual(status, 403);
    assert.deepStrictEqual(body, { error: 'Unauthorized' });
  });

  await check('transfer missing fields', async () => {
    const { status, body } = await json(`${BASE}/transfer`, {
      method: 'POST',
      headers: { 'Content-Type': 'application/json' },
      body: JSON.stringify({
        serial: 'SS-2027-BZ-0001',
        adminKey: key,
      }),
    });
    assert.strictEqual(status, 400);
    assert.deepStrictEqual(body, { error: 'Missing serial, newName, or newEmail' });
  });

  await check('transfer of unclaimed is 404', async () => {
    const { status, body } = await json(`${BASE}/transfer`, {
      method: 'POST',
      headers: { 'Content-Type': 'application/json' },
      body: JSON.stringify({
        serial: 'SS-2027-GL-0001',
        newName: 'New Owner',
        newEmail: 'new@example.com',
        adminKey: key,
      }),
    });
    assert.strictEqual(status, 404);
    assert.deepStrictEqual(body, { error: 'Serial not found' });
  });

  await check('transfer success shape', async () => {
    const { status, body } = await json(`${BASE}/transfer`, {
      method: 'POST',
      headers: { 'Content-Type': 'application/json' },
      body: JSON.stringify({
        serial: 'SS-2027-BZ-0001',
        newName: 'New Owner',
        newEmail: 'new@example.com',
        adminKey: key,
      }),
    });
    assert.strictEqual(status, 200);
    assert.deepStrictEqual(body, {
      success: true,
      message: 'Ownership transferred',
      serial: 'SS-2027-BZ-0001',
      newOwner: 'New Owner',
    });
  });

  await check('check after transfer', async () => {
    const { body } = await json(`${BASE}/check/SS-2027-BZ-0001`);
    assert.deepStrictEqual(body, { claimed: true, owner: null });
  });

  await check('claim without showName hides public name', async () => {
    const shard = await json(`${BASE}/shard/SS-2027-BZ-0001`);
    assert.strictEqual(shard.body.claimed, true);
    assert.strictEqual(shard.body.owner, null);
    assert.ok(!JSON.stringify(shard.body).includes('new@example.com'));
  });

  await check('claim with showName true returns public display name', async () => {
    const { status, body } = await json(`${BASE}/claim`, {
      method: 'POST',
      headers: { 'Content-Type': 'application/json' },
      body: JSON.stringify({
        serial: 'SS-2027-SL-0002',
        name: 'Public Owner',
        email: 'public-owner@example.com',
        showName: true,
      }),
    });
    assert.strictEqual(status, 200);
    const shard = await json(`${BASE}/shard/SS-2027-SL-0002`);
    assert.strictEqual(shard.body.claimed, true);
    assert.strictEqual(shard.body.owner, 'Public Owner');
    assert.ok(!Object.prototype.hasOwnProperty.call(shard.body, 'email'));
    assert.ok(!JSON.stringify(shard.body).includes('public-owner@example.com'));
  });

  await check('claim with showName false stays private', async () => {
    const { status } = await json(`${BASE}/claim`, {
      method: 'POST',
      headers: { 'Content-Type': 'application/json' },
      body: JSON.stringify({
        serial: 'SS-2027-GL-0002',
        name: 'Private Owner',
        email: 'private-owner@example.com',
        showName: false,
      }),
    });
    assert.strictEqual(status, 200);
    const shard = await json(`${BASE}/shard/SS-2027-GL-0002`);
    assert.strictEqual(shard.body.claimed, true);
    assert.strictEqual(shard.body.owner, null);
    assert.ok(!JSON.stringify(shard.body).includes('Private Owner'));
    assert.ok(!JSON.stringify(shard.body).includes('private-owner@example.com'));
  });

  await check('transfer with showName true exposes new owner name', async () => {
    const { status, body } = await json(`${BASE}/transfer`, {
      method: 'POST',
      headers: { 'Content-Type': 'application/json' },
      body: JSON.stringify({
        serial: 'SS-2027-SL-0002',
        newName: 'New Public Owner',
        newEmail: 'new-public@example.com',
        showName: true,
        adminKey: key,
      }),
    });
    assert.strictEqual(status, 200);
    assert.deepStrictEqual(body, {
      success: true,
      message: 'Ownership transferred',
      serial: 'SS-2027-SL-0002',
      newOwner: 'New Public Owner',
    });
    const shard = await json(`${BASE}/shard/SS-2027-SL-0002`);
    assert.strictEqual(shard.body.owner, 'New Public Owner');
    assert.ok(!JSON.stringify(shard.body).includes('new-public@example.com'));
  });

  await check('chain of custody: claim then transfers, names only when public', async () => {
    const pub = await json(`${BASE}/shard/SS-2027-SL-0002`);
    const chain = pub.body.chainOfCustody;
    assert.strictEqual(chain.length, 2);
    assert.strictEqual(chain[0].event, 'claimed');
    assert.strictEqual(chain[0].owner, 'Public Owner');
    assert.ok(chain[0].date);
    assert.strictEqual(chain[1].event, 'transferred');
    assert.strictEqual(chain[1].owner, 'New Public Owner');
    const priv = await json(`${BASE}/shard/SS-2027-BZ-0001`);
    assert.strictEqual(priv.body.chainOfCustody[0].owner, null);
    assert.strictEqual(priv.body.chainOfCustody[1].owner, null);
    assert.ok(!JSON.stringify(priv.body).includes('@'));
    const un = await json(`${BASE}/shard/SS-2027-GL-0005`);
    assert.deepStrictEqual(un.body.chainOfCustody, []);
  });

  await check('dossier preview and test-send guard', async () => {
    const res = await fetch(`${BASE}/dossier/preview/gold`);
    const html = await res.text();
    assert.strictEqual(res.status, 200);
    assert.ok(html.includes('Sovereign of the Eternal Dominion'));
    assert.ok(html.includes('gold-plated zinc alloy'));
    assert.ok(html.includes('/pages/shard?serial=SS-2027-GL-0001'));
    let r = await json(`${BASE}/dossier/test`, { method: 'POST', headers: { 'Content-Type': 'application/json' }, body: JSON.stringify({ adminKey: 'x', to: 'a@b.co' }) });
    assert.strictEqual(r.status, 403);
    r = await json(`${BASE}/dossier/test`, { method: 'POST', headers: { 'Content-Type': 'application/json' }, body: JSON.stringify({ adminKey: key, to: 'a@b.co' }) });
    assert.strictEqual(r.status, 503);
    assert.strictEqual(r.body.reason, 'RESEND_API_KEY not set');
  });

  await check('founders signup validates and stores', async () => {
    let r = await json(`${BASE}/founders`, { method: 'POST', headers: { 'Content-Type': 'application/json' }, body: JSON.stringify({ email: 'bad', name: 'X' }) });
    assert.strictEqual(r.status, 400);
    r = await json(`${BASE}/founders`, { method: 'POST', headers: { 'Content-Type': 'application/json' }, body: JSON.stringify({ email: 'New-Public@Example.com', name: 'Founder Fan' }) });
    assert.strictEqual(r.status, 200);
    assert.strictEqual(r.body.success, true);
    r = await json(`${BASE}/founders`, { method: 'POST', headers: { 'Content-Type': 'text/plain;charset=UTF-8' }, body: JSON.stringify({ email: 'beacon@example.com', name: 'Beacon Fan' }) });
    assert.strictEqual(r.status, 200);
    r = await json(`${BASE}/founders`);
    assert.strictEqual(r.status, 403);
    r = await json(`${BASE}/founders`, { headers: { 'X-Admin-Key': key } });
    assert.strictEqual(r.body.count, 2);
    assert.strictEqual(r.body.founders[0].email, 'new-public@example.com');
    assert.strictEqual(r.body.founders[1].email, 'beacon@example.com');
  });

  await check('shard shows founder badge flag without email', async () => {
    const shard = await json(`${BASE}/shard/SS-2027-SL-0002`);
    assert.strictEqual(shard.body.founder, true);
    const other = await json(`${BASE}/shard/SS-2027-BZ-0001`);
    assert.strictEqual(other.body.founder, false);
  });

  await check('hall lists claimed serials, public names only, grouped by series and tier order', async () => {
    const { status, body } = await json(`${BASE}/hall`);
    assert.strictEqual(status, 200);
    const s = body.series[0];
    assert.strictEqual(s.series, '2027');
    assert.deepStrictEqual(s.tiers.map((t) => t.tier), ['bronze', 'silver', 'gold']);
    const silver = s.tiers[1].owners.find((o) => o.serial === 'SS-2027-SL-0002');
    assert.strictEqual(silver.name, 'New Public Owner');
    assert.strictEqual(silver.founder, true);
    const bronze = s.tiers[0].owners.find((o) => o.serial === 'SS-2027-BZ-0001');
    assert.strictEqual(bronze.name, null);
    const gold = s.tiers[2].owners.find((o) => o.serial === 'SS-2027-GL-0002');
    assert.strictEqual(gold.name, null);
    const text = JSON.stringify(body);
    assert.ok(!text.includes('@'));
    assert.ok(!text.includes('Private Owner'));
    assert.ok(!text.includes('New Owner"'));
  });

  await check('editions counter uses max(sold, claimed)', async () => {
    let { body } = await json(`${BASE}/editions`);
    assert.deepStrictEqual(body.tiers.map((t) => [t.tier, t.editionSize]), [['bronze', 50], ['silver', 60], ['gold', 10]]);
    const gold = body.tiers[2];
    assert.strictEqual(gold.remaining, 10 - gold.claimed);
    let r = await json(`${BASE}/editions/sold`, { method: 'POST', headers: { 'Content-Type': 'application/json' }, body: JSON.stringify({ adminKey: 'nope', tier: 'gold', sold: 3 }) });
    assert.strictEqual(r.status, 403);
    r = await json(`${BASE}/editions/sold`, { method: 'POST', headers: { 'Content-Type': 'application/json' }, body: JSON.stringify({ adminKey: key, tier: 'gold', sold: 3 }) });
    assert.strictEqual(r.status, 200);
    assert.strictEqual(r.body.tiers[2].remaining, 7);
    r = await json(`${BASE}/editions/sold`, { method: 'POST', headers: { 'Content-Type': 'application/json' }, body: JSON.stringify({ adminKey: key, tier: 'gold', sold: 0 }) });
    assert.strictEqual(r.body.tiers[2].remaining, 10 - gold.claimed);
  });

  await check('privacy audit: no public endpoint returns any email', async () => {
    const pub = await json(`${BASE}/check/SS-2027-SL-0002`);
    assert.deepStrictEqual(pub.body, { claimed: true, owner: 'New Public Owner' });
    const dup = await json(`${BASE}/claim`, { method: 'POST', headers: { 'Content-Type': 'application/json' }, body: JSON.stringify({ serial: 'SS-2027-GL-0002', name: 'X', email: 'x@example.com' }) });
    assert.strictEqual(dup.status, 409);
    assert.strictEqual(dup.body.owner, null);
    const urls = ['/check/SS-2027-BZ-0001', '/check/SS-2027-SL-0002', '/check/SS-2027-GL-0002',
      '/shard/SS-2027-BZ-0001', '/shard/SS-2027-SL-0002', '/shard/SS-2027-GL-0002',
      '/hall', '/editions', '/founders', '/dossier/preview/gold'];
    for (const u of urls) {
      const res = await fetch(BASE + u);
      const text = await res.text();
      assert.ok(!/[A-Za-z0-9._%+-]+@example\.com/i.test(text), `${u} leaked an email`);
      assert.ok(!text.includes('Private Owner'), `${u} leaked a private name`);
    }
  });

  await check('data survives restart', async () => {
    await stopServer(server);
    server = await startServer();
    const { body } = await json(`${BASE}/check/SS-2027-BZ-0001`);
    assert.deepStrictEqual(body, { claimed: true, owner: null });
    const shard = await json(`${BASE}/shard/SS-2027-BZ-0001`);
    assert.strictEqual(shard.body.claimed, true);
    assert.strictEqual(shard.body.owner, null);
    assert.strictEqual(shard.body.ownershipHistory.length, 1);
    assert.ok(!JSON.stringify(shard.body).includes('new@example.com'));
    const publicShard = await json(`${BASE}/shard/SS-2027-SL-0002`);
    assert.strictEqual(publicShard.body.owner, 'New Public Owner');
    assert.ok(!JSON.stringify(publicShard.body).includes('new-public@example.com'));
  });

  await stopServer(server);

  if (failures.length) {
    console.error(`\n${failures.length} failed`);
    process.exit(1);
  }
  console.log('\nall tests passed');
}

run().catch((err) => {
  console.error(err);
  process.exit(1);
});
