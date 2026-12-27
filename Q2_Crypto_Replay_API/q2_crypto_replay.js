/**
 * Q2. Cryptographic Replay Testing, Stateful Nonces & Hash-Chain API Chaining
 *
 * Uses Node.js built-in crypto, assert, fetch, and child_process (zero external deps).
 * Runs three validations against the localized mock gateway:
 *  1. Hardened route: POST -> extract headers -> compute HMAC-SHA512 (`X-Frugal-Mac`) ->
 *     PUT (200 OK) -> immediate replay within 150ms -> assert 409 Conflict & single mutation.
 *  2. Tampered body vector: mutate 1 byte while keeping old MAC -> assert 401 Unauthorized.
 *  3. Vulnerable route check: verify our assertion layer detects a mistakenly accepted
 *     replay (200/201) and emits a HIGH-RISK DATA-MUTATION VULNERABILITY ALERT.
 */

const crypto = require('crypto');
const assert = require('assert');
const { spawn } = require('child_process');
const path = require('path');

const BASE_URL = 'http://127.0.0.1:4102';
const HMAC_SECRET = process.env.FRUGAL_HMAC_SECRET || 'frugal-local-test-hmac-key-2026-v1';

function computeHmacSha512(rawBody, timestampUs, saltSeq, challengeNonce) {
  const canonical = `${rawBody}|${timestampUs}|${saltSeq}|${challengeNonce}`;
  return crypto.createHmac('sha512', HMAC_SECRET).update(canonical, 'utf8').digest('hex');
}

function localizedMicrosecondTimestamp(serverTsUs) {
  const srv = BigInt(serverTsUs);
  const subMsOffset = (process.hrtime.bigint() % 1_000_000n) / 1000n;
  return (srv + subMsOffset).toString();
}

async function startServer() {
  const proc = spawn(process.execPath, [path.join(__dirname, 'server.js')], {
    stdio: ['ignore', 'pipe', 'pipe'],
  });
  await new Promise((resolve, reject) => {
    const t = setTimeout(() => reject(new Error('Q2 server start timeout')), 5000);
    proc.stdout.on('data', (chunk) => {
      if (chunk.toString().includes('running at')) {
        clearTimeout(t);
        resolve();
      }
    });
    proc.stderr.on('data', (chunk) => process.stderr.write(chunk));
    proc.on('exit', (code) => reject(new Error(`Q2 server exited early: ${code}`)));
  });
  return proc;
}

async function executeChainedFlow({ routePrefix = '/api/transactions', label }) {
  console.log(`\n--- ${label} ---`);

  // 1. Dynamic Sequence Chaining: POST to obtain tx ID + challenge nonce + timestamp + salt
  const initRes = await fetch(`${BASE_URL}/api/transactions`, {
    method: 'POST',
    headers: { 'Content-Type': 'application/json' },
    body: JSON.stringify({ amount: 1500, currency: 'INR' }),
  });
  assert.strictEqual(initRes.status, 201, `Expected 201 from POST, got ${initRes.status}`);

  const txId = initRes.headers.get('x-transaction-id');
  const challengeNonce = initRes.headers.get('x-challenge-nonce');
  const serverTsUs = initRes.headers.get('x-server-timestamp');
  const saltSeq = initRes.headers.get('x-salt-sequence');

  assert.ok(txId && challengeNonce && serverTsUs && saltSeq, 'Missing required cryptographic challenge headers');
  console.log(`Extracted TX ID=${txId} | Nonce=${challengeNonce.slice(0, 12)}... | Salt=${saltSeq}`);

  // 2. Cryptographic Nonce Injection: build raw payload + microsecond timestamp + HMAC-SHA512
  const rawBody = JSON.stringify({ amount: 2750, currency: 'INR', status: 'SETTLED' });
  const localTsUs = localizedMicrosecondTimestamp(serverTsUs);
  const frugalMac = computeHmacSha512(rawBody, localTsUs, saltSeq, challengeNonce);

  const putHeaders = {
    'Content-Type': 'application/json',
    'X-Frugal-Timestamp': localTsUs,
    'X-Salt-Sequence': saltSeq,
    'X-Frugal-Mac': frugalMac,
  };

  const firstPut = await fetch(`${BASE_URL}${routePrefix}/${txId}`, {
    method: 'PUT',
    headers: putHeaders,
    body: rawBody,
  });
  const firstCompletedAt = performance.now();
  const firstJson = await firstPut.json();
  assert.strictEqual(firstPut.status, 200, `Expected 200 on initial PUT, got ${firstPut.status}`);
  console.log(`Initial PUT -> HTTP ${firstPut.status} | updateCount=${firstJson.updateCount} | MAC=${frugalMac.slice(0, 18)}...`);

  // 3. The Replay Attack Vector: resend exact identical packet within <= 150 ms
  const replayStart = performance.now();
  const replayPut = await fetch(`${BASE_URL}${routePrefix}/${txId}`, {
    method: 'PUT',
    headers: putHeaders,
    body: rawBody,
  });
  const elapsedSinceFirstMs = replayStart - firstCompletedAt;
  const replayJson = await replayPut.json();

  console.log(`Replay PUT sent after ${elapsedSinceFirstMs.toFixed(2)} ms -> HTTP ${replayPut.status}`, replayJson);
  assert.ok(elapsedSinceFirstMs <= 150, `Replay must fire within 150ms (actual: ${elapsedSinceFirstMs.toFixed(2)}ms)`);

  // 4. Assertion Layer
  if (replayPut.status === 200 || replayPut.status === 201) {
    const alert = `[HIGH-RISK DATA-MUTATION VULNERABILITY ALERT] txId=${txId} accepted replayed PUT within ${elapsedSinceFirstMs.toFixed(2)}ms (HTTP ${replayPut.status}, updateCount=${replayJson.updateCount})!`;
    console.error(alert);
    return { vulnerable: true, alert, status: replayPut.status, txId, elapsedSinceFirstMs };
  }

  assert.ok(
    replayPut.status === 409 || replayPut.status === 422,
    `Expected 409/422 replay rejection, got ${replayPut.status}`
  );

  // Confirm backend state mutated exactly once
  const stateRes = await fetch(`${BASE_URL}/api/transactions/${txId}`);
  const stateJson = await stateRes.json();
  assert.strictEqual(stateJson.updateCount, 1, 'State must not mutate on replayed request');

  return { vulnerable: false, status: replayPut.status, txId, elapsedSinceFirstMs, updateCount: stateJson.updateCount };
}

async function testTamperedBodyRejection() {
  console.log('\n--- TEST: Tampered Payload Body Rejection (1-byte mutation) ---');
  const initRes = await fetch(`${BASE_URL}/api/transactions`, {
    method: 'POST',
    headers: { 'Content-Type': 'application/json' },
    body: JSON.stringify({ amount: 500, currency: 'USD' }),
  });
  const txId = initRes.headers.get('x-transaction-id');
  const nonce = initRes.headers.get('x-challenge-nonce');
  const serverTs = initRes.headers.get('x-server-timestamp');
  const saltSeq = initRes.headers.get('x-salt-sequence');

  const signedBody = JSON.stringify({ amount: 500, currency: 'USD', status: 'SETTLED' });
  const tamperedBody = JSON.stringify({ amount: 500000, currency: 'USD', status: 'SETTLED' });
  const localTsUs = localizedMicrosecondTimestamp(serverTs);
  const mac = computeHmacSha512(signedBody, localTsUs, saltSeq, nonce);

  const res = await fetch(`${BASE_URL}/api/transactions/${txId}`, {
    method: 'PUT',
    headers: {
      'Content-Type': 'application/json',
      'X-Frugal-Timestamp': localTsUs,
      'X-Salt-Sequence': saltSeq,
      'X-Frugal-Mac': mac,
    },
    body: tamperedBody,
  });
  assert.strictEqual(res.status, 401, `Expected 401 for tampered payload, got ${res.status}`);
  console.log(`Tampered PUT rejected -> HTTP ${res.status}`, await res.json());
}

async function main() {
  const serverProc = await startServer();
  try {
    const hardened = await executeChainedFlow({
      routePrefix: '/api/transactions',
      label: 'TEST 1: Hardened Replay-Protected Endpoint',
    });
    assert.strictEqual(hardened.vulnerable, false, 'Hardened route must reject replay attacks');

    await testTamperedBodyRejection();

    const vulnCheck = await executeChainedFlow({
      routePrefix: '/api/vulnerable/transactions',
      label: 'TEST 3: Vulnerability Alert Verification (Deliberately Unguarded Route)',
    });
    assert.strictEqual(vulnCheck.vulnerable, true, 'Framework must emit vulnerability alert when replay returns 200/201');

    console.log('\n[PASS] All Q2 Cryptographic Replay, HMAC-SHA512 & Vulnerability Alert tests passed!');
  } finally {
    serverProc.kill();
  }
}

main().catch((err) => {
  console.error('[FAIL]', err);
  process.exit(1);
});
