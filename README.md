# Stellar Shards Registry

Express API for claiming, checking, and transferring physical coin serials.

Requires `DATABASE_URL` (PostgreSQL). The official 120 serials are seeded as unclaimed on startup. Existing `/check`, `/claim`, and `/transfer` response shapes are unchanged so the Shopify register and welcome pages keep working.

## Endpoints

- `GET /` — health text
- `GET /check/:serial` — claim status (same shape as before, used by the store)
- `POST /claim` — body `{ serial, name, email, showName? }` (`showName` optional, default false)
- `POST /transfer` — body `{ serial, newName, newEmail, adminKey, showName? }` (`showName` optional, default false)
- `GET /shard/:serial` — public showcase read; includes the owner display name only when `showName` was true; never includes email addresses

- `GET /editions?series=2027` — live edition counter: per tier (Bronze, Silver, Gold) `editionSize`, `claimed`, `sold`, `remaining` where remaining = editionSize − max(sold, claimed + reserved)
- `POST /editions/sold` — admin: body `{ adminKey, series?, tier, sold }` records units sold (e.g. synced from Shopify orders)
- `GET /hall` — public Hall of Owners grouped by series then tier; each claimed serial with `name` only if the owner opted in (`showName`), plus a `founder` flag; never emails
- `POST /founders` — founders waitlist signup `{ email, name, source? }`
- `GET /founders` — admin export (header `X-Admin-Key`)
- `/shard/:serial` also returns `founder: true` when the current owner joined the founders waitlist with the same email

Series live in the `SERIES` map in `server.js`; add a new entry for future editions.

Serial format for the 2027 edition: `SS-2027-BZ-0001` through `BZ-0050`, `SL-0001` through `SL-0060`, and `GL-0001` through `GL-0010`. Lookups are case-insensitive.
