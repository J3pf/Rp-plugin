# `sealedFor` on sealed prompts (relay v0.10.0 alignment)

Small additive change. Must ship in `0.7.0`, as its own commit, **after** the TOFU unit lands — both
touch `src/extension/sealing.ts`, and stacking them here would manufacture a conflict for no benefit.

## Why

The relay's successor review found that the sealed content key is derived per **(machine, device)**
pair, not per peer capability, so the relay now routes sealed content per device through an optional
`sealedFor` on `prompt.open`.

## Specs

S1. When a prompt is sealed for one device, send `sealedFor: <deviceId>` on `prompt.open`.
    Source: "When you seal a prompt for one device, send `sealedFor: <deviceId>`."
S2. Omitting it breaks nothing and leaks nothing, but sealed content stops travelling over the
    WebSocket and only the per-device push body carries it. That is a **silent degradation** — which
    is why it needs a test. Source: "You lose the app-channel delivery while push keeps working,
    which is a silent degradation you would not notice in a test." With push as the only working
    delivery path, a missing `sealedFor` degrades to "the app shows the redacted shape on the
    websocket and the real content only in the notification". That is the half-broken state a human
    notices three weeks later and a test notices immediately. This sentence is the reason the test
    exists.
S3. A sealed prompt with no per-device body for the receiver becomes the redacted shape
    (`title = agentLabel`, `message = null`, `options = []`, `redacted: true`). Handle that shape;
    a null body is not a bug.
S4. Redaction outranks sealed content — already true here, keep it true.
S5. **The sealed push body carries nothing of ours in plaintext.** Relay's sealed APNs body is exactly
    `{ pushId, enc }`, with the `aps` dictionary attached outside the encrypted body by
    `wrapApnsPayload`. So after decryption only what we sealed survives: if a field is needed
    post-decryption, it must live inside the sealed content. The `sealedFor` test must assert the
    push body carries **no plaintext fields next to the sealed content** — that is the assertion
    that would have caught relay's own leak.
S6. **The redacted shape is shared across transports.** `title = agentLabel`, `message = null`,
    `options = []`, `questions = null`, `redacted = true` for an opaque sealed prompt with no
    per-device body — the same shape on direct, FCM and APNs. Our three-shape handling (sealed body /
    content-free variant / no `push[]`) applies to push as well, not only to the websocket.
S7. Open question to settle at implementation, not to assume: our sealed `prompt.open.push` entries are
    currently documented as `{ deviceId, body }`. Relay describes its sealed push as `{ pushId, enc }`.
    Confirm from relay's `PROTOCOLO`/schema which side composes which, and do not "fix" the field names
    by guesswork — a wrong guess here is another silent degradation.

## Tasks

T18. | S1,S2 | inline | emit `sealedFor` with the sealed target's `deviceId`, with a test that asserts the field equals the sealed device; commit: `<pending>`.
T19. | S3,S4 | inline | confirm the redacted-shape path and redaction precedence with a test; commit: `<pending>`.

## Log

L1 (owner intent, verbatim): "The relay now routes sealed content per device via an optional `sealedFor` on `prompt.open`, because the sealed key is derived per (machine, device) pair, not per peer capability. … When you seal a prompt for one device, send `sealedFor: <deviceId>`. If you do not, nothing breaks and nothing leaks — but sealed content is NOT broadcast over the websocket; it travels only inside the per-device push body."

L2 (ordering): "`sealedFor` is a separate, small, additive change on YOUR side. Put it in the same release but its own commit, and add a test that a sealed prompt carries `sealedFor` equal to the sealed target's deviceId — since the whole point is that omitting it degrades silently, a test is the only thing that will notice."

L3 (release-note wording): the plugin's notes say the plugin declares `sealedFor`; the relay's notes say the machine must. No version references between the two releases, since neither is published yet.
