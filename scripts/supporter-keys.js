#!/usr/bin/env node
'use strict';

// Owner tool for supporter keys.
//
//   node scripts/supporter-keys.js keygen --out <folder outside the repo> [--id k1]
//       Creates an Ed25519 key pair. Keep the private key file secret and backed up.
//       Prints the public key entry to paste into public/supporter-config.json.
//
//   node scripts/supporter-keys.js issue --key <private key file> [--id k1] [--tier supporter]
//                                        [--days 35 | --forever] [--count 1]
//       Prints supporter keys. Share a key in a Patreon post; supporters paste it into Mix Studio.
//
//   node scripts/supporter-keys.js inspect <supporter key>
//       Shows what a key grants without verifying it.

const fs = require('node:fs');
const path = require('node:path');
const crypto = require('node:crypto');
const { KEY_PREFIX, signSupporterToken } = require('../lib/supporter-token');

function parseArgs(argv) {
  const flags = {}, rest = [];
  for (let i = 0; i < argv.length; i += 1) {
    if (!argv[i].startsWith('--')) { rest.push(argv[i]); continue; }
    const name = argv[i].slice(2);
    if (name === 'forever') flags.forever = true; else flags[name] = argv[++i];
  }
  return { flags, rest };
}

function issueKeys({ privateKey, keyId = 'k1', tier = 'supporter', days = 35, forever = false, count = 1, now = Date.now() }) {
  if (!Number.isSafeInteger(count) || count < 1 || count > 10000) throw new Error('Choose a count from 1 to 10000.');
  if (!forever && (!Number.isSafeInteger(days) || days < 1 || days > 3660)) throw new Error('Choose a number of days from 1 to 3660, or use --forever.');
  const issuedAt = Math.floor(now / 1000);
  return Array.from({ length: count }, () => {
    const sub = 'k_' + crypto.randomBytes(12).toString('base64url');
    return { sub, key: KEY_PREFIX + signSupporterToken({ sub, source: 'key', tier, issuedAt,
      validUntil: forever ? null : issuedAt + days * 86400 }, { keyId, privateKey }) };
  });
}

function main(argv) {
  const [command, ...tail] = argv, { flags, rest } = parseArgs(tail);
  if (command === 'keygen') {
    if (!flags.out) throw new Error('Choose where to save the private key with --out <folder>. Keep it outside the repository.');
    const id = flags.id || 'k1', file = path.join(path.resolve(flags.out), `mix-studio-supporter-${id}.private.pem`);
    if (fs.existsSync(file)) throw new Error(`A private key already exists at ${file}. Choose another --id or folder.`);
    const { publicKey, privateKey } = crypto.generateKeyPairSync('ed25519');
    fs.mkdirSync(path.dirname(file), { recursive: true });
    fs.writeFileSync(file, privateKey.export({ type: 'pkcs8', format: 'pem' }), { mode: 0o600, flag: 'wx' });
    console.log(`Private key saved to ${file}\nKeep it secret and back it up. Anyone with this file can create supporter keys.\n`);
    console.log('Add this to "publicKeys" in public/supporter-config.json:\n');
    console.log(JSON.stringify({ [id]: publicKey.export({ type: 'spki', format: 'pem' }) }, null, 2));
    return;
  }
  if (command === 'issue') {
    if (!flags.key) throw new Error('Point to your private key file with --key <file>.');
    const keys = issueKeys({ privateKey: fs.readFileSync(flags.key, 'utf8'), keyId: flags.id || 'k1', tier: flags.tier || 'supporter',
      days: flags.days === undefined ? 35 : Number(flags.days), forever: flags.forever === true, count: flags.count === undefined ? 1 : Number(flags.count) });
    for (const item of keys) console.log(item.key);
    console.error(`\n${keys.length} key${keys.length === 1 ? '' : 's'} for tier "${flags.tier || 'supporter'}", ${flags.forever ? 'no expiry' : `valid ${flags.days || 35} days`}.`
      + `\nTo cancel a key later, add its id to "revoked" in public/supporter-config.json: ${keys.map(item => item.sub).join(', ')}`);
    return;
  }
  if (command === 'inspect') {
    const parts = String(rest[0] || '').replace(/\s+/g, '').replace(KEY_PREFIX, '').split('.');
    if (parts.length !== 3) throw new Error('Paste a supporter key that starts with mixs_.');
    console.log(JSON.stringify({ keyId: parts[0], ...JSON.parse(Buffer.from(parts[1], 'base64url').toString('utf8')) }, null, 2));
    return;
  }
  console.log('Usage: node scripts/supporter-keys.js <keygen|issue|inspect> [options]\nSee docs/supporter-access.md.');
}

if (require.main === module) {
  try { main(process.argv.slice(2)); } catch (error) { console.error(error.message); process.exitCode = 1; }
}

module.exports = { issueKeys, parseArgs };