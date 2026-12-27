const http = require('http');
const crypto = require('crypto');

const PORT = Number(process.env.PORT || 4102);
const HMAC_SECRET = process.env.FRUGAL_HMAC_SECRET || 'frugal-local-test-hmac-key-2026-v1';
const REPLAY_TTL_MS = 60_000;
const MAX_CLOCK_SKEW_US = 30_000_000n; // 30 seconds in microseconds

// In-memory stateful stores
const transactions = new Map();
const usedMacs = new Map(); // mac -> { txId, seenAtMs }

function microsecondNow() {
  // High-precision wall-clock microsecond approximation using BigInt
  const baseMs = BigInt(Date.now()) * 1000n;
  const hrSubMs = (process.hrtime.bigint() % 1_000_000n) / 1000n;
  return baseMs + hrSubMs;
}

function computeHmacSha512(rawBody, timestampUs, saltSeq, challengeNonce) {
  const canonical = `${rawBody}|${timestampUs}|${saltSeq}|${challengeNonce}`;
  return crypto.createHmac('sha512', HMAC_SECRET).update(canonical, 'utf8').digest('hex');
}

function safeEqualHex(a, b) {
  if (typeof a !== 'string' || typeof b !== 'string' || a.length !== b.length) return false;
  return crypto.timingSafeEqual(Buffer.from(a, 'utf8'), Buffer.from(b, 'utf8'));
}

function readRawBody(req) {
  return new Promise((resolve, reject) => {
    const chunks = [];
    req.on('data', (c) => chunks.push(c));
    req.on('end', () => resolve(Buffer.concat(chunks).toString('utf8')));
    req.on('error', reject);
  });
}

function sendJson(res, status, payload, headers = {}) {
  res.writeHead(status, {
    'Content-Type': 'application/json',
    ...headers,
  });
  res.end(JSON.stringify(payload));
}

function purgeExpiredReplays() {
  const cutoff = Date.now() - REPLAY_TTL_MS;
  for (const [key, entry] of usedMacs.entries()) {
    if (entry.seenAtMs < cutoff) usedMacs.delete(key);
  }
}

const server = http.createServer(async (req, res) => {
  purgeExpiredReplays();
  const url = new URL(req.url, `http://${req.headers.host}`);

  if (req.method === 'GET' && url.pathname === '/health') {
    return sendJson(res, 200, { status: 'ok', service: 'q2-crypto-replay-gateway' });
  }

  // Step 1: POST /api/transactions -> Issue ID, challenge nonce, server timestamp, salt sequence
  if (req.method === 'POST' && url.pathname === '/api/transactions') {
    const rawBody = await readRawBody(req);
    let body;
    try {
      body = rawBody ? JSON.parse(rawBody) : {};
    } catch {
      return sendJson(res, 400, { error: 'INVALID_JSON' });
    }

    const txId = `tx_${crypto.randomBytes(8).toString('hex')}`;
    const challengeNonce = crypto.randomBytes(24).toString('hex');
    const saltSequence = `salt-${crypto.randomInt(100000, 999999)}-${Date.now()}`;
    const serverTsUs = microsecondNow().toString();

    const record = {
      txId,
      amount: body.amount ?? 0,
      currency: body.currency ?? 'USD',
      status: 'PENDING_UPDATE',
      challengeNonce,
      saltSequence,
      serverTsUs,
      updateCount: 0,
      createdAt: new Date().toISOString(),
    };
    transactions.set(txId, record);

    return sendJson(
      res,
      201,
      {
        message: 'Transaction initialized',
        status: record.status,
        amount: record.amount,
        currency: record.currency,
      },
      {
        'X-Transaction-Id': txId,
        'X-Challenge-Nonce': challengeNonce,
        'X-Server-Timestamp': serverTsUs,
        'X-Salt-Sequence': saltSequence,
      }
    );
  }

  // Inspect state
  const getMatch = url.pathname.match(/^\/api\/transactions\/(tx_[a-f0-9]+)$/);
  if (req.method === 'GET' && getMatch) {
    const record = transactions.get(getMatch[1]);
    if (!record) return sendJson(res, 404, { error: 'TRANSACTION_NOT_FOUND' });
    return sendJson(res, 200, {
      txId: record.txId,
      amount: record.amount,
      currency: record.currency,
      status: record.status,
      updateCount: record.updateCount,
    });
  }

  // Step 2: PUT /api/transactions/:id (Hardened) OR /api/vulnerable/transactions/:id (Negative test target)
  const putMatch = url.pathname.match(/^\/api\/(vulnerable\/)?transactions\/(tx_[a-f0-9]+)$/);
  if (req.method === 'PUT' && putMatch) {
    const isVulnerableRoute = Boolean(putMatch[1]);
    const txId = putMatch[2];
    const record = transactions.get(txId);
    if (!record) return sendJson(res, 404, { error: 'TRANSACTION_NOT_FOUND' });

    const rawBody = await readRawBody(req);
    const macHeader = req.headers['x-frugal-mac'];
    const clientTsHeader = req.headers['x-frugal-timestamp'];
    const saltHeader = req.headers['x-salt-sequence'];

    if (!macHeader || !clientTsHeader || !saltHeader) {
      return sendJson(res, 400, { error: 'MISSING_CRYPTO_HEADERS' });
    }

    // Validate timestamp skew (microseconds)
    let clientTsUs;
    try {
      clientTsUs = BigInt(clientTsHeader);
    } catch {
      return sendJson(res, 400, { error: 'INVALID_TIMESTAMP_FORMAT' });
    }
    const skew = microsecondNow() - clientTsUs;
    const absSkew = skew < 0n ? -skew : skew;
    if (absSkew > MAX_CLOCK_SKEW_US) {
      return sendJson(res, 422, { error: 'TIMESTAMP_OUT_OF_WINDOW', skewUs: absSkew.toString() });
    }

    // Validate HMAC-SHA512 over rawBody + microsecond timestamp + salt + challenge nonce
    const expectedMac = computeHmacSha512(rawBody, clientTsHeader, saltHeader, record.challengeNonce);
    if (!safeEqualHex(macHeader, expectedMac)) {
      return sendJson(res, 401, { error: 'INVALID_HMAC_SIGNATURE' });
    }

    // Replay check (intentionally skipped on /api/vulnerable/... to test client vulnerability alert!)
    const replayKey = `${txId}:${macHeader}`;
    if (!isVulnerableRoute && usedMacs.has(replayKey)) {
      return sendJson(res, 409, {
        error: 'REPLAY_ATTACK_DETECTED',
        message: 'Duplicate X-Frugal-Mac payload rejected inside replay window.',
        txId,
      });
    }

    usedMacs.set(replayKey, { txId, seenAtMs: Date.now() });

    let parsed;
    try {
      parsed = JSON.parse(rawBody);
    } catch {
      return sendJson(res, 400, { error: 'INVALID_JSON' });
    }

    record.amount = parsed.amount ?? record.amount;
    record.currency = parsed.currency ?? record.currency;
    record.status = parsed.status ?? 'CONFIRMED';
    record.updateCount += 1;

    return sendJson(res, 200, {
      message: 'Transaction updated',
      txId: record.txId,
      amount: record.amount,
      currency: record.currency,
      status: record.status,
      updateCount: record.updateCount,
    });
  }

  return sendJson(res, 404, { error: 'ROUTE_NOT_FOUND' });
});

server.listen(PORT, '127.0.0.1', () => {
  console.log(`[Q2 Server] Cryptographic Replay Mock Gateway running at http://127.0.0.1:${PORT}`);
});

function shutdown() {
  server.close(() => process.exit(0));
}

process.on('SIGINT', shutdown);
process.on('SIGTERM', shutdown);
