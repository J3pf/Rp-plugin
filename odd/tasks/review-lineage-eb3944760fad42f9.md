# Parked review lineage `review-eb3944760fad42f9`

Status: **parked open, cannot progress, deliberately not invalidated.** Recorded so no future session
mistakes it for an unfinished review it should resume, reopen, or clean up.

Candidate: the enc1 sealing commit `8644bc5468090922ad078ebadc3b65a42ff4d1c9`, reviewed as
`baseRef 87f3c571b3c3b8e53bfcd9de1d8b4316b12f5c80 --committed-only`. Tier `medium`,
`original_changed_lines 1081`, `correction_budget 200`. Reviewers ran
(`opencode-go/deepseek-v4.1-flash`); the refuter ran on `opencode-go/glm-5.3-flash`.

## Why it cannot progress

The correction contract exposes exactly one submission value, `correction_lines` — a bare integer,
`minimum 1`, `maximum 200` — with all three `fix_finding_ids` declared together in the request:

```
fix_finding_ids: ["R1-001", "R1-002", "R1-003"]
correction_budget: 200
```

There is no field anywhere in the slot, the argument list, or the request shape in which "R1-002
fixed, R1-001 carried" could be expressed. Any plan submitted would therefore implicitly claim the
architectural remedy as done. R1-001 required an owner decision that arrived while this lineage was
open, and the three remedies landed **outside** the lineage as separate commits:

- R1-003 → `5fde706` (condition stronger than the finding requires: it counts peers dropped for
  lacking a usable key).
- R1-002 → `d550d50` (fail-closed send; the deliberate clear path is `sealTarget()` returning null).
- R1-001 → the TOFU pinning unit (`odd/tasks/tofu-device-pinning.md`).

Nothing is lost and nothing is claimed. A recovery was authorised by the owner for this lineage and
was **never consumed**: both attempts found the provider offering no recovery transition, and
consuming an authorisation to tidy a status line would be worse than an open lineage with a clear
reason.

## Findings, verbatim from the correction request

**R1-001 · `risk` · `src/shared/e2e/directory.ts:19-28` · BLOCKER · introduced**
> "The new device directory trusts the relay-provided welcome device list without authenticating or pinning device public keys. A malicious relay can omit the real phone and publish its own valid P-256 public key with `caps:['enc1']`; `parseDevices` accepts it, `sealTarget` selects it as the sole enc1 target, and sealing derives the content key from that attacker key. Prompts are then encrypted to the relay, which decrypts them, defeating the new end-to-end confidentiality guarantee."

**R1-002 · `risk` · `src/extension/connection.ts:724-727` · CRITICAL · introduced**
> "When `sealer.transform` rejects, the new send chain catches the error, leaves `body` as the original plaintext, and calls `sendEnvelope`. A relay can advertise an enc1 device whose pubkey passes the length check but is not valid SPKI; `deriveContentKey` then throws in `createPublicKey`, and the full prompt is sent to the relay in clear despite the enc1 device. This is a fail-open confidentiality downgrade."

**R1-003 · `risk` · `src/shared/e2e/directory.ts:46-48` · CRITICAL · introduced**
> "`sealTarget` ignores non-enc1 devices and returns the only enc1 device even when v1 devices are also present. With one enc1 phone and one v1 device, `sealPromptOpen` seals title, message, and options for the phone and `pushBodies` emits no push for the v1 device. The v1 device therefore receives content it cannot decrypt, regressing its baseline readability and contradicting the documented clear-degradation behavior for v1 devices."

## What supersedes it

A **fresh** lineage over the final release candidate once the TOFU unit lands. Not a recovery of this
one: its value was its findings, and they are recorded here. Do not resurrect it to feel complete.

## Operational lesson carried forward

One review authority may be **active** at a time. A parked lineage that provably cannot progress does
not block a new one, provided it is documented like this and names what supersedes it.

## Why the fail-closed test is written the way it is

`test/e2e-wire.test.ts` asserts `relay.all.filter(e => e.t === "prompt.open")` has length **0**, not
that an error is thrown. An error-based assertion would be satisfied by a chain that swallows the
throw while the prompt leaks — which is precisely the defect R1-002 described. Asserting the absence
of the plaintext on the wire is the only shape that proves the property, because it refuses to look
at the exception at all. **Do not "simplify" it to expect a throw: that silently reopens the leak.**
