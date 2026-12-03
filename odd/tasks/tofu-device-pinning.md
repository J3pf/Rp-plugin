# TOFU device pinning + fail-closed sealing (review findings R1-001, R1-002)

Closes the two security findings the native review raised against the direct-mode integration on
`8644bc5`. R1-003 (sealing toward a peer that cannot open the content) is already satisfied at
`5fde706` and is **not** part of this unit. Base: `b830432` (= `origin/main`).

## Specs

S1. Sealing selected then failed must **not** send. When `sealer.transform` rejects, the send is
    aborted, a latch stops the chain from silently continuing for the rest of the session, and the
    failure is visible to the user through the real error surface — not only through `onLog`.
    Source: "when sealing was SELECTED and then FAILS, the send must not happen in clear. Not a log
    line, not a downgrade."
S2. Only `sealTarget()` returning `null` — a deliberate decision — may produce plaintext. An
    exception is never a decision. Source: "The only path that produces plaintext is `sealTarget`
    returning null as a deliberate, documented decision — an exception is not a decision."
S3. Trust on first use. At pairing, persist `{deviceId, pubkey}` bound to the machine identity:
    "pin deviceId + pubkey per machine at pairing time".
S4. A device whose `pubkey` differs from its pin is rejected for sealing and surfaced as a visible
    "device key changed, re-pair required" state. Source: "Never silently accept, never fall back to
    clear, never auto-update the pin."
S5. A `deviceId` never paired is not trusted for sealing even when it advertises `enc1`, and the pin
    store must be "the same durable secret-bearing store the session already uses, not a plaintext
    file".
S6. If re-pairing cannot be implemented here, the degraded behaviour is "refuse to seal until
    re-pair", never "trust the new key". Source: "Refusing is acceptable; silently trusting is not."
S7. TOFU is a security-boundary change: it is high risk, and it is expected to want real review. If
    the candidate is too large for one lens pass, split by surface (pin store / sealing decision /
    send path) rather than shrink the requirement.

## Tasks

T15. | S1,S2 | inline | fail-closed send path in `src/extension/connection.ts` plus a wire test asserting no `prompt.open` reaches the relay for a device with an invalid-SPKI pubkey; commit: `<pending>`.
T16. | S3-S6 | writer | pin store bound to the machine identity, sealing decision consults it, unknown or changed keys refuse to seal and surface re-pair; tests for pinned / changed / unknown / re-paired; commit: `<pending>`.
T17. | S7 | inline | release-note rewrite once the guarantee changes; commit: `<pending>`.

## Log

L1 (owner intent, verbatim): "TOFU — trust on first use. The owner chose it explicitly: pin deviceId + pubkey per machine at pairing time; a changed key is rejected and requires re-pairing. That is the only way 'end to end' means anything against the relay, and it is now the spec, not a preference."

L2 (the findings this unit answers, verbatim from the review correction request):
- R1-001 (BLOCKER, `src/shared/e2e/directory.ts:19-28`): "The new device directory trusts the relay-provided welcome device list without authenticating or pinning device public keys. A malicious relay can omit the real phone and publish its own valid P-256 public key with `caps:['enc1']`; `parseDevices` accepts it, `sealTarget` selects it as the sole enc1 target, and sealing derives the content key from that attacker key."
- R1-002 (CRITICAL, `src/extension/connection.ts:724-727`): "When `sealer.transform` rejects, the new send chain catches the error, leaves `body` as the original plaintext, and calls `sendEnvelope`. … This is a fail-open confidentiality downgrade."
- R1-003 (CRITICAL) is already satisfied at `5fde706`, with a stronger condition (it counts peers dropped for lacking a key). Not touched here.

L3 (why this is not a bounded correction): the correction-plan contract accepts only a bare `correction_lines` integer with the three finding ids declared together, so no plan can express "R1-002 fixed, R1-001 carried". Submitting one would falsely claim the architectural fix, so the candidate changes legitimately and the provider moves the lineage to `scope_changed` recovery.
