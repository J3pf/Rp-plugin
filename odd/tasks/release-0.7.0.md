# Release 0.7.0 — notas de la release

Estado: **preparado, sin publicar**. El tag `v0.7.0` y el `gh release create` esperan solo la autorización del
owner. El gate del relay está **cerrado**: `Rp-relay` v0.10.0 (tag `d1bb912`) ya publica lo que `/rp serve`
consume — ver L26.

## Qué entra

Modo directo completo: `rp-host serve` levanta un relay embebido detrás de un túnel supervisado y `/rp serve`
empareja esta PC contra él por loopback, pintando el QR v2 en la conversación. Cifrado extremo a extremo `enc1`
en el punto único del cable, con push sellado por dispositivo.

Tres correcciones de robustez que la integración puso al descubierto:

1. **Exportación por ruta absoluta a través de un ancestro simbólico** — era un fallo de producto, no de test:
   la app devuelve rutas absolutas, y en macOS (`/var` → `/private/var`) o detrás de cualquier raíz enlazada
   (`/home` → `/mnt/home`, montajes de contenedor) la exportación rechazaba ficheros legítimos. Platform-general.
2. **Timeout de `git` reportado como fallo normal** — un proceso muerto por señal se convertía en salida `1`,
   indistinguible de un error propio de `git`, y la escalada SIGTERM→SIGKILL era código muerto.
3. **Sellado hacia un par incapaz de abrirlo** — un peer sin `pubkey` era invisible para la decisión, no sólo
   no sellado. Ahora se sella sólo cuando el único `enc1` es además el único par anunciado.

## Dependencias — separar lo nuestro de lo del host

`npm audit` en este árbol: **11 avisos, 4 directos, 7 transitivos**.

- **Directo y accionable por nosotros**: `ws` **high** (GHSA-37g9-w4hg-h9qr, agotamiento de memoria por respuestas
  pong sin límite) — tiene `npm audit fix` disponible.
- **Directo y menor**: `proxy-agent` **moderate**, alcanzable sólo por la cadena de proxy que usa el helper HTTP
  del relay.
- **No es código de RP**: `@earendil-works/pi-coding-agent` y `gentle-pi` **critical**, ambos entran por
  `cross-spawn` en el host de plugins de Pi. No viajan en este paquete como código propio.
- Transitivos: `undici` (high), `basic-ftp`, `get-uri`, `minimatch` (moderate).

Arreglar `ws` no se hizo en esta unidad: queda como seguimiento con fecha.

## Pendiente (lo resuelve el orquestador, no este repo)

**Cerrado el 2026-12-03.** Las capacidades de sesión que `/rp serve` invoca ya existen en la versión publicada
del relay (`Rp-relay` v0.10.0, tag `d1bb912`), ancla inmutable porque los consumidores pinean el tag, no `main`:
`pair machine --json` y `pair device --json` emiten la misma forma `{ code, uri, expiresAt, relayUrl }`, con
`uri = rp://pair?u=...&c=code` también para machine (`Rp-relay/src/cli/pair.ts:40-53`), y `qr` existe
(`src/cli/qr.ts:4-16`: QR ASCII de `argv.join(" ")`, sin argumentos imprime usage y sale 1). No hay unidad
correctiva del relay que esperar.

## Verificación real de esta release

- `npm run typecheck` limpio; `npm run build` limpio; `dist/` regenerado y commiteado (`git diff --exit-code -- dist` = 0).
- CI en `b830432` (main) y en la unidad de correcciones: 6 jobs verdes en ambos. `windows (unit)` rojo en los dos,
  por el defecto preexistente de `agy ask_question`, rojo en `main` desde v0.5.1.
- `test/rex-bridge.test.ts` es **no verificado en local** (el entorno lo mata con SIGTERM en ambos árboles) y lo
  prueba el job `matrix` de CI, no esta máquina.
- `npm pack --dry-run` correcto antes del cambio de versión.

## Instalación (paso humano, nunca automatizado por el agente)

```bash
# probar el clon en local
cd ~/Projects/J3pf/Rp-plugin && npm install && npm run typecheck && npm test
pi install /Users/drift/Projects/J3pf/Rp-plugin     # sesión nueva: /rp doctor, /rp test
pi remove /Users/drift/Projects/J3pf/Rp-plugin      # desregistrar la ruta local
# publicar
git commit -am "chore(release): v0.7.0" && git tag v0.7.0 && git push origin main --tags
gh release create v0.7.0
pi install git:github.com/J3pf/Rp-plugin@v0.7.0
pi update --extensions
```

Una entrada de ruta local en `settings.json` es, para Pi, **otro paquete**: si queda ahí, la release no llega.

## R3 — the seal-failure latch (T30–T33)

Source: advisory findings R3-001, R3-002, R3-003 from native review of `d550d50`. All three are about
the latch we ship in 0.7.0.

**S30 (R3-001, the one that decides whether this release is usable).** The seal-failure latch MUST
re-arm when the device directory changes (a welcome that adds, removes or re-keys a device). A drop
that never clears means one hostile or malformed relay frame turns the plugin permanently mute for the
rest of the session. Test: latch a failure, deliver a welcome that changes the device set, then assert
a subsequent send is attempted again (sealed, or refused for the new pin reason) instead of silently
dropped.

**S31 (R3-002).** EVERY latched drop MUST surface visibly to the user, not only the first one and not
only through `onLog`. Test: two sends after one failure; assert two user-visible notifications, and
that neither is a silent no-op.

**S32 (R3-002).** The wire tests MUST wait on events, not on fixed 50/200 ms sleeps, so they cannot
pass on a fast machine and prove nothing on CI hardware. No `setTimeout` used as a synchronisation
primitive in the seal-failure tests.

**S33 (R3-003).** A SECOND send after the first failure MUST also carry no plaintext. Test: one
refused send, then a second send, asserting absence of plaintext on the wire for both — the proof that
the latch is a latch and not a one-shot.

## Release-note requirements (owner decisions, local until the release commit)

**Windows statements — both must appear in the 0.7.0 notes, in plain words.**
- The Windows unit job is broadly red across **13 files** (`agy-ask-question`, `bridge-hardening`,
  `contract`, `direct`, `e2e-identity`, `herdr-bridge`, `host-cli`, `host-hardening`, `host`,
  `media-upload`, `perf-bridge`, `perf-wire-runtime`, `serve-cli`), identical in run `47046230157`
  before this work and `47060944561` after it. It is **not** a regression from 0.7.0 and it does
  **not** gate this release. Never characterise it as "one known flaky file".
- **TOFU is verified on Linux and macOS only, not on Windows**: `e2e-identity` is in that failing
  set, and that is where the pin store lives. Partial platform coverage of a security feature is
  stated where the reader meets the pin behaviour, not in a follow-up list.
- Follow-up with its own task: whether this is Windows-specific path/environment handling or a
  runner that cannot execute the suite at all. The red job is not a reason to skip that work.

**Waiter comment for the test** (`test/e2e-wire.test.ts`, in the `sealedFor` commit):

> Poll on a condition with `setTimeout(tick, 5)`, never `setImmediate`. `setImmediate` reads as
> "faster wait" and is the opposite: it re-enters the check phase continuously and starves the poll
> phase, so the socket cannot deliver the very event the waiter is waiting for. This was misdiagnosed
> once as a production defect in the re-arm; the re-arm was correct and the poller was blocking its
> own I/O.

**S32 boundary, named not omitted:** new coverage waits on conditions; the pre-existing 50/200 ms
sleeps stay, because they pass consistently and rewriting them widens a security diff past its value.

## Log (post-review correction, 2026-12-03)

**L20 — the corrective delta was reviewed, and the gate disagreed with CI.** `main` = `ca13981`
(`5c94ff4..ca13981`, 8 files, +213/−37). Three defects from the delta review of `5c94ff4`:
R1-001 (a failed first-use pin write failed **open**: no devices, no issues, caps still `enc1`,
plaintext on the wire, and a notice claiming the opposite) and R4-002 (the S30 re-arm cleared the
latch **before** the directory was recomputed, so a keyless welcome restored clear sending) are both
**real and fixed**; R3-001 (`/rp device trust|re-pair` never executes) is **disproved** — `const sub =
tokens.shift()` at `commands.ts:71` already consumed `device`, and two user-shaped tests pass on the
unfixed tree and stay as the guard.

**L21 — the wire test for the re-arm was REWRITTEN, not relaxed.** It now proves mismatch → keyless
welcome does not clear → wire empty → pinned key returns → re-arm → sealed retry. The old assertion
(a changed-key welcome re-arms) encoded precisely the downgrade R4-002 found. Reverting it re-opens
the downgrade.

**L22 — a test that has only ever been run warm is not a passing test.** L29 established that a
small-set green is not evidence; this adds the warm tree. The cold-clone gate failed where CI was
green: `test/e2e-wire.test.ts > re-arms only when a pinned enc1 peer is available again` times out
(3015 ms) inside the full suite in a fresh clone while passing as a file in a warm worktree, and
passing in CI's full suite. Order- or load-dependence, not a wrong waiter in isolation. **No tag.**
The gate is the only place this distinction gets made, and it earned its cost by disagreeing.

**L23 — `rex-bridge` was excluded from the gate, not characterised — a gap.** Symptom: SIGTERM
(exit 143) in the warm worktree. Never run on both trees, so its "identical before and after" test
does not exist. Written as a gap, not as "environmental".

**L24 — T27 precondition, applied and recorded.** Never run a workspace-projected review while the
checkout is parked: `baseRef` + `committedOnly` take the base from the range and the candidate from
the worktree HEAD, and a parked checkout silently produces an **inverted** diff (`review-15e42774…`
returned twelve CRITICALs that were true statements about the pre-fix code). Verify `HEAD` equals the
intended candidate before inspect, every time.

**L25 — lineage labels.** `review-15e42774526374d2` void by inverted projection (tree evidence first,
not the finding count). `review-94f49d488834ccae` **superseded-by-correction**, output: R1-001 and
R4-002, the only two real findings a review produced tonight. `review-09382ae7224eeb2d` open and
unspent on the delta `5c94ff4..ca13981`.

**Next session, in order:** (1) one line of instrumentation on that test **with ordering context**
(which conditions never fires, and which tests preceded it in the file) — diagnosis only; (2) run
`rex-bridge` on both trees and characterise or abandon it explicitly; (3) fix what (1) names with RED
observed in a **cold clone**, never a warm worktree; (4) then the delta lineage.

## Log (P2, 2026-12-03)

**L26 — the relay gate is closed, and one assumption behind it was wrong.** `Rp-relay` v0.10.0 (tag
`d1bb912`) already ships what `/rp serve` calls: `pair machine --json` and `pair device --json` return the
same `{ code, uri, expiresAt, relayUrl }`, with `uri = rp://pair?u=...&c=code` for machine too
(`src/cli/pair.ts:40-53`), and `qr` exists (`src/cli/qr.ts:4-16`). The header above said the tag waited on a
relay corrective unit that no longer has anything to correct. **Second, corrected:** `caps` lives only in
`app.hello`; `AgentHello` does not declare it (`packages/protocol/src/agent.ts:20`) and the relay does not
read it there. The agent learns caps from `AgentWelcome.caps` and per device from `devices[].caps`. A
`caps?: string[]` on `AgentHelloBody` is dead code the server ignores while the client believes it sent
something — named here as a candidate unit, not touched in this one.

**L27 — `rex-bridge` is characterized, and it was never harness noise: it was RP killing its own process
group.** Method: a per-file sweep of all 44 test files in a cold clone (`/tmp/rp-cold-d616c8c`, checkout
`d616c8c`), each file in its own session so a process-group signal cannot escape. Result: 43 files pass and
exactly one dies — `test/rex-bridge.test.ts`, exit `-15` (SIGTERM) at 1.3s, before any test reports.
`test/e2e-wire.test.ts` alone is green (4 tests, 465ms). Bisect: the describe `RexAdapter CLI operations &
event subscription`, then the test `subscribes to rex events NDJSON and survives immediate teardown on
missing binary (async ENOENT)`. A `ChildProcess.prototype.kill` trace written with `appendFileSync` (console
output is lost when the group dies) pinned the caller: `src/host/bridge/rex-adapter.ts:770`,
`sig=SIGTERM pid=undefined handle=true`, immediately followed by `SIGTERM RECEIVED` in the runner process.
Mechanism: a spawn whose ENOENT has not been delivered yet still holds a pid-less libuv handle, so the signal
goes to **process group 0** — the caller's own group. A probe outside vitest (after the async ENOENT had been
delivered) showed `kill('SIGTERM')` returning `false` and nothing dying, which is why this only bites the
synchronous-teardown path. Deterministic across both trees and all three pools: default, `--pool=threads`,
`--pool=forks` → `-15` in 6 of 6 runs. This is why the full suite died at 1-15s in a cold clone and why a
warm single file looked green: the runner was the victim, not the harness. Correcting L23: it is not a gap in
characterization, it is a product defect with a one-line cause.

**L28 — the fix is a pid guard, and the RED was taken in a cold clone.** `rex-adapter.ts` now signals the
events child only when it has a positive pid (`RexEventsChild` gained the optional `pid` the real
`ChildProcess` always had). Two existing fakes asserted `killed === true` while modelling an unborn child —
they were asserting the defect — so both now carry a pid, which is what a started process has. RED: in a
cold clone of `536d563` (`/tmp/rp-cold-p3`) with only the new test copied in, `expected true to be false`.
GREEN: `test/rex-bridge.test.ts` exits 0 with 18 tests, where the same command on the unfixed trees exited
`-15` in 6 of 6 pool/tree combinations. The new test is deterministic precisely because it asserts the
*absence* of the signal instead of reproducing the group kill.

**L29 — the cold-clone gate is green, and the 3015 ms red does not reproduce.** `/tmp/rp-cold-e0eb504`
(checkout `e0eb504`, fresh `npm install`): **41 files passed, 3 skipped (44); 667 tests passed, 19 skipped
(686); 13.58s; exit 0.** Before the pid guard the same command died by SIGTERM in seconds. What this does
**not** prove: that the group kill caused the recorded 3015 ms re-arm timeout — a kill at 1.3s cannot produce
a 3015 ms wait, so the sequence differs and the attribution stays open. What it does mean: that red is not
reproducible on this commit, and P1's line (536d563) stays in the test so the next occurrence names its own
condition and order instead of "waitFor timed out". Cold clone, not a warm worktree, in both directions.

## Log (P4, 2026-12-03)

**L30 — external verification of the pid guard (not re-run here).** The orchestrator reverted only the guard
in a cold clone of `e0eb504` (`git checkout 536d563 -- src/host/bridge/rex-adapter.ts`) while keeping the test
helpers with pids, and `npx vitest run test/rex-bridge.test.ts` did not fail an assertion: it killed the
process group and took the orchestrator's own shell with it, exit 143, log stopping at `RUN v5.0.5`. The guard
is load-bearing and the mechanism named in L27 is the right one. Recorded as external evidence; not repeated.

**L31 — P4: the wire test waited on a frame, and a frame is not the state.** In a full cold-clone run the
first wire test failed `1 failed / 666 passed` with `TypeError: Cannot read properties of undefined (reading
'deviceId')` at the `push[0].deviceId` assertion, intermittently: three isolated runs of the same file were
green (the orchestrator's evidence), so it is an ordering race between test files, not a broken test.
Cause, read in the test and then in the client: it waited for `agent.hello` to leave, which says nothing about
the device directory, and `Connection.send` runs `sealer.transform` **at call time**, not at flush. A send
issued before the welcome is therefore sealed against an empty directory, `sealTarget([])` returns null, the
documented clear path is taken, `prompt.open` goes out with no `push[]`, and the assertion reads `deviceId`
off `undefined`.

**RED was deterministic, not luck.** Setting `relay.autoWelcome = false`, sending, and delivering the welcome
afterwards reproduces the exact reported `TypeError` at the same line every time, in a warm worktree. That is
how the second scenario below is pinned.

**The fix waits on the condition that actually enables sealing.** The test now holds the welcome, asserts the
precondition is genuinely **absent** while only the frame exists (`sealer.target()` is null), delivers the
welcome, waits for `sealer.target()?.deviceId === "dev-1"`, and asserts the directory explicitly, naming
`devices=` and `issues=` in the failure message instead of dying in a mute TypeError. A second test pins the
race deterministically: a send that precedes the welcome carries no `push` and no `sealedFor` (today's clear
path), and the next send after the directory settles is sealed to `dev-1`. `test/e2e-wire.test.ts` is now 5
tests, run 5 times consecutively: **5/5 green, exit 0, five of five**.

**Named, not decided — a product question.** With a pin configured, a send issued before the welcome leaves in
**clear** even though a peer is announced a moment later. Nothing is broken relative to the documented v1
boundary (`sealTarget` returns null until a peer is announced), but "pinned session refuses until the directory
settles" is a different promise and belongs to the owner. The second test is the one to flip if that is the
decision.

## Log (P5, 2026-12-03)

**L32 — sealing moved to when the directory can answer, under a bound, with the v1 clear path intact.**
Owner decision, taken from the branch L31 left open: a send issued before the welcome now WAITS for the
directory and leaves sealed, instead of going out in clear during the connection window.

What moved: `Connection.send` no longer transforms a body while the connection is unwelcomed. It enqueues the
**raw** body and `flush()` seals it, in call order, once the welcome has populated the directory. This also
fixes a second defect the same probe exposed: the old seal chain was a microtask, so a send issued just before
the welcome could be enqueued *after* the welcome's flush and then sit in the queue forever.

The bound, named: `directoryWaitMs` (default 3000 ms). Waiting is armed when the send is queued, not when a
welcome finally flushes it, so a welcome that never arrives still ends in a visible failure. At the bound the
queue does not resolve the wait by sending clear and does not go mute: it latches a sealing failure, logs the
drop, calls `onSealFailure` naming the wait and the number of sends, and every later send reports the latch.

"When waiting helps" is enforced by one predicate, `Sealer.awaitDirectory()`: a pin exists, no issue is
latched, and the directory has announced **nothing at all**. Keyless v1 (no pin, no announced device) returns
false and keeps the clear path exactly as before; an announced-but-unusable peer is settled, so it takes the
existing abort path - the two things L31 warned not to confuse stay distinct.

RED before GREEN, deterministically, with `relay.autoWelcome = false`: the inverted test failed on the clear
send it used to assert, the keyless test could not see a send at all, and the bound test saw a clear envelope
where it now expects a visible failure. `test/e2e-wire.test.ts` is 7 tests and ran 5/5 green five times.

## Log (P5 rejected, corrected, 2026-12-04)

**L33 — the orchestrator rejected P5 with three findings; the gate then found a fourth, and it was the worst.**
Rejected at `7528fcb`: (1) a deterministic regression in `runtime.test.ts` (the initial `agent.snapshot.seq`
became 2 instead of 0, because every sealed send went through the async drain and lost a tick); (2) the bound
was anchored to "a send was queued", so an **offline** prompt burned its 3 s and was discarded although the
connection would have arrived — the outbox case the queue exists for; (3) my own bound test raced the wall
clock and failed 2 of 5 under load.

**What changed.** Sends take a fast path when the connection is up and there is nothing to wait for (same
timing as before the flush rework), and that path **awaits the drain in flight** instead of racing it, so a
queued send is never overtaken. The bound is anchored to "a welcome can still arrive": armed when a transport
opens with pending sends, suspended when it closes, and a drain with no bound running defers rather than
failing. Both bound tests drive their own timer with `vi.useFakeTimers` (`setTimeout`/`clearTimeout`/`Date`)
and `advanceTimersByTimeAsync`, so a starved worker cannot turn them red. `MAX_FRAME_BYTES` is enforced again
for queued sealed sends through one `transmit()` shared by both paths, and the drain verifies `queue[0]`
identity after awaiting a transform instead of shifting whatever is at the head.

**L34 — the fourth finding: the full suite hung for thirty minutes, and that was a synchronous infinite loop.**
`transmit` re-queued an item the transport refused and the drain took it straight back as the new head,
spinning without yielding the event loop — which is why vitest's 15 s `testTimeout` never fired and the
process had to be killed. `transmit` now reports whether it handed off, and a refused hand-off stops the drain.
This is why a cold-clone suite result is not a formality: `562ea5e` passed 5 × 10 and 5 × 47 on two files and
still hung the suite once.

**Gate on `d3d6407` (cold clone, `/tmp/rp-cold-d3d6407`).** `typecheck` 0. Full suite twice: 41 files passed /
3 skipped, **673 passed / 19 skipped**, 12,71 s and 11,36 s, exit 0 both times. `e2e-wire` 5/5 green five times
(10 tests each); `runtime` 5/5 green five times (47 tests each) — all ten runs inside the cold clone.

**Still open, and it is authority, not code.** `review-9ac111fa457e1a57` remains stopped (`escalated`) after its
targeted validator rejected the earlier correction. `assess` on this range says medium / `reviewDue: false`, and
a fresh lineage over the successor of a stopped one would route around the stop rather than review it. The
release still waits on the owner's tag decision and on that review decision.

**L35 — authority answered, and the answer is "leave it stopped".** No new lineage, no maintainer repair path, no
successor lineage over a stopped one. `assess` says medium with `reviewDue: false`, so no review is due, and a
fresh START over the successor of `review-9ac111fa457e1a57` would be routing around the stop rather than
reviewing. The lineage stays stopped **with its reason recorded** here; resuming it later is the owner's decision
with the binding the stop itself prints. The `v0.7.0` tag remains the owner's decision too.

The lesson worth carrying out of this unit is not the fix: it is that `562ea5e` passed 5 × 10 and 5 × 47 on two
files and still hung the whole suite once. A per-file green is not a suite green, and a synchronous loop that
freezes the event loop is invisible to `testTimeout` — the run has to be bounded from outside, and a hang must be
counted as a defect, never as slowness.

## Notas de release 0.7.0 — borrador, dos autorías (2026-12-04)

Sin publicar. El tag espera a que el relay publique `v0.11.0`: los commits de la otra línea implementan RPCs
nuevos del relay, y etiquetar antes dejaría un plugin que habla un protocolo que el relay publicado no sirve.

### Lo nuestro (verificado en este documento)

- **Un fallo que mataba el grupo de procesos.** Cuando `rex` no estaba instalado y el adaptador se desmontaba
  antes de que llegara el `ENOENT`, la señal iba al grupo 0 — el del propio llamante — y se llevaba por delante
  el proceso que fuera: la suite primero, la terminal después. Ahora solo se señala un proceso que existe.
  (L27, L28; verificación externa en L30.)
- **Una carrera entre «ya vi el frame» y «el estado está asentado».** El test de sellado esperaba a que saliera
  `agent.hello`, que no dice nada del directorio de dispositivos. En una suite cargada eso terminaba en un
  `TypeError` mudo leyendo `deviceId` de `undefined`. (L31; reproducción determinista incluida.)
- **Sellado cuando el directorio puede responder, no cuando se llama.** Un envío emitido antes del welcome
  esperaba al directorio y salía sellado, con un plazo acotado: al agotarse, falla en voz alta y nunca resuelve
  la espera mandando en claro. (L32.)
- **El plazo sobrevive al estar sin conexión.** Antes se consumía mientras no había transporte y descartaba el
  envío que la cola existía para servir; ahora se arma cuando puede llegar un welcome y se suspende al cerrarse
  la conexión. (L33.)
- **Un bucle que congelaba el event loop.** Un envío rechazado por el transporte se reencolaba y el drenaje lo
  tomaba como nueva cabeza, girando sin ceder: la suite colgó treinta minutos y ningún `testTimeout` podía
  cortarlo. (L34.)

### Lo suyo (doce commits de otra autoría; se enuncian como ellos los describen, no verificados aquí)

- Aislamiento de agentes en worktrees de git dentro de las raíces permitidas.
- Listado de ficheros con filtro de secretos y previsualización de texto segura.
- Instantánea e input de terminal en vivo, con guardas.
- Túnel HTTP de previsualización de dev-server atado a loopback.
- Tope de secretos en cwd, directorios techo de git y objetivos gestionados de terminal herdr/rex.
- Rollback de worktrees y plazos/cookies del túnel endurecidos; mapeo de teclas de rex.
- Respuestas de previsualización grandes en trozos de 512 KiB hasta 10 MiB.
- Cortocircuito de `etag`/unchanged en `host.term.snapshot`.
- Limpieza segura de `.rp-worktrees` en `host.worktree.remove`.
- Fin del bucle de reconexión de agentes archivados, throttle de subidas con 429 y keepalive que ya no cae con
  actividad solo saliente.

### Qué no promete

- **Windows no está verde y no lo va a estar en esta release**: el job `windows (unit)` está rojo en trece
  ficheros, igual antes y después de este trabajo. No es una regresión de 0.7.0 y no es «un fichero flaky».
- **TOFU está verificado en Linux y macOS, no en Windows**: `e2e-identity` está en ese conjunto rojo, y ahí vive
  el almacén de pines. Es cobertura parcial de una función de seguridad, y se dice donde el lector la encuentra.
- La versión de esta máquina de Pi no se toca desde aquí: instalar el plugin es paso humano.
