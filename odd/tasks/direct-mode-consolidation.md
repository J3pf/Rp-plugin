# Direct-mode consolidation (`feat/modo-directo` -> `main`)

Integrate the unfinished direct-connection feature branch into `origin/main` of the Pi extension and host
daemon, then make every other local branch prove a disposition. Second in the RP integration order: this
package consumes the relay wire protocol, so its integration follows Rp-relay's `main`.
Phase 1 is discovery only; source integration starts in Phase 2.

## Specs

S1. Base the work on the remote default branch, never on the stale local one: "debemos pararnos en main o
    la rama principal remota de cada proyecto".
S2. Bring what the remote does not have yet: "traer los cambios que no tengamos en el remoto".
S3. The feature to consolidate is the direct-connection work: "actualizar y mejorar la rama de conexion mas
    directa" / "teniamos una funcionalidad en construccion pero nuestro equipo tuvo que subir ajustes y
    estas ramas de mejora y facilidad de conexion quedaron atras".
S4. Every branch whose commits are outside `origin/main` gets a proven disposition: "Scope: EVERY branch
    with commits outside origin/main must receive a proven disposition. Consolidate real product work into
    main; archive experiments with a written reason. Nothing left unclassified." Allowed values are exactly
    MERGE, SUPERSEDED, ARCHIVE. SUPERSEDED must name the main commits that already implement it; ARCHIVE
    must state what the branch was and why production must not take it.
S5. Validation gates consolidation and release: "luego de que quede validado que todo quedo correcto". The
    repository floor is `npm run typecheck && npm test` (Rp-plugin `AGENTS.md`, "Verification Before Turn
    End"), plus `git diff --exit-code -- dist` because `dist/` is committed (CI `check` job, ci.yml:19).
S6. Phase 1 is discovery only: "This phase (Phase 1) is DISCOVERY ONLY: no source edits, no commits, no
    merges, no rebases, no pushes, no tags, no branch deletions, no releases." The ODD document is "the only
    write allowed in this phase".
S7. Onboarding is explicitly excluded from this repository's phases: the app "also gets a full guided
    onboarding ... That is a LATER phase, not yours now (relay/plugin agents: not your scope at all)."
S8. Integration must not break the live install ritual: the clone is tested locally, the release is
    published, the local path is unregistered, and the package is installed from git at the tag
    (workspace `AGENTS.md` §4-§5). A local path entry in `settings.json` blocks the release from arriving.
S9. `/rp` subcommand surface changes require help text and docs: a new subcommand must appear in the
    registration description, the unknown-subcommand usage list, and `README.md` / `docs`.
S10. Wire compatibility is binding: `src/shared/protocol.ts` must stay compatible with the canonical
    schemas in `J3pf/Rp-relay` (`packages/protocol/`, `docs/PROTOCOLO.md`) and with
    `test/contract.test.ts` plus `test/fixtures/protocol/*.json`.
S11. Every claim in the reports needs its command and real output; "Do not trust my numbers below: re-derive
    them and explicitly confirm or correct each one."
S13. Pre-release reds are a product unit, not a test-relaxation unit: "file-export is not just a test red: if the
    guarded-file-export validator rejects a legitimate path on macOS, then file export is broken for real users on
    a supported platform. Treat it as a product bug with a test, not as a test to relax." The report must say
    whether the defect is macOS-only or platform-general.
S14. The SIGTERM->SIGKILL escalation must be resolved with evidence: "either the escalation is genuinely broken or
    the test's expectation encodes an environment assumption. You may fix the expectation ONLY with proof that the
    behaviour is correct; you may not delete the test or loosen it to pass."
S15. `test/rex-bridge.test.ts` stays "unverified", never "failed": it is unrunnable on this machine on both trees.
S12. Technical artifacts (code, comments, commit messages, this document) are English. User-facing plugin
    copy keeps the repository's existing Spanish convention (`src/extension/commands.ts` messages).

## Tasks

T1.  | S1      | inline  | reconcile local `main` (15 behind) to `origin/main` @ fc3c314 before any integration; commit: n/a (fast-forward only).
T2.  | S2,S3   | inline  | integrate `feat/modo-directo` (5 commits, +4252/-16) onto `origin/main`; commit: merge commit `4b7240c`.
T3.  | S3,S5   | inline  | resolve the 3 real source conflicts (`src/extension/commands.ts`, `src/extension/runtime.ts`, `src/host/main.ts`) plus `CHANGELOG.md`; regenerate `dist/`; commit: `4b7240c`.
T4.  | S4      | inline  | record MERGE/SUPERSEDED/ARCHIVE per branch with evidence; delete or archive after owner approval; commit: `<pending>` (doc only).
T5.  | S5      | inline  | `npm install && npm run typecheck && npm test` on the integrated tree; commit: none.
T6.  | S5,S8   | inline  | commit rebuilt `dist/` and prove `git diff --exit-code -- dist`; commit: `<pending>`.
T7.  | S9      | inline  | add `/rp serve` help text and doc surfaces (`SERVE_USAGE`, `--relay-path`/`--relay-command` forwarding, `README.md`, `docs/INSTALACION.md`); commit: `4b7240c`.
T8.  | S10     | inline  | prove `caps?: string[]` in `AgentHelloBody` is accepted by the relay validator and contract fixtures; no fixture changed, so no commit.
T9.  | S5,S8   | inline  | local Pi smoke test of the built clone per workspace `AGENTS.md` §4 (`pi install <clone>`, `/rp doctor`, `/rp test`), then unregister; commit: none.
T10. | S5,S8   | inline  | release `0.7.0`: bump `package.json`, `CHANGELOG.md` Unreleased -> `[0.7.0]`, tag `v0.7.0`, `gh release create`; commit: `<pending>`.
T11. | S4      | inline  | reconcile the two `modo-directo` refs (`feat/*`, `backup/*`) after the merge lands; commit: n/a.
T13. | S13     | writer  | accept an absolute path whose lexical form differs from its realpath (symlinked ancestor) in `resolveFileWithinRoots`, with a platform-independent RED test; commit: `<pending>`.
T14. | S14     | inline  | resolve W-13 with evidence and fix the real defect or prove the test's assumption wrong; commit: `<pending>`.
T12. | S11,S12 | inline  | report the verified outcome with real command output; commit: none.

## Log

L1 (owner intent, verbatim):
"Intencion: actualizar y mejorar la rama de conexion mas directa. Detalles: Tenemos 3 proyectos que juntos componen a RP y teniamos una funcionalidad en construccion pero nuestro equipo tuvo que subir ajustes y estas ramas de mejora y facilidad de conexion quedaron atras, debemos pararnos en main o la rama principal remota de cada proyecto y traer los cambios que no tengamos en el remoto pero con el plus de que luego de que quede validado que todo quedo correcto, se debe mejorar el onbording de la app, para que este lista para salir a produccion."

L2 (owner decisions, verbatim): "Scope: EVERY branch with commits outside origin/main must receive a proven disposition. Consolidate real product work into main; archive experiments with a written reason. Nothing left unclassified." / "The app also gets a full guided onboarding (welcome -> pair via v2 QR -> pick project -> first chat) plus a production checklist. That is a LATER phase, not yours now (relay/plugin agents: not your scope at all)."

L3 (Phase 1 constraints, verbatim): "This phase (Phase 1) is DISCOVERY ONLY: no source edits, no commits, no merges, no rebases, no pushes, no tags, no branch deletions, no releases. If you think you must change something, report it instead." / "Every claim needs evidence: the exact command and its real output excerpt." / "Technical artifacts (doc, commits, code) in English." / "Do not trust my numbers below: re-derive them and explicitly confirm or correct each one."

L4 (measured evidence, 2026-12-03, `git fetch --all --prune` then `git rev-list --left-right --count`):
- local `main` @ 975d408, `git status --porcelain -uall | wc -l` = 0, `git stash list | wc -l` = 0, one worktree, but `origin/main...main` = `15 0`: local main is **15 behind**, not level with origin/main. Correction to the handoff.
- `origin/main` @ fc3c314 = `chore(release): v0.6.0` line; `package.json` version at `origin/main` is `0.6.0`, tag `v0.6.0` (8fe45e9) is an ancestor.
- `feat/modo-directo` @ d1e5bc5 = `backup/modo-directo`; `origin/main...feat/modo-directo` = `66 5`; merge-base 50e3a3b (2026-10-29 07:12:24 -0500); `git diff --shortstat origin/main...feat/modo-directo` = `46 files changed, 4252 insertions(+), 16 deletions(-)`; `git cherry -v` = 5 lines all `+` (none merged by patch-id).
- `origin/feat/host-autostart` (3e6f9d9), `feat/roots-resilience` (8cafbb6), `fix/commit-dist-for-git-install` (993c026), `fix/default-roots-autodetect` (060c950), `fix/quota-piquota-resolution` (b22c9ea): `git merge-base --is-ancestor <ref> origin/main` = YES for all five (fully contained).
- `git merge-tree --write-tree --name-only origin/main feat/modo-directo` exit 1, conflicts: `CHANGELOG.md`, `dist/extension/commands.js`, `dist/extension/runtime.js`, `dist/host/main.js`, `src/extension/commands.ts`, `src/extension/runtime.ts`, `src/host/main.ts`.
- History convention: `git log --merges -3 origin/main` = 826d749 / 59315bd / 10d93bc (2026-10-15), subjects `feat(mesh): merge feat/agent-mesh into main`; 3 merge commits in the last 100, 0 PR-suffixed subjects. Feature branches land via an explicit merge commit; day-to-day work is linear.
- Delta `src/shared/protocol.ts` = `caps?: string[]` on `AgentHelloBody` only; `PROTOCOL_VERSION` stays 1; no fixture or contract-test change.

L5 (decision recorded, Phase 1): no source mutation and no repository mutation of any kind this phase besides this file; the conflict proof uses read-only `git merge-tree --write-tree`, which materializes objects but touches no worktree, branch, or index.

L6 (authority chain): questions for the owner are addressed to the orchestrator session `01a23a52-5c04`; anything resolvable from the repository is decided and recorded here instead.

L7 (Phase 2A execution, T1-T3 + T7, 2026-12-03):
- `git merge --ff-only origin/main` -> main at `fc3c314`; `git merge --no-ff feat/modo-directo`. Conflicts materialized exactly as merge-tree predicted (7 paths) plus one auto-merged `test/commands.test.ts`.
- Conflict decisions: (a) `src/extension/commands.ts` imports — kept main's `GATE_MODES` import from `./config.ts` (main moved it there; the branch still declared a local `const GATE_MODES`), kept the branch's `direct.ts`/`host-config`/`serve` imports, merged `configDir` into the existing `../shared/platform.ts` import, and kept both `GENTLE_RANGE` and `gentleRangeLabel` from `compat.ts` since main exports both. (b) `commands.ts` subcommand table — kept `PLUGIN_GIT_SOURCE` (main-only) plus the branch's `VALUE_FLAGS` and `serve` entry, dropped the branch's duplicate `GATE_MODES`. (c) `src/extension/runtime.ts` — dropped the branch's unused `node:path`/`node:child_process` imports, and merged `onWelcome` to both update the device directory and keep main's `sendSnapshot(true, w.lastSeq)` sequence argument. (d) `src/host/main.ts` — kept main's lazy `await import` convention (only the `serve` stack is imported eagerly because `parseServeArgs` validates against `TUNNEL_PROVIDERS` at module scope; `loadHostConfig` is imported lazily inside the `serve` case like every other command), kept main's inbox-cleanup helpers alongside the branch's `MainDeps`/`waitForStopSignal`/`parseServeArgs`, and merged the CLI header to list `serve | doctor | roots`. (e) `dist/*` regenerated by `npm run build`, never hand-merged.
- Extra type break caused by the merge (not a conflict): `test/perf-bridge.test.ts` built a `HostConfig` literal without the new required `serve` field -> spread `DEFAULT_HOST_CONFIG` instead of adding one field, so the next added field cannot break it again.
- T7: `/rp serve help` prints a usage block (`SERVE_USAGE`) covering `--funnel` vs `--tunnel`, `--data-dir`, `--name`/`--context`, `--relay-path`, `--relay-command`, and warns that `--tunnel none` is local-only; `--relay-path`/`--relay-command` were being parsed and silently dropped, now forwarded to `startDirectMode`. Two RED tests added first (both failed: usage never printed, overrides arrived as `null`), both GREEN after the fix. `docs/INSTALACION.md` gained a "Modo directo" section and `README.md` gained the two override lines plus `/rp serve help`.
- Verification: `npm run typecheck` clean; `npm run build` clean; `node bin/rp-host.mjs --help` exit 0 with the serve block; `npm pack --dry-run` ok (165 files); per-file suite run over 41 of 42 test files: **621 passed, 2 failed**.
- The two failures are pre-existing, proven by differential run in a throwaway `git worktree` at `origin/main` (removed afterwards): `test/file-export.test.ts` fails identically on base (`1 failed | 3 passed`, `Error: file path is outside the agent workspace` at `src/host/validate.ts:236`), and `test/host-hardening.test.ts` W-13 fails identically on base (`expected 1 to be -1`). Neither file is touched by this merge.
- `test/rex-bridge.test.ts` cannot run on this machine: each invocation gets SIGTERM'd (exit 143) before any test prints, with the default forks pool, with `--pool=threads`, and inside its own session. The same kill happens on `origin/main` in a throwaway worktree, so it is environmental and pre-existing, not caused by this merge. It is unverified locally and covered by CI's `matrix` job.

L8 (native review refusal, verbatim, 2026-12-03): `operation: review.start` | `phase: preflight` | `code: lens_context_budget_exceeded` | `mutation_outcome: not_started` | `replayability: not_replayable` — "The candidate's complete reviewer evidence exceeds the native context budget, so no review authority was created; review this change as smaller candidates that each fit under it." Lineage `review-ccae036af1198c42` exists only inside the refusal; no authority was burned. Candidate then: the merge commit's base-diff, 49 paths / 4486 changed lines. `assess` had returned `risk: high`, `reviewDue: true` (agent escalation item 3: shared wire contract with Rp-relay and Rp-app).

L9 (owner decision, Option C): "replace the merge commit with a LINEAR REBASE of the five real feature commits, then review those commits one by one … A merge commit is what collapses them into one 4486-line candidate and makes review impossible. So: drop the merge, keep the five commits." Conditions kept: `dist/` rebuilt **in each commit** so `git diff --exit-code -- dist` holds at every commit and the range stays bisectable; re-push the throwaway branch and re-run CI on the final shape; review one candidate per commit, riskiest first; if a single commit still exceeds the lens budget, report it as CI-plus-verifier only.

L10 (accepted deviation): this repo lands feature branches with explicit merge commits (`feat(mesh): merge feat/agent-mesh into main`). Dropping the merge for a linear replay **deviates from that convention**, accepted because reviewability of the highest-risk change outranks history shape and the provider prescribes per-commit candidates.

L11 (CHANGELOG language, recorded convention): Spanish, because the repo's user-facing surface is Spanish (`src/extension/commands.ts` strings, `docs/INSTALACION.md`, README, the branch entry); the English 0.6.0/0.5.x entries are the deviation. The `0.7.0` entry is Spanish and the branch text stays untouched.

L12 (file-export root cause, proven): `test/file-export.test.ts:99` passes an **absolute** path while `realCwd` comes from `resolveWithinRoots`, which returns `fs.realpathSync` output (`src/host/validate.ts:35-37`). On macOS `mkdtemp` yields `/var/folders/…` whose realpath is `/private/var/folders/…`, so the lexical `isInside(realCwd, candidate)` at `validate.ts:235` rejects a file genuinely inside the workspace. Relative paths pass because they resolve *against* `realCwd`. **Platform-general**, not macOS-only: any cwd or root behind a symlinked ancestor (`/home` → `/mnt/home`, container mounts) breaks; macOS just makes it the default for every temp path. Product impact: the phone echoes absolute paths, so export of a legitimate file fails. `resolveWithinRoots` already solved this for roots by keeping lexical and canonical forms (`validate.ts:29-41`); `resolveFileWithinRoots` never applied that pattern to the cwd.

L13 (Option C executed): merge `4b7240c` replaced by a linear replay on `integ/direct-mode-linear` off `fc3c314`. The worker agent refused `git rebase` ("safety rules prohibit"), so the parent did the surgery inline — worker cycle ended, not the unit. Commits: `c74563f` supervisor, `4f4cd94` rp-host serve, `87f3c57` /rp serve, `8644bc5` enc1 sealing, `549e42a` push-body fix, `6e1ffe7` serve command surface (T7), `a0937c4` changelog ordering. `dist/` rebuilt inside every commit; `git diff --exit-code -- dist` returned 0 after each.
- Exact shortcuts, not approximations: `src/host/main.ts` and `src/extension/runtime.ts` are each touched by exactly one branch commit, so the verified merge-tree blob was taken verbatim for that commit; `src/extension/commands.ts` was resolved by hand at its single conflicting commit.
- Two mistakes recorded so nobody repeats them: (1) the CHANGELOG union resolver had its sides inverted, placing `[Unreleased]` after main's entries — corrected by `a0937c4` rather than rewriting history, because `git reset --hard` was refused by the safety policy; (2) the T7 extraction patch was first generated in the wrong direction (`git diff 4b7240c HEAD` removes T7); the correct form is `git diff HEAD 4b7240c -- <files>`.
- **Acceptance test met**: `git diff 4b7240c HEAD -- . ':(exclude)odd/tasks/direct-mode-consolidation.md'` is empty.

L14 (landing, 2026-12-03): CI run `47046230157` on the final linear shape `b830432` = 6 jobs green, `windows (unit)` red. The Windows red is pre-existing and proven job-for-job against `main`'s own run `47036544885` (same file `test/agy-ask-question.test.ts`, same lines 404/516, same assertion `expected [] to have a length of 1`), red since v0.5.1. `origin/main` moved `fc3c314..b830432` by fast-forward — no force anywhere. Local `main` was on the discarded merge `4b7240c`; aligned the safe way after authorisation: `git branch backup/main-merge-shape 4b7240c` first, then `git branch -f main origin/main`. The abandoned shape is now a named branch, not a reflog hope.

L15 (pre-release red unit, branch `fix/export-abs-path`, pushed as `integ/red-unit`): `948916b` file-export, `76d9d83` W-13, `5fde706` sealing. CI run `47047299903` = 6 jobs green, `windows (unit)` red exactly as main. Differential on the shared `execGit` change (old vs new build, four scenarios: success, non-repo exit 128, unknown subcommand, missing binary) = **SAME on code, stdout and stderr**; no regression introduced. That differential surfaced a pre-existing second instance of the W-13 class: a **missing git binary yields `code: 1` with empty stderr on both old and new code**, so "git failed" and "git is not installed" remain indistinguishable. Kept out of this unit by owner decision, filed as follow-up.

L16 (operator error, recorded so it is not repeated): I opened the native review with the worktree detached at `8644bc5`, then **switched to `fix/export-abs-path` while the lineage was still open**. That changed the candidate tree under the authority: `initial_review_tree 712f893f…` vs `current_candidate_tree f57920d2…`, target identity no longer resolving, extra paths (`src/host/git.ts`, `src/host/validate.ts`, `test/file-export.test.ts`, `test/host-hardening.test.ts`). STATUS then returned `action: recover`, `action_disposition: scope_changed` — the provider's own selection, which must not be substituted. **Rule: park the worktree on the reviewed commit until the lineage closes.**

L17 (review state, unresolved and gated): lineage `review-eb3944760fad42f9` on `8644bc5`. Reviewers ran (`opencode-go/deepseek-v4.1-flash`; risk 4701 bytes, reliability 3866 bytes). The refuter ran on **`opencode-go/glm-5.3-flash`** — the fixed model, no 400 — and returned `correction_required`: "candidate-caused severe findings require one bounded correction". **Its findings text was never exposed**: the closure carried only `result_bytes: 2699`, and the following STATUS no longer showed the findings because the state had moved. Recorded as a harness defect (an unactionable verdict), not as an operator error, and never paraphrased. Recovery needs a separate owner authorisation covering this lineage only; not executed.

L18 (per-commit review candidates, prepared and NOT opened — every base ref is a full sha, and the worktree must be parked on the candidate before opening):

| commit | subject | base | size |
|---|---|---|---|
| `c74563f` | feat(host): supervise child processes and tunnels | `fc3c31431b32aed124917de16c8902d55a030d44` | 6 files, +898 |
| `4f4cd94` | feat(host): rp-host serve boots an embedded relay | `c74563f9e09b9d66ae1750965ee3d9c6d6488458` | 12 files, +1098/-5 |
| `87f3c57` | feat(rp): /rp serve boots direct mode | `4f4cd94e20b0a701e0d1af12fd53d385aa433248` | 14 files, +1193/-12 |
| `8644bc5` | feat(e2e): seal prompt, event and push (reviewed, closed correction_required) | `87f3c571b3c3b8e53bfcd9de1d8b4316b12f5c80` | 22 files, +1074/-7 |
| `549e42a` | fix(e2e): seal the push body without the prompt id | `8644bc5468090922ad078ebadc3b65a42ff4d1c9` | 3 files, +8/-4 |
| `6e1ffe7` | feat(rp): document and complete the serve surface (T7) | `549e42a97dbf5f8317fcf859b6fb3b98c6cce118` | 6 files, +125/-4 |

All six are far under the budget that refused the 4486-line merge candidate, which is the practical proof for Option C.

L19 (version unit, `ff4fc45`): `package.json` -> `0.7.0`; `CHANGELOG.md` `[Unreleased]` -> `[0.7.0] - 2026-12-03` with a Spanish `### Fixed` section for the three red-unit fixes, in the repo's user-facing voice; `odd/tasks/release-0.7.0.md` carries the release notes, the dependency split (`ws` high and actionable here; `@earendil-works/pi-coding-agent` and `gentle-pi` criticals belong to the Pi plugin host through `cross-spawn`, not to RP's code; `proxy-agent` moderate reachable only through the proxy chain), the human install ritual, and the `PENDIENTE` marker for the app's session capabilities, left for the orchestrator. Not tagged: the tag waits for owner authorisation and relay's corrective unit.


