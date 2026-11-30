// Owner dossier email sent after a successful claim.
// Sends through Resend (https://resend.com) when RESEND_API_KEY is set; otherwise it is a no-op.
const SITE = process.env.SITE_URL || 'https://stellarshards.org';
const FROM = process.env.MAIL_FROM || 'Stellar Shards <registry@stellarshards.org>';
const REPLY_TO = process.env.MAIL_REPLY_TO || 'Beastconnect@outlook.com';

const RANKS = {
  bronze: {
    label: 'Bronze',
    rank: 'Vanguard of the Dominion',
    lore: 'The Vanguard holds the outer rim. Every conquest of the stars begins with those who stand first.',
    plating: 'copper-plated zinc alloy',
  },
  silver: {
    label: 'Silver',
    rank: 'Star Commander',
    lore: 'Commanders chart the routes between worlds and lead the fleets of the Eternal Dominion.',
    plating: 'silver-plated zinc alloy',
  },
  gold: {
    label: 'Gold',
    rank: 'Sovereign of the Eternal Dominion',
    lore: 'Only ten Sovereigns will ever exist. Their names are bound to the Dominion for all time.',
    plating: 'gold-plated zinc alloy',
  },
};

function escapeHtml(value) {
  return String(value == null ? '' : value).replace(/[&<>"']/g, (c) => ({
    '&': '&amp;', '<': '&lt;', '>': '&gt;', '"': '&quot;', "'": '&#39;',
  }[c]));
}

function buildDossier({ serial, tier, number, editionSize, name, founder }) {
  const r = RANKS[tier];
  if (!r) return null;
  const showcase = `${SITE}/pages/shard?serial=${encodeURIComponent(serial)}`;
  const subject = `Your Owner Dossier: ${r.rank} · ${serial}`;
  const first = String(name || '').trim().split(/\s+/)[0] || 'Owner';
  const text = [
    `${first}, welcome to the Order.`,
    '',
    `Rank: ${r.rank} (${r.label})`,
    `Serial: ${serial}`,
    `Edition: ${number} of ${editionSize}`,
    founder ? 'Status: Founder' : null,
    '',
    r.lore,
    '',
    `Your Shard Showcase: ${showcase}`,
    '',
    `Your coin is ${r.plating}. Your claim is recorded in the Stellar Shards Registry, and its chain of custody is public on your Showcase (display names only, never emails).`,
    '',
    'Eternal Dominion: Conquer the Stars.',
    '— Shardy Shard, Stellar Shards',
  ].filter((l) => l !== null).join('\n');
  const html = `<!doctype html><html><body style="margin:0;background:#060b1f;font-family:Georgia,serif;color:#f5f3ea">
<table role="presentation" width="100%" cellpadding="0" cellspacing="0" style="background:#060b1f"><tr><td align="center" style="padding:28px 12px">
<table role="presentation" width="560" cellpadding="0" cellspacing="0" style="max-width:560px;width:100%;background:#0a1433;border:1px solid #c9a227;border-radius:14px">
<tr><td style="padding:30px 28px 8px;text-align:center">
<p style="margin:0;color:#e8c35a;letter-spacing:4px;font-size:12px;text-transform:uppercase">Stellar Shards · Owner Dossier</p>
<h1 style="margin:14px 0 6px;font-size:26px;color:#ffffff">${escapeHtml(first)}, welcome to the Order.</h1>
<p style="margin:0;color:#c9c6d8;font-style:italic">Eternal Dominion: Conquer the Stars.</p>
</td></tr>
<tr><td style="padding:18px 28px">
<table role="presentation" width="100%" cellpadding="8" cellspacing="0" style="border-top:1px solid #2a3560;border-bottom:1px solid #2a3560;font-size:15px">
<tr><td style="color:#a9a6b8">Rank</td><td style="color:#e8c35a;font-weight:bold;text-align:right">${escapeHtml(r.rank)}</td></tr>
<tr><td style="color:#a9a6b8">Tier</td><td style="text-align:right">${escapeHtml(r.label)}</td></tr>
<tr><td style="color:#a9a6b8">Serial</td><td style="text-align:right;font-family:Courier,monospace">${escapeHtml(serial)}</td></tr>
<tr><td style="color:#a9a6b8">Edition</td><td style="text-align:right">${escapeHtml(number)} of ${escapeHtml(editionSize)}</td></tr>
${founder ? '<tr><td style="color:#a9a6b8">Status</td><td style="text-align:right;color:#e8c35a">&#10022; Founder</td></tr>' : ''}
</table>
<p style="margin:18px 0 0;line-height:1.6;color:#e9e6f2">${escapeHtml(r.lore)}</p>
</td></tr>
<tr><td style="padding:6px 28px 26px;text-align:center">
<a href="${escapeHtml(showcase)}" style="display:inline-block;padding:13px 22px;background:#e8c35a;color:#0a1433;text-decoration:none;font-weight:bold;border-radius:8px;letter-spacing:1px">VIEW YOUR SHARD SHOWCASE</a>
<p style="margin:18px 0 0;font-size:12px;color:#a9a6b8;line-height:1.5">Your coin is ${escapeHtml(r.plating)}. Your claim is recorded in the Stellar Shards Registry; its public chain of custody shows dates and display names only, never emails.</p>
<p style="margin:14px 0 0;font-size:13px;color:#c9c6d8">— Shardy Shard, Stellar Shards</p>
</td></tr></table></td></tr></table></body></html>`;
  return { subject, text, html };
}

async function sendEmail({ to, subject, html, text }) {
  const key = process.env.RESEND_API_KEY;
  if (!key) return { sent: false, reason: 'RESEND_API_KEY not set' };
  const res = await fetch('https://api.resend.com/emails', {
    method: 'POST',
    headers: { Authorization: `Bearer ${key}`, 'Content-Type': 'application/json' },
    body: JSON.stringify({ from: FROM, to: [to], reply_to: REPLY_TO, subject, html, text }),
  });
  const body = await res.text();
  if (!res.ok) return { sent: false, reason: `Resend ${res.status}: ${body.slice(0, 200)}` };
  let id = null;
  try { id = JSON.parse(body).id; } catch (e) { /* ignore */ }
  return { sent: true, id };
}

module.exports = { buildDossier, sendEmail, RANKS };
