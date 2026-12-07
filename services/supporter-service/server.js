#!/usr/bin/env node
'use strict';

// Minimal Node host for the supporter service. Put it behind an HTTPS reverse
// proxy. It keeps pending sign-ins and sessions in one JSON file, which is fine
// for a small supporter base on a single instance.
//
// Required environment:
//   PATREON_CLIENT_ID, PATREON_CLIENT_SECRET, PATREON_REDIRECT_URI, PATREON_CAMPAIGN_ID
//   SUPPORTER_KEY_ID, SUPPORTER_PRIVATE_KEY_FILE
//   SUPPORTER_TIERS            comma-separated, lowest to highest, e.g. "supporter,studio"
// Optional:
//   SUPPORTER_TIER_MAP         JSON of Patreon tier id to supporter tier, e.g. {"1234567":"supporter"}
//   SUPPORTER_ANY_PATRON_TIER  tier granted to every active patron of the campaign
//   SUPPORTER_STORE_FILE       default ./supporter-store.json
//   PORT                       default 8787

const fs = require('node:fs');
const http = require('node:http');
const path = require('node:path');
const { createSupporterService } = require('./service');

function createFileStore(file, now = Date.now) {
  let items = {};
  try { items = JSON.parse(fs.readFileSync(file, 'utf8')); } catch (error) { if (error.code !== 'ENOENT') throw error; }
  const flush = () => {
    for (const [key, item] of Object.entries(items)) if (item.expires <= now()) delete items[key];
    const temp = file + '.tmp'; fs.writeFileSync(temp, JSON.stringify(items), { mode: 0o600 }); fs.renameSync(temp, file);
  };
  return {
    async get(key) { const item = items[key]; if (!item || item.expires <= now()) return null; return structuredClone(item.value); },
    async set(key, value, ttlSeconds) { items[key] = { value, expires: now() + ttlSeconds * 1000 }; flush(); },
    async delete(key) { delete items[key]; flush(); },
  };
}

function configFromEnv(env = process.env) {
  const need = name => { if (!env[name]) throw new Error(`Set ${name}.`); return env[name]; };
  return { clientId: need('PATREON_CLIENT_ID'), clientSecret: need('PATREON_CLIENT_SECRET'), redirectUri: need('PATREON_REDIRECT_URI'),
    campaignId: need('PATREON_CAMPAIGN_ID'), keyId: need('SUPPORTER_KEY_ID'), privateKey: fs.readFileSync(need('SUPPORTER_PRIVATE_KEY_FILE'), 'utf8'),
    tiers: need('SUPPORTER_TIERS').split(',').map(tier => tier.trim()).filter(Boolean),
    tierMap: env.SUPPORTER_TIER_MAP ? JSON.parse(env.SUPPORTER_TIER_MAP) : {}, anyActivePatronTier: env.SUPPORTER_ANY_PATRON_TIER || null };
}

function createHttpHandler(service) {
  return async (req, res) => {
    const url = new URL(req.url, 'http://service.local');
    let body;
    if (req.method === 'POST') {
      const chunks = []; let size = 0;
      for await (const chunk of req) { size += chunk.length; if (size > 8192) { res.writeHead(413).end(); return; } chunks.push(chunk); }
      try { body = JSON.parse(Buffer.concat(chunks).toString('utf8')); } catch { body = null; }
    }
    const result = await service.handle({ method: req.method, path: url.pathname, query: Object.fromEntries(url.searchParams), body });
    const headers = { 'Cache-Control': 'no-store', 'X-Content-Type-Options': 'nosniff', 'Referrer-Policy': 'no-referrer' };
    if (result.html !== undefined) res.writeHead(result.status, { ...headers, 'Content-Type': 'text/html; charset=utf-8', 'Content-Security-Policy': "default-src 'none'; style-src 'unsafe-inline'" }).end(result.html);
    else res.writeHead(result.status, { ...headers, 'Content-Type': 'application/json' }).end(JSON.stringify(result.json));
  };
}

if (require.main === module) {
  const store = createFileStore(path.resolve(process.env.SUPPORTER_STORE_FILE || 'supporter-store.json'));
  const service = createSupporterService({ config: configFromEnv(), store });
  const port = Number(process.env.PORT || 8787);
  http.createServer(createHttpHandler(service)).listen(port, () => console.log(`Supporter service listening on ${port}`));
}

module.exports = { createFileStore, configFromEnv, createHttpHandler };