const http = require('http');
const crypto = require('crypto');
const fs = require('fs');
const path = require('path');

const PORT = Number(process.env.PORT || 4101);
const PUBLIC_HTML = path.join(__dirname, 'public', 'index.html');

// --- Minimal RFC 6455 WebSocket helper (zero external dependencies) ---
const WS_GUID = '258EAFA5-E914-47DA-95CA-C5AB0DC85B11';

function createAcceptKey(clientKey) {
  return crypto
    .createHash('sha1')
    .update(clientKey + WS_GUID)
    .digest('base64');
}

function encodeWsTextFrame(payloadStr) {
  const payload = Buffer.from(payloadStr, 'utf8');
  const len = payload.length;
  let header;
  if (len < 126) {
    header = Buffer.alloc(2);
    header[0] = 0x81; // FIN + text frame
    header[1] = len;
  } else if (len < 65536) {
    header = Buffer.alloc(4);
    header[0] = 0x81;
    header[1] = 126;
    header.writeUInt16BE(len, 2);
  } else {
    header = Buffer.alloc(10);
    header[0] = 0x81;
    header[1] = 127;
    header.writeBigUInt64BE(BigInt(len), 2);
  }
  return Buffer.concat([header, payload]);
}

function decodeWsFrames(buffer) {
  const messages = [];
  let offset = 0;

  while (offset + 2 <= buffer.length) {
    const firstByte = buffer[offset];
    const secondByte = buffer[offset + 1];
    const opcode = firstByte & 0x0f;
    const isMasked = (secondByte & 0x80) !== 0;
    let payloadLen = secondByte & 0x7f;
    let headerLen = 2;

    if (payloadLen === 126) {
      if (offset + 4 > buffer.length) break;
      payloadLen = buffer.readUInt16BE(offset + 2);
      headerLen = 4;
    } else if (payloadLen === 127) {
      if (offset + 10 > buffer.length) break;
      payloadLen = Number(buffer.readBigUInt64BE(offset + 2));
      headerLen = 10;
    }

    const maskLen = isMasked ? 4 : 0;
    const totalLen = headerLen + maskLen + payloadLen;
    if (offset + totalLen > buffer.length) break;

    const payloadStart = offset + headerLen + maskLen;
    const data = Buffer.from(buffer.subarray(payloadStart, payloadStart + payloadLen));

    if (isMasked) {
      const mask = buffer.subarray(offset + headerLen, offset + headerLen + 4);
      for (let i = 0; i < data.length; i++) {
        data[i] ^= mask[i & 3];
      }
    }

    if (opcode === 0x08) {
      messages.push({ type: 'close' });
    } else if (opcode === 0x09) {
      messages.push({ type: 'ping', data });
    } else if (opcode === 0x01) {
      messages.push({ type: 'text', text: data.toString('utf8') });
    }

    offset += totalLen;
  }

  return { messages, remaining: buffer.subarray(offset) };
}

function sendWsPong(socket, payload) {
  const header = Buffer.from([0x8a, payload.length]);
  socket.write(Buffer.concat([header, payload]));
}

// --- HTTP Server ---
const server = http.createServer((req, res) => {
  const reqUrl = new URL(req.url, `http://${req.headers.host}`);

  if (reqUrl.pathname === '/health') {
    res.writeHead(200, { 'Content-Type': 'application/json' });
    res.end(JSON.stringify({ status: 'ok', service: 'q1-canvas-ws-testbed' }));
    return;
  }

  if (reqUrl.pathname === '/' || reqUrl.pathname === '/index.html') {
    const html = fs.readFileSync(PUBLIC_HTML, 'utf8');
    res.writeHead(200, { 'Content-Type': 'text/html; charset=utf-8' });
    res.end(html);
    return;
  }

  res.writeHead(404, { 'Content-Type': 'text/plain' });
  res.end('Not found');
});

// --- WebSocket Upgrade & Streaming Engine ---
const clients = new Set();

server.on('upgrade', (req, socket) => {
  const reqUrl = new URL(req.url, `http://${req.headers.host}`);
  if (reqUrl.pathname !== '/ws') {
    socket.destroy();
    return;
  }

  const clientKey = req.headers['sec-websocket-key'];
  if (!clientKey) {
    socket.destroy();
    return;
  }

  const acceptKey = createAcceptKey(clientKey);
  socket.write(
    [
      'HTTP/1.1 101 Switching Protocols',
      'Upgrade: websocket',
      'Connection: Upgrade',
      `Sec-WebSocket-Accept: ${acceptKey}`,
      '\r\n',
    ].join('\r\n')
  );

  const clientState = {
    socket,
    seq: 0,
    x: 110,
    y: 120,
    vx: 18,
    vy: 12,
    width: 120,
    height: 54,
    balanceCents: 250000,
    buffer: Buffer.alloc(0),
    active: true,
    timer: null,
  };
  clients.add(clientState);

  const sendFrame = (obj) => {
    if (!socket.destroyed && socket.writable) {
      socket.write(encodeWsTextFrame(JSON.stringify(obj)));
    }
  };

  // Frame 0: explicit LOADING gray tile state so client can detect gray -> active transition
  const pushTick = () => {
    if (!clientState.active) return;
    clientState.seq += 1;

    // Gentle deterministic drift inside 900x520 canvas bounds
    clientState.x += clientState.vx;
    clientState.y += clientState.vy;
    if (clientState.x < 70 || clientState.x > 690) clientState.vx *= -1;
    if (clientState.y < 90 || clientState.y > 380) clientState.vy *= -1;

    const status = clientState.seq <= 2 ? 'LOADING' : 'ACTIVE';
    clientState.balanceCents += status === 'ACTIVE' ? 125 : 0;

    sendFrame({
      type: 'TILE_UPDATE',
      seq: clientState.seq,
      status,
      serverTsMs: Date.now(),
      tile: {
        id: 'LEDGER_ORDER_TILE',
        x: clientState.x,
        y: clientState.y,
        w: clientState.width,
        h: clientState.height,
        label: status === 'LOADING' ? 'SYNCING...' : 'EXECUTE TX',
      },
      // Strict integer minor units expected by the client validator
      balanceCents: clientState.balanceCents,
    });
  };

  // Push initial loading frame immediately, then active frames
  pushTick();
  clientState.timer = setInterval(pushTick, 450);

  socket.on('data', (chunk) => {
    clientState.buffer = Buffer.concat([clientState.buffer, chunk]);
    const { messages, remaining } = decodeWsFrames(clientState.buffer);
    clientState.buffer = remaining;

    for (const msg of messages) {
      if (msg.type === 'close') {
        cleanup();
      } else if (msg.type === 'ping') {
        sendWsPong(socket, msg.data);
      } else if (msg.type === 'text') {
        try {
          const parsed = JSON.parse(msg.text);
          if (parsed.type === 'INTERACTION_ACK') {
            sendFrame({
              type: 'SERVER_CONFIRM',
              seq: clientState.seq,
              receivedAction: parsed.action,
              serverTsMs: Date.now(),
            });
          }
        } catch {
          // ignore malformed client ack
        }
      }
    }
  });

  const cleanup = () => {
    if (!clientState.active) return;
    clientState.active = false;
    clearInterval(clientState.timer);
    clients.delete(clientState);
    if (!socket.destroyed) socket.end();
  };

  socket.on('close', cleanup);
  socket.on('error', cleanup);
});

server.listen(PORT, '127.0.0.1', () => {
  console.log(`[Q1 Server] HTML5 Canvas + WebSocket testbed running at http://127.0.0.1:${PORT}`);
});

function shutdown() {
  for (const c of clients) {
    c.active = false;
    clearInterval(c.timer);
    c.socket.destroy();
  }
  server.close(() => process.exit(0));
}

process.on('SIGINT', shutdown);
process.on('SIGTERM', shutdown);
