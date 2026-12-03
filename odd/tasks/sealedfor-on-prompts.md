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
S7. **Resolved from relay's code (main `42a7317`), not from memory — two layers, both real.**
    `packages/protocol/src/push.ts` and the `prompt.open` handler in `src/domain/prompts.ts`:

    - `{ deviceId, body }` in `prompt.open.push[]` is **our side**. Relay's handler deletes `push` from
      the broadcast `prompt.opened` before any app sees it, so the app never receives `push[]` — which
      confirms the three-shape handling from the other direction.
    - `body` must decrypt into a full **`PushPromptBody`**, because that is what the phone parses:
      `pushId?`, `promptId`, `agentId`, `agentLabel`, `machineId`, `machineName`, `machineContext`,
      `kind`, `category`, `title` (SealedText), `message` (plain ≤500 chars OR Sealed, nullable),
      `options[]` of `{ id, label: SealedText }`, `allowFreeText`, `danger?`, `redacted?`.
    - `{ pushId, enc }` is **relay's** APNs on-the-wire body, composed from ours in
      `src/push/dispatcher.ts`: `apnsBody = sealed ? { pushId, enc: sealed } : …`, then
      `wrapApnsPayload(encryptPush(d.push_key, apnsBody), kind)`. Two layers: `enc` carries the
      machine-sealed `PushPromptBody`, and the whole `apnsBody` is encrypted again to the device push
      key with `aps` attached outside.

    **What the test asserts, therefore:** the decrypted inner payload is a `PushPromptBody` with
    `title` / `options[].label` / `message` in sealed form and **no plaintext prompt fields beside
    them**; and the outer body is exactly `{ pushId, enc }`. Asserting `{ deviceId, body }` on the wire
    would assert our own input rather than what the phone receives.
S8. `sealedFor` is confirmed in relay's implementation, not inferred: relay computes it from the prompt
    and filters WebSocket delivery to `c.deviceId === sealedFor && c.enc1 === true`, using the shared
    content-free shape for every other connection. Omit `sealedFor` and `carried` is true with
    `sealedFor` null, so **no** websocket connection gets content and the prompt travels only inside
    the per-device push body — exactly the S2 degradation, now proven rather than suspected.

## Specs (continued — answered from relay main `42a7317`)

S9. `pushId` is **optional inside the inner body**, so our deliberate absence is correct. Sources:
    `packages/protocol/src/push.ts:15` declares `pushId: Type.Optional(Id)`; `common.ts:123` declares
    what the machine sends as `push: Type.Optional(Type.Array(Type.Object({ deviceId: Id, body: Sealed }),
    { maxItems: 64 }))`. Assert **absent and relay-composed**. Do not add a slot.
S10. **The machine must enforce `maxLength 500` on the plaintext `message` before sealing.** `body` is
    typed `Sealed`, so relay never validates the inner `PushPromptBody` and there is no server-side
    check to catch a violation. The only enforcer in the chain is the phone's parser, so a body that
    violates the bound fails on the device and passes every test we own unless we assert it.
    **Reject, do not truncate**: a silently shortened prompt message is a second silent failure.
S11. Our body never carries `redacted: true` — fact, not inference. Relay's dispatcher builds
    `PushPromptBody & { pushId?, redacted? }` itself at `src/push/dispatcher.ts:271` for the variants
    it produces (plaintext, content-free); a machine-sealed body seals real content by definition.
    Assert the absence of `redacted: true`, never the presence of `redacted: false`.

### Why these assertions exist at all

Because the payload is sealed, **nobody in the middle enforces the field set or the length bound**.
Relay cannot see the plaintext, so it cannot validate it. That is not a gap in relay — it is the price
of end-to-end encryption — and it means **our tests are the only place these contracts can fail**. The
next person to touch `pushBodies` needs to know that before they "simplify" them.

### The unit, therefore

1. `sealedFor` equals the sealed target's `deviceId`.
2. The decrypted inner payload matches `PushPromptBody` with `title` / `options[].label` / `message`
   sealed and **no plaintext field beside them**.
3. The outer body is exactly `{ pushId, enc }`.
4. A message over 500 characters is **rejected at our boundary**, not sealed and shipped.

## Tasks (updated)

T18. | S1,S2 | inline | emit `sealedFor` with the sealed target's `deviceId`, with a test that asserts the field equals the sealed device; commit: `<pending>`.
T19. | S3,S4 | inline | confirm the redacted-shape path and redaction precedence with a test; commit: `<pending>`.

## Log

L1 (owner intent, verbatim): "The relay now routes sealed content per device via an optional `sealedFor` on `prompt.open`, because the sealed key is derived per (machine, device) pair, not per peer capability. … When you seal a prompt for one device, send `sealedFor: <deviceId>`. If you do not, nothing breaks and nothing leaks — but sealed content is NOT broadcast over the websocket; it travels only inside the per-device push body."

L2 (ordering): "`sealedFor` is a separate, small, additive change on YOUR side. Put it in the same release but its own commit, and add a test that a sealed prompt carries `sealedFor` equal to the sealed target's deviceId — since the whole point is that omitting it degrades silently, a test is the only thing that will notice."

L3 (release-note wording): the plugin's notes say the plugin declares `sealedFor`; the relay's notes say the machine must. No version references between the two releases, since neither is published yet.
