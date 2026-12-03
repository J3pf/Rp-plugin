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
S10. **CORRECTED — there is no 500-character bound on what we seal.** The authority is
    `packages/protocol/src/push.ts:15`:
    `message: OptNullable(Type.Union([Type.String({ maxLength: 500 }), Sealed]))`.
    The cap applies to the **plaintext string branch** of the union. The `Sealed` branch has **no
    length bound**, so sealing a long message violates nothing and a "reject over 500 characters"
    path would reject traffic that is perfectly valid per the contract. **Do not add it.**
    The real assertion is the union itself: `message` must be the **`Sealed` variant**, never the plain
    `string` variant, while the rest of the body is sealed. If any path can emit `message` as a plain
    string in an otherwise sealed body, **that** is the defect worth a test and a fix.
    It must be recorded that sealing is what we do, and that the 500 cap is on the other branch — the
    earlier version of this spec had it backwards.
S11. Our body never carries `redacted: true` — fact, not inference. Relay's dispatcher builds
    `PushPromptBody & { pushId?, redacted? }` itself at `src/push/dispatcher.ts:271` for the variants
    it produces (plaintext, content-free); a machine-sealed body seals real content by definition.
    Assert the absence of `redacted: true`, never the presence of `redacted: false`.

### Why these assertions exist at all

Because the payload is sealed, **nobody in the middle enforces the field set or the length bound**.
Relay cannot see the plaintext, so it cannot validate it. That is not a gap in relay — it is the price
of end-to-end encryption — and it means **our tests are the only place these contracts can fail**. The
next person to touch `pushBodies` needs to know that before they "simplify" them.

### The real upper bound lives elsewhere (do not solve it here)

`MAX_FRAME_BYTES = 1 MiB` (`constants.ts:31`), enforced as the WebSocket `maxPayload`, with roughly a
third of inflation from base64 + JSON on a sealed payload. A near-limit sealed message can trip
`too_large` and close the connection. That is **T21**, already a follow-up on relay's side: a frame-size
question, not a 500-character question. Keep it visible; do not fix it in this unit.

### The unit, therefore

1. `sealedFor` equals the sealed target's `deviceId`.
2. The decrypted inner payload matches `PushPromptBody` with `title` / `options[].label` / `message`
   all in the **`Sealed` variant** and no plaintext field beside them.
3. The outer body is exactly `{ pushId, enc }`.

A fourth assertion and a real fix are added **if and only if** a path is found where `message` leaves as
a plain string while the rest is sealed — that would violate the union.

## Tasks (updated)

T18. | S1,S2 | inline | emit `sealedFor` with the sealed target's `deviceId`, with a test that asserts the field equals the sealed device; commit: `<pending>`.
T19. | S3,S4 | inline | confirm the redacted-shape path and redaction precedence with a test; commit: `<pending>`.

## Log

L1 (owner intent, verbatim): "The relay now routes sealed content per device via an optional `sealedFor` on `prompt.open`, because the sealed key is derived per (machine, device) pair, not per peer capability. … When you seal a prompt for one device, send `sealedFor: <deviceId>`. If you do not, nothing breaks and nothing leaks — but sealed content is NOT broadcast over the websocket; it travels only inside the per-device push body."

L2 (ordering): "`sealedFor` is a separate, small, additive change on YOUR side. Put it in the same release but its own commit, and add a test that a sealed prompt carries `sealedFor` equal to the sealed target's deviceId — since the whole point is that omitting it degrades silently, a test is the only thing that will notice."

L3 (release-note wording): the plugin's notes say the plugin declares `sealedFor`; the relay's notes say the machine must. No version references between the two releases, since neither is published yet.

## The sealing decision, one property (header of that function's story)

> seal only to a pinned, single, `enc1` peer; if sealing was selected and cannot happen, nothing is sent at all.

R1-001, R1-002 and R1-003 are one property, not three findings. Implemented by `09dbb6b` on top of
`6bce201`.

### The v1 boundary (must be pinned by a test, not assumed)

A paired **v1** phone has no `pubkey` and can therefore never be pinned. So "refuse whenever `issues` is
non-empty" would refuse to send *anything* to a legacy device - a fix that closes a downgrade by
breaking every older installation. Exact contract:

- with **only** a keyless v1 peer present, the prompt is sent **in clear**, **no pin issue is raised**,
  and the test says explicitly that this is the **documented degradation, not a downgrade**;
- a pin issue must never be able to reach a device that could not have been pinned in the first place.

### Implicit invariant made explicit

Our current safety rests on this: **`issues` fills only for devices the relay advertises WITH keys**,
so a keyless v1 peer produces no issue. That was an invariant nobody enforced; it must be asserted by
a test, because an implicit invariant is a comment.
