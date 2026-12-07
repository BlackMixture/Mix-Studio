# Supporter access

Mix Studio is free. Supporter access is an optional layer for extras you choose to make supporter-only, such as Patreon exclusives. In the shipped configuration nothing is exclusive and the Supporter access entry is hidden.

A supporter proves access in one of two ways:

- **Supporter key.** A long key that starts with `mixs_`. You create keys and share them, for example in a Patreon post. The app checks a key offline. No server is needed.
- **Patreon connection.** The supporter signs in to Patreon in their browser. A small service you host confirms their membership and hands the app a short-lived pass. The app rechecks daily, so access ends when a membership ends.

Both use the same signed pass, so a feature never needs to know how someone unlocked it.

## What is honest to promise

Mix Studio is open source under GPL-3.0. Anyone can build a copy with the checks removed, so this is a thank-you system for supporters, not copy protection. It keeps honest people honest and makes supporting feel rewarding. Extras that must stay private belong on a server you control, not in the app.

## Turn it on

1. Create your signing key. Keep the private file outside the repository and back it up.

   ```
   node scripts/supporter-keys.js keygen --out D:\Keys\mix-studio --id k1
   ```

2. Edit `public/supporter-config.json`. Paste the printed public key, switch `mode` to `on`, and list what is exclusive.

   ```json
   {
     "schemaVersion": 1,
     "mode": "on",
     "serviceUrl": "",
     "publicKeys": { "k1": "-----BEGIN PUBLIC KEY-----\n...\n-----END PUBLIC KEY-----\n" },
     "tiers": ["supporter"],
     "exclusive": { "smart-mode": "supporter" },
     "revoked": [],
     "supportUrl": "https://www.patreon.com/BlackMixture"
   }
   ```

3. Ship a build. Supporters open Settings, System, Supporter access.

`tiers` runs from lowest to highest. A higher tier unlocks everything below it.

## Features that can be exclusive

These are defined in `lib/supporter-features.js`. Only features named under `exclusive` are locked.

| Id | Feature |
| --- | --- |
| `smart-mode` | Smart mode |
| `director` | LTX Director |
| `photo-to-3d` | Photo to 3D |
| `video-finishing` | Video upscaling, frame interpolation and alpha export |
| `supporter-packs` | Supporter Mix Packs (no route yet, check it in code) |

Core image and video generation is not on this list and a test keeps it that way. Viewing, exporting and organizing existing work is never locked.

To gate something new, add it to `FEATURES` with the POST routes that start its work. For a check inside a route, call `supporterAccess.hasFeature('your-id')` in `server.js`.

## Supporter keys

```
node scripts/supporter-keys.js issue --key D:\Keys\mix-studio\mix-studio-supporter-k1.private.pem --days 35
node scripts/supporter-keys.js issue --key <file> --tier supporter --count 50
node scripts/supporter-keys.js issue --key <file> --forever
node scripts/supporter-keys.js inspect mixs_...
```

- A key works on any number of computers until it expires. A monthly key in a patron-only post is the simplest setup: `--days 35` covers the month with a few days of grace.
- To cancel a key early, add its id (printed when you issue it) to `revoked` and ship an update.
- If the private key file ever leaks, create a new key with a new `--id`, replace the entry in `publicKeys`, and ship an update. Old keys stop working.

## Patreon connection

This needs the service in `services/supporter-service`. It is a reference implementation and has not been deployed or run against live Patreon yet. See its README.

Once it is hosted over HTTPS, set `serviceUrl` to its origin, for example `https://supporters.blackmixture.com`. The Connect Patreon button then appears.

What stays where:

- The Patreon client secret, the patron's Patreon tokens and your signing key stay on the service.
- The computer stores an installation id, the signed pass and a session id. No Patreon credentials and no Patreon account id.
- A Patreon pass is tied to one installation and lasts 7 days. The app refreshes it daily. Offline, it keeps working until it expires.

## Try it locally

```
node scripts/supporter-keys.js keygen --out %TEMP%\mix-demo --id demo
rem write a config with mode "on" as above, then:
set MIX_SUPPORTER_CONFIG=%TEMP%\mix-demo\supporter-config.json
node server.js
```

`MIX_SUPPORTER_CONFIG` points the server at another configuration file. It exists for tests and local trials.

## Relation to the license system

`lib/app-license.js` is a separate, dormant system from the alpha.10 desktop build. It would require a paid license for all generation and is switched off (`public/app-license-config.json` has `mode: "preview"`). Supporter access does not depend on it. Decide whether to keep it before a public release, because its License entry is visible in Settings.