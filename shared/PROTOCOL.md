# Bridge protocol v1

Android (`a`) and iPhone web app (`p`) exchange end-to-end encrypted messages through the relay.
The relay stores ciphertext, timing, sizes and Android health. It never sees message text or phone numbers.

All binary values are base64url without padding. All text is UTF-8. Timestamps are Unix milliseconds.

## Identifiers and secrets

| Name | Value | Who knows it |
|---|---|---|
| `room` | 16 random bytes | both phones, relay |
| `androidToken`, `phoneToken` | 32 random bytes each | its own phone; relay keeps only the SHA-256 |
| `key` | 32 random bytes | both phones only |

Android creates all of them, registers the room, then shows a QR code.

- Pairing code: `CB1.` + base64url(JSON `{"v":1,"u":<relay origin>,"r":<room>,"t":<phoneToken>,"k":<key>,"g":<gateway SIP user@host or "">}`)
- QR content: `<relay origin>/#pair=<pairing code>`. The fragment is never sent to a server.

## Encryption

- Directions: `a2p` (Android to iPhone) and `p2a` (iPhone to Android).
- Direction key: HKDF-SHA256(ikm = `key`, salt = UTF-8 of the `room` string, info = `call-bridge/v1/` + direction, 32 bytes).
- Cipher: AES-256-GCM, fresh random 12-byte nonce `n`, 16-byte tag appended to the ciphertext `ct`.
- Associated data: `call-bridge/v1|` + room + `|` + direction + `|` + id.
- `id`: lowercase UUID v4, chosen by the sender and reused on every retry of the same message.

A receiver drops, and still acknowledges, anything that fails to decrypt or parse, and ignores unknown `type` values.
`shared/test-vectors.json` holds values every implementation must reproduce.

## Plaintext payloads (JSON)

Android to iPhone:

| `type` | Fields |
|---|---|
| `sms` | `from`, `name` (string or null), `body`, `ts`, `sim` (slot index or null) |
| `missed` | `from` (string or null), `name`, `ts` |
| `call` | `dir` (`in` or `out`), `number` (string or null), `name`, `ts` (when it started), `duration` (whole seconds connected; 0 if an outgoing call was not answered) |
| `contacts` | `ts` (when the list was read), `part` (from 0), `parts`, `list` of `{"n":<name>,"p":[[<label>,<number>],…]}` |
| `status` | `ref` (id of the `send` message), `state`, `error` (string or null), `ts` |

A `call` is sent once, after an answered incoming call or any outgoing call ends, with `notify` false. Unanswered incoming calls are `missed`, never both.

`contacts` carries the whole contact list, split over `parts` messages with the same `ts`, with `notify` false. Android sends
it after pairing and whenever the list changes. The iPhone replaces its list once it has every part, and ignores any `ts` older
than the list it has. An empty list is one part with an empty `list`.

`status.state`: `sending`, `sent`, `delivered`, `failed`, `unknown`.

iPhone to Android:

| `type` | Fields |
|---|---|
| `send` | `to`, `body`, `sim` (slot index or null for the default), `ts` |

### Sending an SMS exactly once

Android records a `send` id as `sending` on disk **before** calling the SMS API.
A repeated id is never sent again. If Android restarts and finds an id still `sending` with no result,
it reports `unknown` and does not retry. A `send` older than 24 hours is reported `failed` with error `expired`.

## HTTP API

Authentication: `Authorization: Bearer <token>`. The token decides the caller and direction.
Errors are `{"error":"<code>"}`.

| Request | Caller | Result |
|---|---|---|
| `GET /v1/vapid` | anyone | `{"publicKey"}` |
| `POST /v1/rooms` with `X-Setup-Code`, body `{"room","androidTokenHash","phoneTokenHash"}` (lowercase hex SHA-256 of the token string) | Android | 201; 403 wrong code; 409 exists |
| `DELETE /v1/rooms/:room` | Android | 204, wipes everything |
| `POST /v1/rooms/:room/messages` body `{"id","n","ct","notify"}` | both | 200 `{"seq","duplicate"}`; 413 too large; 507 queue full |
| `GET /v1/rooms/:room/messages?after=<seq>` | both | 200 `{"messages":[{"seq","id","n","ct","at"}],"more"}`, messages addressed to the caller, oldest first, at most 100 |
| `POST /v1/rooms/:room/ack` body `{"seq"}` | both | 204, deletes messages addressed to the caller up to and including `seq` |
| `POST /v1/rooms/:room/heartbeat` body `{"calls":"ok"\|"down"\|"off","battery":0-100,"charging":bool}` | Android, every 5 minutes and on change | 204 |
| `GET /v1/rooms/:room/status` | both | 200 `{"seenAt","online","calls","battery","charging","pending"}` (nulls before the first heartbeat; `pending` counts messages waiting for Android) |
| `PUT /v1/rooms/:room/push` body `{"endpoint","keys":{"p256dh","auth"}}` | iPhone | 204 |
| `DELETE /v1/rooms/:room/push` | iPhone | 204 |
| `GET /v1/rooms/:room/ws` | both | WebSocket |

Request bodies are limited to 16 KiB and `ct` to 15,000 characters, so a message holds at most 11,234 bytes of JSON.
Unacknowledged messages are deleted after 30 days.
Acknowledge only after the message is safely on disk.

### WebSocket

Only a wake-up signal: the relay sends `{"op":"new"}` when a message for the caller is waiting, and the caller
then fetches it over HTTP. It also sends it to the iPhone when Android unpairs, so the fetch returns 404. Clients fetch once after every (re)connect. A client text frame `ping` is answered `pong`.
Android authenticates with the header. Browsers offer the subprotocols `bridge.v1` and `tok.<token>`; the relay selects `bridge.v1`.

### Push payloads

`{"t":"msg","seq","id","n","ct"}`, or `{"t":"fetch"}` when the message is too big for a push,
or `{"t":"health","state":"offline"|"calls_down"|"ok"}`.

The relay reports `offline` after 10 minutes without a heartbeat and `calls_down` after 10 minutes of `"calls":"down"`,
once per outage, then `ok` on recovery. `"calls":"off"` means the user switched bridging off and never alerts.
