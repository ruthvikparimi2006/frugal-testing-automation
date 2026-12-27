# Frugal Testing AI-Native Software Engineer Intern — Engineering Suites

Automated verification suites built with **Node.js**, **Playwright Core**, **Chrome DevTools Protocol (CDP)**, and native **HTTP / WebSocket / Crypto** APIs.

## Repository Layout

```text
.
├── Q1_Canvas_State_Drifts/       # Dynamic HTML5 Canvas + WebSocket race interception
│   ├── server.js                 # Zero-dependency RFC 6455 WebSocket + Canvas host
│   ├── public/index.html         # Pure Canvas rendering surface + balance boundary guard
│   └── q1_canvas_automation.js   # Fibonacci WebSocket jitter, rAF pixel scanner & circuit breaker
├── Q2_Crypto_Replay_API/         # Cryptographic replay & HMAC-SHA512 API chaining
│   ├── server.js                 # Local HTTP/Crypto mock gateway (nonce, timestamp, salt, replay cache)
│   └── q2_crypto_replay.js       # Chained POST -> PUT -> sub-150ms replay, tamper & alert assertions
├── Q3_Shadow_DOM_A11y/           # Closed Shadow DOM piercing & Accessibility Tree prompt
│   ├── shadow_lab.html           # Nested open + closed Shadow DOM with regenerating obfuscated class
│   ├── q3_shadow_pierce.js       # WeakMap attachShadow hook + zero-injection CDP/AXTree piercing
│   └── q3_a11y_cot_prompt.md     # OS Accessibility-Tree-only Chain-of-Thought system prompt
├── package.json
└── package-lock.json
```

## Prerequisites

- **Node.js** v20+ (tested on v24.14.1)
- **Google Chrome** installed locally (used by `playwright-core` via `channel: 'chrome'`)

## Setup & Running Tests

```bash
npm install

# Run individual suites
npm run test:q1
npm run test:q2
npm run test:q3

# Run all suites sequentially
npm run test:all
```

## What Each Suite Verifies

- **Q1 (`Q1_Canvas_State_Drifts/`):** Intercepts live WebSocket frames via `page.routeWebSocket` with a capped Fibonacci delay schedule (`min(1000 * fib(step), 8000)` ms), detects gray-to-active tile state transitions purely from RGBA pixels inside `requestAnimationFrame`, executes `Hover -> Drag 15px -> Click` inside a circuit breaker, and verifies corrupted payloads (`"1e+7"`, `"42.758912"`) against both guarded and `?boundary=disabled` negative-control modes.
- **Q2 (`Q2_Crypto_Replay_API/`):** Chains `POST` challenge headers (`X-Transaction-Id`, `X-Challenge-Nonce`, microsecond `X-Server-Timestamp`, `X-Salt-Sequence`) into a timing-safe `HMAC-SHA512` (`X-Frugal-Mac`) `PUT`, replays the exact bytes within `< 150 ms` to assert `HTTP 409`, verifies 1-byte tamper rejection (`HTTP 401`), and confirms a high-risk vulnerability alert fires against an unguarded control route.
- **Q3 (`Q3_Shadow_DOM_A11y/`):** Pierces nested open/closed Shadow DOM elements whose host class mutates (`obfuscated_v4_*`) on every reload using both a pre-load `WeakMap` `attachShadow` hook and zero-injection CDP (`DOM.getDocument({ pierce: true })` + `Accessibility.getFullAXTree()`), accompanied by an Accessibility-Tree-only CoT system prompt.
