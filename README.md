# Stellar Shards Registry

Express API for claiming, checking, and transferring physical coin serials.

Requires `DATABASE_URL` (PostgreSQL). The official 120 serials are seeded as unclaimed on startup. Existing `/check`, `/claim`, and `/transfer` response shapes are unchanged so the Shopify register and welcome pages keep working.

## Endpoints

- `GET /` — health text
- `GET /check/:serial` — claim status (same shape as before, used by the store)
- `POST /claim` — body `{ serial, name, email, showName? }` (`showName` optional, default false)
- `POST /transfer` — body `{ serial, newName, newEmail, adminKey, showName? }` (`showName` optional, default false)
- `GET /shard/:serial` — public showcase read; includes the owner display name only when `showName` was true; never includes email addresses

Serial format for the 2027 edition: `SS-2027-BZ-0001` through `BZ-0050`, `SL-0001` through `SL-0060`, and `GL-0001` through `GL-0010`. Lookups are case-insensitive.
