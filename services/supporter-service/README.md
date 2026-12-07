# Supporter service

Lets supporters unlock Mix Studio extras by connecting Patreon. See `docs/supporter-access.md` for the whole picture.

**Status: reference implementation.** It is covered by tests against a fake Patreon. It has not been deployed and has not been run against the live Patreon API.

## What it does

1. The app asks for a sign-in link. The service returns a Patreon authorize URL.
2. The supporter approves in their browser. Patreon sends them back to `/v1/patreon/callback`.
3. The service exchanges the code, reads the membership for your campaign, and maps the Patreon tier to a supporter tier.
4. The app collects a signed pass tied to that installation. It is valid for 7 days and refreshed daily.
5. On each refresh the service checks the membership again. A cancelled membership ends access.

## Set up

1. Create a client at https://www.patreon.com/portal/registration/register-clients. Set the redirect URI to `https://<your host>/v1/patreon/callback`.
2. Find your campaign id and tier ids with the creator access token from that page (`GET https://www.patreon.com/api/oauth2/v2/campaigns?include=tiers`).
3. Create the signing key with `node scripts/supporter-keys.js keygen` if you have not already. The service signs with the same key that verifies supporter keys.
4. Run it behind HTTPS:

   ```
   PATREON_CLIENT_ID=...
   PATREON_CLIENT_SECRET=...
   PATREON_REDIRECT_URI=https://supporters.example.com/v1/patreon/callback
   PATREON_CAMPAIGN_ID=...
   SUPPORTER_KEY_ID=k1
   SUPPORTER_PRIVATE_KEY_FILE=/secrets/mix-studio-supporter-k1.private.pem
   SUPPORTER_TIERS=supporter
   SUPPORTER_ANY_PATRON_TIER=supporter
   node services/supporter-service/server.js
   ```

5. Put the service origin in `serviceUrl` in `public/supporter-config.json` and ship a build.

Use `SUPPORTER_TIER_MAP` instead of `SUPPORTER_ANY_PATRON_TIER` when only some Patreon tiers should unlock extras.

## Before going live

- Run one real sign-in end to end with a test patron account. Patreon response shapes are taken from their v2 documentation and are not yet confirmed against live responses.
- Add rate limiting at the proxy. The service has none.
- `server.js` stores sessions in one JSON file. Move to a real store before running more than one instance.
- Sessions hold Patreon refresh tokens. Treat the store file as a secret.
- Decide on a privacy note for supporters: the service keeps their Patreon user id, tier and refresh token, and nothing else.

## Endpoints

| Method | Path | Purpose |
| --- | --- | --- |
| POST | `/v1/patreon/start` | Begin a sign-in. Returns the Patreon URL. |
| GET | `/v1/patreon/callback` | Patreon redirects here. |
| POST | `/v1/patreon/claim` | The app collects its pass. |
| POST | `/v1/patreon/refresh` | Recheck membership and renew the pass. |
| POST | `/v1/patreon/disconnect` | Forget the session. |

`service.js` is transport-agnostic (`handle({ method, path, query, body })`), so it can run on any host that can adapt a request to that shape.