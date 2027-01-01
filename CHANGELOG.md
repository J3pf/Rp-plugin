# Changelog

All notable changes to `@j3pf/pi-rp` will be documented in this file.

The format is based on [Keep a Changelog](https://keepachangelog.com/en/1.1.0/),
and this project adheres to [Semantic Versioning](https://semver.org/spec/v2.0.0.html).

## [0.12.1] - 2027-01-01

Correcciones de seguimiento de transcripciones y cambio de conversación en `rp-host`.

### Fixed
- **Conversaciones AGY promovidas desde subagentes (`agy-paths.ts`, `herdr-bridge.ts`)**: preserva el `sessionId` explícito cuando un panel de terminal ejecuta `agy --conversation <id>`, detecta y memoriza conversaciones que reciben `USER_INPUT` interactivo (ventana de `512 KiB`) para no desviarlas de vuelta a la conversación padre anterior, y enruta hooks `Stop` / aprobaciones de gate a la sesión activa más cercana en la cadena de ancestros.
- **Desajuste de transcript AGY y rotación de `epoch` (`herdr-bridge.ts`)**: `isTranscriptReaderMismatched()` ahora valida también la ruta resuelta de AGY, y `syncTranscriptReader()` rota `epoch`, reinicia `seq` y re-anuncia `agent.hello` al cambiar de archivo de transcript en el mismo panel para evitar mezclar historial previo.
- **Invalidación de caché de sesiones Claude sin `sessionId` (`external-metadata.ts`)**: `findClaudeProjectJsonl()` verifica `dirMtimeMs` de la carpeta del proyecto para detectar inmediatamente archivos `.jsonl` nuevos creados tras `/clear` o `/new`.

## [0.12.0] - 2026-12-29

Integración completa de **AGY v1.6.4+** (backend `acp` opt-in, catálogo/artefactos Brain, hooks con firma HMAC `overwrite` y telemetría `agy-statusline`/`piquota`), **Gentle Shell v0.1.39+** (`hello` v1 stdio con `hold` acotado por TTL, `restart_if_idle` y **Perfiles v2**), paginadores stateless de historial pre-compactación (`agent.history.earlier`), `PromptContext` sellado E2E y endurecimiento completo **4R**.

### Added
- **AGY v1.6.4+ (`agy-acp`, `agy-catalog`, `agy-statusline`, `gate.agyTools`)**:
  - Backend JSON-RPC 2.0 `agy acp` opt-in y `AgyServerClient` (`ConversationService`) con separación de `thinking`/`text`, `OSC 9;4` y ventana de flush al cierre.
  - RPCs `host.agy_catalog` y `host.agy_artifacts` (exportación confinada de artefactos Brain), flags de lanzamiento validados, control plane AGY en `BridgedAgentSession`, compuerta HMAC con texto `overwrite` editable, hooks `Stop`/`SessionStart`, `update_steps` todos, eventos `"error"`, `schedule` y telemetría `agy-statusline` + `piquota`.
- **Historial pre-compactación (`agent.history.earlier`)**: paginadores stateless con cursores anclados por desplazamiento de byte (`off:<byte>:<eid>`) para AGY, Claude JSONL (preservando bloques hermanos en cortes a mitad de línea) y Codex, soportando transcripciones > 8 MiB.
- **Gentle Shell v0.1.39+ y Perfiles v2**: handshake `hello` v1 sobre stdio en `gentle-shell-server`, sesiones `hold` acotadas por TTL, reutilización de sesión en `restart_if_idle`, `undo`/`details`/`close_asleep`, y puente `desktop-rpc/v1` para `get_profile_editor`/`save_profile` (removiendo `confirmation`).
- **E2E `PromptContext`**: sellado `enc1` para todos los campos de `PromptContext` y endurecimiento de `SessionSealingController`.

### Fixed & Hardened (4R Audit)
- **Seguridad y E2E**: cierre de fugas/bypasses de sellado, normalización léxica estricta en `assertAgyArtifactWorkspaceInRoots`, saneamiento de entorno/E2E en Direct Mode, `git_discard`, orden FIFO en `Connection.send()` tras reconexión durante `sealer.transform`, y liberación de `AgentMediaUploader` en `Runtime` y `BridgedAgentSession`.
- **Transcripciones, Host y Teardown**: corrección del paginador inverso > 256 KiB con offsets UTF-8 sobre `Buffer` crudo y seguimiento de inodo; endurecimiento de holds/raíces en `gentle-shell-server`, pipes/snapshots/redacción en `agy-acp`, teardown de `herdr-bridge` y reaping del supervisor/shutdown.
- **Contrato y CI**: validación completa de fixtures del relay, SHAs fijados en CI y verificación `dist:check` de artefactos compilados.

## [0.11.1] - 2026-12-23

Resiliencia ante caídas de multiplexores, visibilidad en tiempo real de compactaciones de contexto y seguimiento preciso de subagentes activos en sesiones puenteadas.

### Added
- **Estado y eventos de compactación para sesiones puenteadas**: `agy-transcript.ts` (checkpoints `CHECKPOINT` con resumen de tokens y caída de uso de contexto), `claude-transcript.ts` (`compact_boundary` / `isCompactSummary`), `codex-transcript.ts` (`context_compacted` / `compacted`) y `herdr-bridge.ts` emiten estado `"compacting"` al disparar `/compact` y muestran el resultado al completarse.

### Fixed
- **Aislamiento de fallos por adaptador en el multiplexer (`herdr-bridge.ts`, `multiplexer.ts`, `rex-adapter.ts`)**: contabiliza fallos consecutivos por adaptador para desconectar limpiamente (`session.stop()`, sin enviar `agent.closed`) las sesiones de un backend caído (p. ej. `herdr`) tras 3 fallos consecutivos, incluso cuando otro adaptador hermano sigue sano, y registra errores de entrega en `deliverPrompt`.
- **Estado `working` durante subagentes activos y poda de subagentes huérfanos**: `HerdrBridge.effectiveStatus()` mantiene la sesión en estado `"working"` mientras haya tareas en segundo plano o subagentes en ejecución (reportando `"Subagente: <etiqueta>"` / `"N subagentes activos"` en `activeTask`), y `pruneStaleSubagents()` limpia subagentes inactivos tras 10 minutos sin actividad en AGY y Claude.

## [0.11.0] - 2026-12-17

Integración completa de **Gentle Shell v0.1.37**, actualización del `@j3pf/piquota v0.17.0` embebido, exportación confinada de artefactos raster de AGY y endurecimiento de seguridad auditado.

### Added
- **Puente `gentle-shell-server stdio` (`src/host/gentle-shell-server.ts`)**: soporte para `host.gentle_sessions` (`list`, `wake`, `hibernate`, `close`) y `host.gentle_bots` (Private Bots, asignaciones, respuestas y agenda diaria) con confinamiento `resolveWithinRoots`, validación 16-hex, listeners `EPIPE` en `stdin`/`stdout`/`stderr`, escalación `SIGKILL` y degradación limpia (`available: false`).
- **Puente `desktop-rpc/v1` y `modelRegistry` (`src/extension/desktop-rpc.ts`, `src/extension/gentle-control.ts`)**: `list_jobs`, `get_job_output`, `cancel_job`, `get_changes`, `get_change_diff`, `get_subagent_thread`, `get_background_subagents`, `set_background_subagents`, `get_update_status`, `desktopRpcAvailable` en `get_state`, y `list_models`/`set_model` con precios; protegido por verificación `pi.getCommands()` antes de `/gentle:desktop` y `isBlockedSecretPath` en cambios/diffs.
- **`continueLast` en `host.spawn`**: `buildLauncherCommand` añade `--continue` (Pi, `gentle-shell`, Claude Code) o `resume --last` (Codex) sin interpolar entrada de usuario.
- **`@j3pf/piquota v0.17.0` embebido**: telemetría tipada completa (sparklines, burn rate, ritmo/pace, gasto, `resetCredits`, provenance y recomendación de lanzador).
- **Exportación confinada de imágenes AGY**: `host.file_export` admite artefactos raster de brain/AGY bajo verificación estricta de rutas, symlinks y guard UNC.

### Fixed
- Preserva el presupuesto de `gentle_ui` (64 KiB) en `tool_execution_update` para desbloquear revisiones `wait: true`.

## [0.10.1] - 2026-12-16

Ejecución determinista del `@j3pf/piquota v0.16.0` embebido y distribución autocontenida en el tarball del release sin requerir `git`.

### Changed
- **Prioridad determinista en `QuotaCollector`**: cuando `quotaCommand` usa el comando por defecto `piquota`, `rp-host` ahora ejecuta primero el `@j3pf/piquota` embebido de `Rp-plugin` antes que `PI_CODING_AGENT_DIR`, directorios de agente o cualquier versión antigua instalada globalmente en `PATH`. El `PATH` queda como fallback y los comandos con ruta explícita se respetan sin modificaciones.
- **`@j3pf/piquota` empaquetado con `bundleDependencies`**: el tarball de release (`j3pf-pi-rp-0.10.1.tgz`) incluye `@j3pf/piquota v0.16.0` directamente, permitiendo instalar el paquete sin depender de `git` ni de instalaciones globales previas.

## [0.10.0] - 2026-12-16

Aislamiento de pines E2E por dispositivo, proyección multi-dispositivo `sealedViews`, diagnóstico visible de fallos de descifrado y actualización a `@j3pf/piquota v0.16.0`.

### Added
- **Aislamiento de pines E2E por dispositivo y `sealedViews`**: un dispositivo desconocido, sin clave o reinstalado ya no bloquea a los dispositivos pineados válidos; `prompt.open` emite `sealedViews[]` + `push[]` con cabecera redactada (cero texto plano en el cable) y el tráfico entrante (`user.message`, `prompt.answer` incluidos `confirmed`/`optionIds` y `agent.control`) se valida por `deviceId` confiable.
- **Negociación explícita y errores visibles**: `agent.hello` emite `caps: []` explícito cuando `e2e: false` y `["enc1"]` cuando está activo; los fallos de descifrado responden `user.message.ack` con `error: "e2e_unseal_failed"`.
- **`@j3pf/piquota v0.16.0` integrado**: comando por defecto `piquota --json --incidents` con `fetch.lock` single-flight, ventanas secundarias por modelo y mapeo de proyección de ritmo (`pace` déficit), frescura de caché (`staleAgeSec`) e incidentes de proveedores (`providerIncident`).

### Fixed
- **Cierre de latch y rendimiento en ruta crítica (`Connection`)**: `tryRecoverSealFailure()` exige cambio real de `targetSig` para desbloquear `sealFailure`, evita recargas síncronas de `machine.key` / invalidación de caché ECDH en el streaming de `agent.event` y en mensajes sanos, preserva `openPrompts` sellados al reconectar y descarta `prompt.answer` de peers no confiables sin cerrar el prompt para peers válidos.

## [0.9.1] - 2026-12-16

Deshabilita el cifrado E2E (`enc1`) por defecto de forma persistente mientras se revisa el flujo extremo a extremo.

### Changed
- **`RpConfig.e2e` desactivado por defecto (`e2e: false`)**: `DEFAULT_CONFIG.e2e` inicia en `false`, se normaliza en `config.json` y admite override temporal por entorno con `RP_E2E=1|0|true|false` sin sobrescribir disco.
- **Sesiones nativas y puenteadas**: `Runtime.buildSealer()` y `BridgedAgentSession.buildSealer()` omiten `machine.key` y `caps: ["enc1"]` cuando `e2e` está desactivado, permitiendo tráfico en claro incluso si existen pines previos en disco.
- **Comandos `/rp` y Modo Directo**: añadido `/rp e2e [on|off]` para alternar de forma persistente y reiniciar el `Runtime` activo; `/rp pair` y `/rp serve` (`startDirectMode` / `buildPairUri`) omiten `pubkey` y `f=` cuando `e2e` es `false`; `/rp status` muestra `E2E: sí|no`; `/rp device re-pair` informa cuando E2E está deshabilitado.

## [0.8.1] - 2026-12-11

Endurecimiento de seguridad, E2E (`enc1`), bridges externos (AGY/Claude) y portabilidad completa en Windows (CI 7/7 en verde).

### Fixed
- **Endurecimiento 4R y Judgment Day (E2E, Modo Directo y host)**:
  - Emisión de `prompt.ack` (`accepted: false`) cuando falla el descifrado entrante de `prompt.answer`, corrección del ciclo de vida de recarga y recuperación de sellado en escenarios multi-dispositivo.
  - Confinamiento centralizado de rutas (`src/shared/path-guard.ts`), extracción y validación de emparejamiento (`src/extension/pair.ts`), y resiliencia de ciclo de vida en `rp-host` y Modo Directo (suite de regresión en `test/4r-hardening.test.ts`).
- **Hooks auto-detect y subagentes de Antigravity (AGY)**:
  - `agy-hooks.ts` y `claude-hooks.ts` detectan `--dangerously-skip-permissions`, `--yolo` y `permission_mode: "bypassPermissions"` cuando `gate.mode === "auto-detect"`, evitando bloquear agentes que corren sin aprobaciones interactivas.
  - `agy-paths.ts` (`resolveAgyParentConversationId` / `resolveAgyRootConversationId`) y `herdr-bridge.ts` resuelven UUIDs de subagentes de AGY de vuelta a la conversación raíz para no reemplazar el chat padre ni marcarlo falsamente como detenido.
- **Portabilidad Windows y rutas cortas 8.3 (`RUNNER~1`)**:
  - `realpathNative()` (`fs.realpathSync.native`) en `src/shared/path-guard.ts` y consumidores del host (`git.ts`, `validate.ts`, `media-upload.ts`, `agy-normalize.ts`, `external-metadata.ts`, `attachments.ts`, `service.ts`) para expandir nombres cortos 8.3 y evitar falsos rechazos de confinamiento frente a `git rev-parse --show-toplevel`.
  - `resolveServeSettings` usa `path.posix` / `path.win32` según plataforma y la suite unitaria completa (16 archivos de test) es portable en Windows (`windows (unit)` CI en verde).

## [0.8.0] - 2026-12-10

Modo directo estable con múltiples transportes, cifrado E2E (`enc1`) bidireccional en Pi nativo y agentes externos puenteados (`herdr-bridge.ts`), integración completa con Gentle Shell Desktop / Engram y progreso OSC 7501.

### Added
- **Cifrado E2E (`enc1`) bidireccional completo**:
  - Consumo en vivo de `agent.devices.update` para activar sellado al instante tras escanear el QR de `/rp serve` y revocar dispositivos al vuelo.
  - Descifrado entrante (`Sealer.unsealInbound`) de `user.message.text` y `prompt.answer` (`text`, `answers[].text` y `pendingAnswers`) en `Connection`, con `user.message.ack` (`disposition: "rejected"`) rápido ante fallo de autenticación en vez de colgar hasta `agent_timeout`.
  - Sellado completo de cuestionarios (`questions[].question`, `questions[].header` y `questions[].options[].label`) y de `agent.hello.openPrompts` tanto en Pi nativo (`Runtime`) como en agentes externos puenteados (`HerdrAgentBridge`: AGY, Claude Code, Codex, OpenCode y Rex).
  - `/rp pair` ahora envía la clave pública `pubkey` de la máquina para habilitar `enc1` también en relays VPS.
  - Recarga automática de pines desde `machine.key` (`tryRecoverSealFailure`, estrictamente acotada a `hasIssues`, cero I/O en ruta sana) para que `/rp device re-pair` destrabe sesiones puenteadas sin reiniciar `rp-host`.
- **Nuevos transportes estables para Modo Directo (`/rp serve` y `rp-host serve`)**:
  - `--tunnel tailscale-serve`: HTTPS privado dentro del tailnet sin exposición pública y teardown acotado (`--https=443 off`).
  - `--tunnel cloudflare-named`: túnel fijo con `--tunnel-token` (`RP_SERVE_TUNNEL_TOKEN`, pasado solo por variable de entorno `TUNNEL_TOKEN`, nunca en `argv` ni logs), `--public-url` y validación estricta de puerto (`strictPort`).
  - `--tunnel lan`: enlace local en `0.0.0.0` (Wi-Fi LAN) con soporte opcional de `--tls-cert`/`--tls-key` para HTTPS en release y sondeo `/healthz` fijado por huella de certificado.
  - `cloudflared` quick tunnel propaga cambios de URL tras reinicio (`onUrlChange`) a `relay.json`, `config.json` y la barra de estado.
- **Gentle Shell Desktop, Engram y Rex**:
  - Control plane `agent.control` (permisos, revisión RDD, perfiles, sesiones y subagentes), memoria Engram (`host.memory.query`), workspaces `gsd` en `host.dirs`, detección de `gentle-shell-server`, `sanitizeRexServer` y propagación de progreso OSC 7501 (`rp:progress`).

### Fixed
- **Ciclo de vida y limpieza de Modo Directo**: `session_shutdown`, repetición de `/rp serve`, `/rp pair`, `/rp off`, `/rp unpair` y errores a mitad de arranque cierran `rp-relay` y el túnel limpiamente (con grupos de procesos en `ChildSupervisor`) y restauran `previousRelay` en `config.json`.
- **Reúso de puerto y flags CLI**: `--port` / `preferredPort` (`strictPort` explícito), `--tunnel` por CLI ahora prevalece sobre `RP_SERVE_TUNNEL` inválido en `rp-host serve`, y `INSTALL_HINT` apunta a GitHub Releases / `--relay-path` en vez de npm.
- **Timer de espera de directorio (`armDirectoryWait`)**: re-arma la espera restante si `setTimeout` despierta 1 ms antes del deadline, evitando bloqueos en cola.
- **Limpieza de código muerto**: eliminadas las ramas inactivas de sellado sobre campos inexistentes de `agent.event` / `agent.snapshot` en `sealing.ts`.
- **Media upload 429**: respeta ventanas `Retry-After` de hasta 65 s.

## [0.7.0] - 2026-12-03

`rp-host serve`: modo directo, un relay embebido detrás de un túnel automático, sin servidor propio. Cifrado extremo a extremo en el cable y tres correcciones de robustez que la integración puso al descubierto.

### Fixed
- **Exportar un fichero por ruta absoluta a través de un ancestro simbólico fallaba**: `resolveWithinRoots` y `resolveFileWithinRoots` comparaban la ruta de forma léxica contra una forma ya canonicalizada (`realpath`), así que `/var/…` contra `/private/var/…` en macOS, o cualquier raíz detrás de `/home` → `/mnt/home`, rechazaba un fichero que estaba dentro del espacio de trabajo. La app devuelve rutas absolutas, así que la exportación de ficheros legítimos fallaba para usuarios reales. Ambas funciones deciden ahora sobre el `realpath`; la forma léxica sólo sirve para responder `not_found`, de modo que una ruta inexistente no revela nada fuera de las raíces.
- **Un `git` que agota el tiempo se reportaba como fallo normal**: `execGit` pasaba el `timeout` de Node a `execFile`, que saltaba antes que la escalada SIGTERM→SIGKILL y devolvía un proceso muerto por señal sin código numérico, así que todo timeout se convertía en salida 1, indistinguible de un error propio de git. La escalada manda ahora en el reloj y un proceso terminado por cualquier señal resuelve `code: -1` con la señal en `stderr`.
- **Se sellaba contenido que otro dispositivo no podía abrir**: el relay entrega `prompt.opened` a todas las conexiones sin filtro por destinatario, y `sealTarget()` sellaba con un único candidato `enc1`. Con un móvil `enc1` emparejado y cualquier par que no anunciara `enc1` —un teléfono antiguo, o una instalación que no registra `pubkey` y por tanto era descartada al parsear— el contenido salía sellado hacia un par incapaz de abrirlo. Ahora se sella sólo cuando el único candidato `enc1` es además el único par anunciado, contando los pares descartados por no traer clave.


### Added
- **`rp-host serve` levanta un relay embebido detrás de un túnel** y publica su URL en una línea JSON (`publicUrl`, `port`, `dataDir`, `tunnel`) lista para pintar el QR de emparejamiento. El relay corre como **proceso hijo** porque `better-sqlite3` es nativo y no debe entrar como dependencia de una extensión de Pi; el túnel es el segundo proceso hijo, supervisado.
- **Dos proveedores de túnel**: `cloudflared` (quick tunnel, sin cuenta ni dominio) y `tailscale` (Funnel, usando el DNS del propio nodo). `--tunnel none` deja el relay sólo en loopback para pruebas locales.
- **Supervisor de procesos hijo reutilizable** (`src/host/serve/supervisor.ts`): líneas de log con prefijo, `waitForLine` para esperar la URL del túnel, reinicio con backoff exponencial y tope de intentos, y apagado determinista que nunca deja huérfanos. Un binario ausente es fatal de inmediato, sin reintentos.
- **`serve` en `host.json`** (`tunnel`, `relayCommand`, `relayPath`, `dataDir`) con overrides por entorno `RP_SERVE_TUNNEL`, `RP_SERVE_RELAY_COMMAND`, `RP_SERVE_DATA_DIR`. El relay puede llegar del PATH (`rp-relay`) o de un `--relay-path` concreto.

### Added (T6 — `/rp serve`)
- **`/rp serve [--funnel|--tunnel cloudflared|tailscale|none]`**: levanta el relay embebido detrás del túnel, empareja esta PC contra él por **loopback** (nunca a través del túnel) y pinta el QR v2 `rp://pair?u=&c=&k=direct&f=&n=` en la conversación. El QR lo dibuja el CLI del relay, así que el plugin no gana `qrcode-terminal` como dependencia.
- **Identidad de máquina P-256** en `<data-dir>/machine.key` (permisos `600`), con huella `keyId` = 22 caracteres de base64url(SHA-256(SPKI DER)). Un fichero corrupto **no** se regenera en silencio: regenerar invalidaría todos los pines y todo el contenido sellado.
- **Emparejamiento persistente**: `machine.json` (600) guarda `machineId`/`machineToken`/`keyId`, así un reinicio no re-empareja la PC y un cambio de URL del túnel sólo obliga a re-escanear el QR en el móvil (aviso explícito).
- **`/rp status`** muestra el endpoint directo y la huella; `/rp off` y `/rp unpair` apagan el stack y borran el estado directo.
- `rp-relay pair device|machine --json` y `rp-relay qr <texto>`: salida legible por máquina y QR de cualquier texto, para que el plugin componga el QR v2 sin dependencias nuevas.

### Added (T7 — cifrado del lado PC)
- **Contenido sellado de extremo a extremo** en `src/shared/e2e/`: derivación `ECDH P-256` + `HKDF-SHA256` (salt = SHA-256 de los dos `keyId` ordenados, `info = "rp-e2e-v1"`) y `AES-256-GCM` con AAD atada a emisor, tipo e id. Byte-compatible con `@j3pf/rp-protocol` (probado contra un vector fijo: misma clave, abre lo que sella el relay y re-sella al mismo ciphertext).
- **Sellado en el punto único del cable** (`Connection.send`): `prompt.open`, `prompt.settled`, `agent.event` y `agent.snapshot` se sellan en una cadena que preserva el orden de llamada, así `prompt.settled` nunca adelanta a su `prompt.open`. Ids, tipos, `kind`, `category`, `danger` y horas siguen legibles para que el relay enrute.
- **Push con contenido por dispositivo**: `prompt.open.push = [{deviceId, body}]`, una copia sellada por dispositivo con AAD (`t="push"`, `id=promptId`), de modo que la notificación conserva título, agente, máquina y opciones sin que el relay lea nada.
- **Directorio de dispositivos** desde `agent.welcome.devices` y `caps: ["enc1"]` en `agent.hello`. La clave de máquina vive en `machine.key` junto a la config de RP (o junto a `RP_CONFIG`), compartida por el modo relay y el modo directo: una sola huella por PC.
- Degradación explícita: sin claves de dispositivo, o con más de un dispositivo `enc1`, el contenido conversacional viaja en claro y se dice; nunca se sella para uno y se deja ilegible para otro.

### Added (T20 — confianza al primer uso y `sealedFor`)
- **Confianza al primer uso (TOFU)**: la primera clave que el relay anuncia para un `deviceId` se fija en `<data-dir>/devices.pin` (permisos `600`, junto a `machine.key`). Si el mismo `deviceId` anuncia después otra clave, el sellado hacia ese par se rechaza con la huella SHA-256 completa y la instrucción de re-emparejar. Un fichero de pines corrupto se **rechaza pero no se sobrescribe**: regenerarlo en silencio volvería a confiar en el relay y convertiría el pin en un trámite.
- **`/rp device trust` y `/rp device re-pair <deviceId>`**: ver qué pares están fijados, aceptar uno nuevo tras un emparejamiento legítimo y recuperarse de un cambio de clave sin borrar el estado a mano.
- **`sealedFor` en `prompt.open`**: la clave de contenido se deriva por par (máquina, dispositivo), así que el relay sólo puede enrutar el contenido sellado si sabe a qué dispositivo va. Omitirlo no rompe nada visible: la notificación sigue funcionando mientras el canal de la app degrada en silencio a la forma redactada. Por eso el campo se emite sólo cuando de verdad se selló, y el test lo fija.
- **Un fallo de sellado cancela el envío**: si se eligió sellar y el sellado falla (pin desconocido, pin cambiado, clave ilegible), nada sale en claro. El latch de fallo se re-arma cuando el relay vuelve a anunciar el directorio de dispositivos, de modo que una trama mala no deja la sesión muda para siempre; cada descarte sellado se muestra, no sólo el primero.

### Notes
- El relay embebido se configura con perfil `single-host`, `backup.enabled: false` y `publicUrl` del túnel, en `<data-dir>/relay.json` con permisos `600`. Verificado contra `@j3pf/rp-relay` real: arranca, responde `/healthz` y se apaga sin dejar procesos.

### Interoperabilidad y confianza residual
- Esta versión habla con **`@j3pf/rp-relay` v0.10.0**. Fijar la etiqueta y no `main`: el relay publica commits de documentación después del release y una referencia a `main` deja de ser reproducible al día siguiente.
- Se emite `sealedFor` para que el contenido sellado se entregue por el canal WebSocket, y `enc1` se declara sólo donde de verdad se puede abrir contenido sellado.
- El contenido sellado exige una app que anuncie `enc1`. Una app que no anuncie la capacidad recibe texto claro: es la degradación documentada, no una rebaja, porque un cliente antiguo no puede fijarse por TOFU.
- **El primer pin es TOFU a través del relay**: hasta que el pin exista, la clave que fija la PC es la que el relay anunció, así que un relay malicioso o comprometido en ese primer instante puede presentar su propia clave. A partir de ahí el pin detecta cualquier cambio. La fijación fuera de banda (comparar la huella por un canal ajeno al relay) es el trabajo pendiente que cierra del todo el hallazgo, y esta versión no lo afirma cerrado.
- El sellado solo es de extremo a extremo si la app sella también sus propios envíos. Se detectó que la superficie iOS de la app enviaba texto claro; la corrección pertenece a la app y no a este plugin, que no puede garantizarlo desde su lado y no lo reclama.

### Cobertura de plataforma
- **El job de tests unitarios en Windows está ampliamente en rojo, en torno a una docena de ficheros**: la ejecución de referencia de esta integración deja **45 tests fallidos en 12 de 40 ficheros** (`agy-ask-question`, `bridge-hardening`, `contract`, `direct`, `e2e-identity`, `herdr-bridge`, `host-cli`, `host-hardening`, `host`, `media-upload`, `perf-wire-runtime`, `serve-cli`), y la **pertenencia varía entre ejecuciones** (`perf-bridge` cae en unas y pasa en otras). La escala es la misma antes y después de este trabajo y **no es una regresión de 0.7.0**, ni bloquea el release: un job cuyos fallos se mueven está reaccionando a su runner, no al commit. No es "un fichero inestable conocido": es un fallo de plataforma amplio y anterior, con investigación propia abierta (manejo de rutas y entorno en Windows frente a un runner incapaz de ejecutar la suite).
- **El trabajo nuevo de esta versión sí pasa en Windows**: `e2e-sealed-for`, `e2e-sealing`, `e2e-wire` y `commands` no aparecen en el conjunto fallido, así que lo que 0.7.0 añade está probado en todas las plataformas donde puede probarse.
- **TOFU está verificado en Linux y macOS, no en Windows**: `e2e-identity`, donde vive el almacén de pines, está en ese conjunto en rojo. Una función de seguridad con cobertura parcial de plataforma lo dice donde el lector encuentra el comportamiento, no en una lista de seguimiento.

### Fixed — sellado en la cola y señal al grupo de procesos (2026-12-04)

- **Una señal que se llevaba por delante al llamante**: al desmontar el adaptador de `rex` antes de que llegara el `ENOENT` del `spawn`, el hijo no tenía `pid` y la señal iba al grupo de procesos 0 —el del propio proceso—. Con `rex` ausente moría la suite primero y la terminal después; en un host podía llevarse la sesión entera. Ahora sólo se señala un proceso que existe.
- **El sellado se decidía antes de que el directorio pudiera responder**: `Connection.send` transformaba el cuerpo en el momento de la llamada, así que un envío emitido antes del welcome se sellaba contra un directorio vacío y salía en claro. Ahora el cuerpo crudo se encola y se sella al vaciar la cola, en el orden de llamada, y un envío que no necesita espera conserva el camino rápido de siempre para no alterar la secuencia de los eventos del snapshot.
- **La espera por el directorio tiene plazo y no se gasta sin conexión**: `directoryWaitMs` (3 s por defecto) se arma cuando puede llegar un welcome y se suspende al cerrarse la conexión, así que un prompt encolado sin conexión se entrega sellado cuando la conexión llega —aunque tarde más que el plazo— en vez de descartarse. Al agotarse el plazo el envío no se resuelve en claro: falla en voz alta, nombra la espera y deja constancia a los envíos siguientes.
- **Un envío rechazado por el transporte ya no gira dentro del drenaje**: reencolarlo y volver a tomarlo como cabeza del bucle congelaba el event loop, y la suite entera colgaba sin que ningún `testTimeout` pudiera cortarlo. Un rechazo detiene el drenaje.
- **El tope de tamaño vuelve a aplicarse a los envíos sellados encolados**, por un único punto compartido, y el drenaje comprueba que la cabeza de la cola sigue siendo el elemento sellado tras un `await`.

### Añadido en esta misma entrega — otra autoría

Estas diez entradas entran en la misma versión por trabajo de otra persona en `main`; se enuncian tal como sus commits las describen y no están verificadas en esta revisión.

- Aislamiento de agentes en worktrees de git dentro de las raíces permitidas.
- Listado de ficheros con filtro de secretos y previsualización de texto segura.
- Instantánea e input de terminal en vivo, con guardas.
- Túnel HTTP de previsualización de dev-server atado a loopback.
- Tope de secretos en el `cwd`, directorios techo de git y objetivos gestionados de terminal.
- Rollback de worktrees y plazos y cookies del túnel endurecidos, y mapeo de teclas de rex.
- Respuestas de previsualización grandes servidas en trozos de 512 KiB hasta 10 MiB.
- Cortocircuito `etag`/unchanged en `host.term.snapshot`.
- Limpieza segura de `.rp-worktrees` en `host.worktree.remove`.
- Fin del bucle de reconexión de agentes archivados, throttle de subidas con 429 y keepalive que ya no cae con actividad sólo saliente.

## [0.6.0] - 2026-12-02

Superlogical Rex backend support, live dev-server port publishing, guarded PC-to-mobile file export, and `gentle-pi 5.x` test alignment.

### Added
- **Superlogical Rex Backend & Bridge (`RexAdapter`)**: Added `rex` spawn/kill support in `rp-host` and extracted `MultiplexerAdapter` with `RexAdapter` supporting OSC 7501 status parsing, reconnecting event streams, bounded `capturePane` via `format` + `blob_read` looping to EOF (keeping UTF-8 boundaries), wrapped CLI detection, and per-multiplexer stale status pruning.
- **Live Dev Server Port Detection (`rp:ports`)**: Detects active localhost/dev server ports for bridged agents and publishes merged `rp:ports` status updates (with empty `agent.statuses` forced on `welcome` to clear stale ports).
- **Guarded PC-to-Mobile File Export (`host.file_export`)**: Streams validated project files to the relay (`POST /v1/hosts/blobs`) with root/symlink confinement (`O_RDONLY | O_NOFOLLOW` + `fstatSync` `dev`/`ino` verification), `.env*` and secret blocklist enforcement, live `maxBytes` transfer caps, and contract validation.

### Fixed
- **Rex Bridge Hardening**: Fixed positional block argument on `rex block close`, preserved `ENOENT` teardown handling, avoided queueing stale `agent.statuses` while disconnected, and hardened cmdline inspection, cursor kind, boolean flags, and block close guards.
- **gentle-pi 5.x E2E Suite**: Widened `test/gentle-shell-e2e.test.ts` `hello` version assertion to accept `4.x` and `5.x`.

## [0.5.1] - 2026-11-26

Fix for the phone free-text answer path added in 0.5.0.

### Fixed
- **Free-text answers were dropped**: `AdapterRegistry` passed the resolved capabilities to `toPrompt` but not to `toResult` (`src/extension/prompts/adapters/index.ts:85`). With gentle-pi 5.0.0, an `ask_user_choice` call that omits `allowCustomResponse` was mirrored with the free-text row, but a free-text answer typed on the phone reached `done(undefined)` — the tool read it as a cancellation. The capabilities now reach both directions, pinned by a registry test that fails without the fix.

## [0.5.0] - 2026-11-26

Support for gentle-pi 5.x: `ask_user_*` questions are mirrored to the phone again instead of falling back to the terminal-only notification.

### Fixed
- **gentle-pi 5.0.0 range**: the tested range is now `>=4.0 <6`. Loading gentle-pi 5.0.0 no longer disables the prompt adapters with `RP: gentle-pi 5.0.0 fuera del rango probado`, so questions from `ask_user_choice` / `ask_user_question` reach the phone and their answers are delivered back into the running tool. gentle-pi 5.0.0 keeps both tool names, parameter schemas, `ctx.ui.custom` dialogs, and result shapes; the range and the warning text now come from `GENTLE_RANGE` / `gentleRangeLabel()` instead of hardcoded literals.
- **Free-text default**: gentle-pi 5.0.0 offers the "Type your answer" row unless a caller passes `allowCustomResponse: false` (4.x required `true`). `gentleFreeTextByDefault()` resolves the loaded version and the adapter registry publishes the mobile prompt — and maps its answer — with the same default the terminal dialog uses.

### Changed
- Development dependency on `gentle-pi` moved to `^5.0.0`, so the adapter and contract tests run against the version users actually load.

## [0.4.7] - 2026-11-25

Bidirectional Antigravity CLI (`agy`) `ask_question` mirroring, performance optimizations, and 4R hardening.

### Added
- **Bidirectional AGY `ask_question` Mirroring**: Detects pending `ask_question` tool calls in `agy` transcripts (including truncated `tool_calls` recovery from `transcript_full.jsonl`), mirrors them to `Rp-relay`/`Rp-app` as `questionnaire` prompts with `waiting_input` status (batched cleanly to 4 questions), and delivers mobile answers or cancellations back into the live `agy` pane via `herdr pane send-keys` / `herdr pane send-text` without blocking the terminal. Dismisses mobile prompts immediately with `by: "local"` when answered on desktop, and syncs on-disk state before/during delivery to prevent stray keystrokes.

### Improved & Hardened
- **Performance & Battery**: Optimized Herdr bridge polling, external metadata disk caching (`dbMtimeMs` fast-path), keepalive/long-poll backoff, quota probes, git diff batching, and startup overhead; wired Herdr spawn wakeups directly to the bridge.
- **4R Security & Modularization**: Fail-closed HMAC gate authentication, symlink/root confinement, Windows shell-injection elimination, shared WebSocket/OS-service helpers, modularized `herdr-bridge` & `agy-transcript`, and CI `dist/` parity checks.

## [0.4.6] - 2026-11-16

Per-model Antigravity CLI (`agy`) context window telemetry instead of a hardcoded `256k` cap.

### Fixed
- **Model-Specific AGY Context Windows**: Resolved actual `agy` context limits in `agy-transcript.ts` and `herdr-bridge.ts` (`1,048,576` for Gemini 4 / 3.8 Flash / Orchestrator, `1,000,000` for Claude 5.5 Opus/Sonnet, `131,072` for GPT-OSS 120B, `256,000` fallback) and recalculated `rp:context` + `herdr.tabId` dynamically on live `/model` switches.

## [0.4.5] - 2026-11-15

Live Antigravity CLI (`agy`) background command log streaming and substantive session topic detection.

### Added
- **Live AGY Background Command Logs**: Streamed active `run_command` log tails for bridged `agy` sessions in `agy-transcript.ts` and `herdr-bridge.ts`, keeping running command progress live until completion `SYSTEM_MESSAGE` reports.

### Fixed
- **Substantive Initial AGY Session Topic**: Skipped short confirmation replies and trivial interjections (`"siii"`, `"ok"`, `"dale"`, `"Adelante!"`, etc.) in `extractSessionTopic` so `agy` session names lock onto the first real user prompt instead of freezing on an opening acknowledgment.

## [0.4.4] - 2026-11-14

Full Antigravity CLI (`agy`) subagent lifecycle visibility, per-child model tracking, and snapshot replay cleanup.

### Added
- **Async AGY `invoke_subagent` Lifecycle & Child Transcript Polling**: Parsed full `Subagents` arrays, resolved `truncated_fields` from `transcript_full.jsonl`, kept subagents `running` past the initial creation ack, polled active child transcripts every 900ms for live `tools`, `toolCalls`, `turns`, `tokens`, and `thinking`, and handled `SYSTEM_MESSAGE` completion reports.

### Fixed
- **Per-Child AGY Subagent Model Detection**: Used requested non-`inherit` `Model` arguments initially and queried `readAgySessionModel` against the child session's own `conversations/<id>.db` (`gen_metadata`) instead of locking onto global `settings.json`.
- **Snapshot Subagent Replay Cleanup**: Filtered `sendSnapshot` post-snapshot `subagent_update` emissions to active `running` subagents or `taskId`s present in the sent `entries` window, preventing evicted historical completed subagents from appending at the bottom of chat, while preserving queued updates across `dropQueuedEventsUpTo`.

## [0.4.3] - 2026-11-14

Extension startup event preservation and Gentle Shell e2e compatibility fixes.

### Fixed
- **Initial Snapshot Event Preservation**: Passed `welcome.lastSeq` to `Runtime.sendSnapshot` and kept unacknowledged pre-welcome events queued instead of dropping `agent_start`/`agent_settled` events that fire before the initial `agent.welcome`.
- **Gentle Shell E2E Compatibility (`gentle-pi >= 4.8`)**: Invoked `/gentle:mode status` explicitly after the input prompt mounts and disabled background `rp-host` autostart and async `skill-registry` startup notifications in `gentle-shell-e2e` so status notifications are not overwritten in place.

## [0.4.2] - 2026-11-14

Security hardening, serialized Herdr bridge delivery & status reconciliation, non-blocking extension/host handshakes, and modular helper extraction.

### Security
- **Safe `gitDiscard` & bounded `gitDiff`**: Reject directories and symlinks in `gitDiscard`, match exact untracked files via `-z` porcelain parsing (`fs.unlinkSync` instead of `git clean -fd`), strip patches when `redactContent` is enabled, apply `-z` porcelain + `GIT_OPTIONAL_LOCKS=0` + deadline budgets in `gitDiff`, and enforce `redactContent` in `Broker`.
- **Command gate & Unix socket IPC authentication**: Harden `dangerousPatterns` (`rm -r` after flags/paths, `git push` forced refspecs), scope `allowKey` by subcommands and block session wildcards for destructive commands, validate `sessionId` against `SAFE_CONV_ID_RE`, write configs/hooks atomically (`0o600`), restrict `agy-gate.sock` directory (`0o700`), probe live sockets before unlinking, and sign/verify gate IPC payloads with per-machine HMAC-SHA256.

### Fixed & Improved
- **Herdr bridge delivery & status reliability**: Deduplicate `clientMsgId` via `LruSet(500)`, serialize per-session `deliveryTail`, reject with `agent_blocked` instead of pane keystroke fallback, always populate full `user.message.ack` fields, treat `done` as settled alongside `idle` with optimistic `working` expiry + `agent_settled`, defer pane promotion while `PreToolUse` prompts are open, emit `model_select` parity events on external CLI/AGY model changes, lock `pollTranscriptNow` against overlaps, and retire dead orphan sessions lightly.
- **Extension & host lifecycle resilience**: Keep `deliverInteractive` non-blocking under `mode === "auto"`, bound dialog waits, preserve local editor drafts in `deliverHerdr`, protect active PC TUI `custom()` dialogs from relay cancellations, fix `terminalWait` wedging & sticky `"compacting"` status, send `HostConnection.hello()` immediately with cached quotas, stop reconnecting on `CLOSE.REPLACED` (`4003`), skip non-Pi launcher flags, extract `WsKeepalive` + `src/host/bridge/` modules, and prune >14d inbox files on startup.

## [0.4.1] - 2026-11-12

Per-session model detection, context token telemetry, Herdr `done` settling, live order sync, and `agent_blocked` pane delivery fallback.

### Added
- **Session Context Usage Telemetry**: Extracts and reports context token usage, window size, and percentage across `agy`, `pi`, `claude`, and `codex` sessions (`rp:context` + encoded Herdr tab metadata).
- **Active Model Detection**: Reads per-session active model names for `agy` (from `conversations/<sessionId>.db` `gen_metadata` and transcript `USER_SETTINGS_CHANGE`, with global `settings.json` fallback), `claude`, and `codex`, and emits live `model_change` updates when changed mid-session.
- **Herdr `done` Status & Live Order Sync**: Preserves `done` status from Herdr and broadcasts live `orderIndex` changes when Herdr reorders agents.

### Fixed
- **`agent_blocked` Delivery Fallback**: Falls back to `herdr pane send-text` + `Enter` instead of rejecting with `agent_blocked` when `herdr agent prompt` is blocked (`waiting_input`), and runs the 800ms transcript poll for all delivered messages.
- **`agent_settled` on `done`**: Emits `agent_settled` when a Herdr agent transitions from `working` to `done` (not only `idle`), clearing stuck thinking indicators on mobile.

## [0.4.0] - 2026-11-09

Active task streaming, interactive `/term` pane peek, automated Git dirty refresh, and network/reconnect optimizations for Herdr and Pi.

### Added
- **Herdr Active Task Streaming (`toolSummary`)**: Extracts and streams the currently running tool (`activeTask`) from Antigravity/Herdr transcripts to the relay, powering real-time status and Live Activity notifications on mobile.
- **Interactive `/term` Live Pane Peek & Keys**: Supports `/term` live snapshots with terminal command reconciliation and quick keys (`enter`, `esc`, `ctrl+c`, `tab`, `y`, `n`).
- **Automated Git Branch & Dirty (`*`) Tracking**: Detects uncommitted changes and branch switches upon tool execution and turns, updating `gitDirty` and `formattedBranch` without manual polling.

### Performance
- **Reconnect Snapshot Elision**: Skips redundant full transcript snapshots upon reconnect if the relay sequence has not diverged.
- **WebSocket Permessage-Deflate**: Negotiates RFC 7692 deflate compression with 1KB threshold.
- **Adaptive Discovery Polling**: Backs off discovery polling frequency when agents are idle, conserving CPU and disk I/O.

## [0.3.5] - 2026-10-29

`rp-host doctor` keeps its health verdict and now says which project folders it checked; the Windows CI job actually runs the tests.

### Added
- **`rp-host doctor` lists the project folders it checked**: one `Roots: <path> (found|missing)` line per configured folder. A red run used to say "no project folder found" without saying which folders had been looked at, so answering "is this machine healthy?" needed a second command.

### Fixed
- **`rp-host doctor`'s health verdict survives the resilient-roots behaviour** and is now pinned by tests: a healthy service with no existing project folder is `Status: PROBLEM` with `Problem: no project folder found: run \`rp-host roots add <path>\`` and exit 1, while a machine with an existing folder reports `Status: OK` and exit 0. The test that failed on CI built no folders at all and only passed on a developer machine whose own `~/Projects` was auto-detected.
- **Homebrew-shaped Node paths are recognised on any platform**: the stale-path check matched only `/Cellar/node/`, so a `Cellar` path built with `path.join` on Windows was not treated as stale. macOS and Linux semantics are unchanged.

### CI
- **`windows (unit)` runs the unit suite instead of dying in `npm ci`**: gentle-pi builds its Gentle AI binary from source on Windows and requires Go >= 1.25.10, which the runner did not have. The job now installs Go 1.25.10 (pinned exactly), and the eight tests that assumed a POSIX/macOS host were corrected — a real temp folder instead of `/etc`, systemd and launchd expectations that follow the host's path escaping, a fixture repo with `core.autocrlf=false`, and the POSIX-only `0600` assertion skipped visibly on Windows. The job is required now: it runs `248 passed (248)`, so a red Windows run is a real regression.
- `continue-on-error: true` and its stale "promote to required once green" comment are gone.

## [0.3.4] - 2026-10-29

Project folders work out of the box for more users, and the rest get a clear way to fix it.

### Added
- `rp-host roots [list | add <path> | remove <path>]` edits `roots` in `host.json` without hand-editing JSON (keeps the other settings, file mode 0600, refuses the filesystem root).

### Changed
- Root autodetection now uses every usual project folder that exists (deduplicated by real path, case-insensitive disks included) instead of only the first.
- When no root exists, `host.list_dirs` answers `not_found` with "no project folder found: run `rp-host roots add <path>` on the PC", and `rp-host doctor` reports it as a problem.

## [0.3.3] - 2026-10-29

Hotfix: the phone's folder picker works without configuring `roots`.

### Fixed
- The phone's folder picker was empty on machines without `~/proyectos` (the shipped default root). While the roots are still the default and that folder is missing, `rp-host` now uses the first usual project folder that exists (`~/Projects`, `~/projects`, `~/dev`, `~/code`, `~/src`, `~/workspace`, `~/repos`, `~/Developer`). Explicit `roots` are never replaced.

## [0.3.2] - 2026-10-29

Hotfix: quotas now show up without manual configuration.

### Fixed
- Quotas did not show up for users because `piquota` is installed as a Pi package and is not on the PATH of the launchd/systemd service. With the default `quotaCommand`, the collector now falls back to the Pi-installed script (`$PI_CODING_AGENT_DIR`, `~/.pi/agent`, `~/.gentle-shell/agent`) run with the host's own node; custom commands are untouched.

## [0.3.1] - 2026-10-29

Hotfix: `rp-host` could not start on git installs.

### Fixed
- `rp-host` crash-looped on git installs (`ERR_MODULE_NOT_FOUND: dist/host/main.js`): `dist/` was gitignored and Pi installs git packages with `--omit=dev`, so it was never compiled. `dist/` is now committed and covered by `test/dist-entry.test.ts`; run `npm run build` before every commit that touches `src/`.

## [0.3.0] - 2026-10-29

Two-way agent lifecycle with Herdr panes, and answering gentle-pi's review consent from the phone.

### Added
- **Agent lifecycle sync with Herdr (`src/host/herdr-bridge.ts`, `src/host/connection.ts`)**:
  - Deleting an agent's Herdr pane now removes it from the app: after the existing two-miss debounce (keeping the open-prompt and 30 s gate grace), the bridge sends `agent.closed {reason:"pane_closed"}` on that agent's own socket and closes it.
  - New `host.herdr_close {machineId, paneId}` → `host.herdr_closed {paneId, ok, error}` closes a pane rp-host did not spawn (the app's "forget agent", after its explicit confirmation) through `herdr pane close`. Unknown panes answer `ok:false` with the typed herdr error (`pane_not_found`); a missing herdr answers `herdr_unavailable` without starting a server; ids are validated like every other host input and the `machineId` guard still scopes the call to one machine.
  - Additive wire contract: `agent.hello.herdr {paneId, tabId?, workspaceId?}` is typed in `src/shared/protocol.ts`, and `src/host/protocol` gained the `agent.closed` body. Older relays that ignore the new fields keep working.
- **Remote review consent (`src/extension/prompts/adapters/review-consent.ts`)**:
  - The phone can answer gentle-pi's "Review consent" dialog, which has no supported content hook: the adapter mirrors the mounted component's own action list (`getActionOptions()`, with each `Effect:` text) and its rendered actions/details screens at a fixed width of 80.
  - The answer is delivered through the component's own `done` with the exact values its `onSelect` produces (grant, decline, session permission) or `done(undefined)` on cancel, so the provider grant stays provider-owned.
  - Terminal safety: details are scraped only when a `D`→`D` probe proves the actions screen can be restored, and the post-scrape render must match it byte-for-byte; otherwise the prompt carries the actions only plus a note that value, risk and evidence are visible on the terminal. One prompt per mounted component, and whichever side answers first retires the other.

### Fixed
- The details screen of the consent component paginates by viewport, so the mirror collects its public PageDown pages and stops on a repeated render instead of silently dropping off-screen evidence.

### Notes
- The new lifecycle and consent code has no native review verdict: the provider refused every reviewer run with `429 ttft_admission_refused` (capacity). Recorded in `odd/tasks/agent-lifecycle-sync.md` and `odd/tasks/remote-consent.md`; nothing was approved by silence.
- Install channel: `git:github.com/J3pf/Rp-plugin@v0.3.0` (no npm publish).

## [0.2.8] - 2026-10-21

Special thanks to **Luis Eduardo Chacón Wilches** ([@lchaconw](https://github.com/lchaconw)) for core architecture and implementation of the Herdr agent bridge, Antigravity CLI transcript bridge, PreToolUse permission gate, and Claude/Codex launcher integrations.

### Added
- **Herdr non-Pi agent bridge (`src/host/herdr-bridge.ts`)**:
  - Automatically discovers non-Pi agents (`agy`, `claude`, `codex`) running inside Herdr terminal panes and bridges them to Rp-relay.
  - Proxies messages, prompts, and aborts (Escape + Ctrl-C) to Herdr panes without stealing focus.
  - Periodic polling of Herdr pane output with ANSI escape code stripping, extracting recent command output and settling agent status when terminal slash commands complete.
- **Antigravity CLI (`agy`) transcript reader (`src/host/agy-transcript.ts`)**:
  - Real-time incremental streaming reader for Antigravity `transcript.jsonl` and `transcript_full.jsonl`.
  - Normalizes protojson tool calls (`run_command` -> `bash`, `view_file` -> `read`, `write_to_file` -> `write`, `replace_file_content` -> `edit`, `invoke_subagent` -> `subagent_run`) to canonical Rp-app tool cards.
  - File watcher (`fs.watch`) on transcript directories with debouncing for immediate change notification.
  - Extracts conversation topics from user requests and appends them to session display titles.
  - Preserves exact transcript activity timestamps (`lastActivityAt`) to keep mobile last seen times synchronized without fake timestamps.
- **PreToolUse permission gate (`rp-host agy-hook PreToolUse`)**:
  - Antigravity CLI PreToolUse hook integration via local IPC (Unix domain socket / Windows named pipe).
  - Evaluates bash command safety against dangerous pattern filters; routes dangerous commands to mobile for approval (`ALLOW`, `ALLOW_SESSION`, `DENY`, `DENY_REASON`).
  - Automated hook registration in `~/.gemini/config/hooks.json` via `rp-host install`.
- **Expanded launchers**:
  - Added `agy`, `claude`, and `codex` to default launchers in `host.json`, allowing the mobile app to launch non-Pi agents.

### Fixed
- **PreToolUse security hardening**:
  - Enforced fail-closed behavior across all gate endpoints: malformed JSON, unparseable arguments, missing session IDs, or socket errors reject/prompt in terminal (`decision: "ask"`), eliminating fail-open auto-approve bypasses.
  - Cross-OS path quoting in `installAgyHooks` for Windows (`win32`), using double quotes to handle paths with spaces.
  - Bounded `readStdinText` in `rp-host agy-hook` to 2MB to prevent memory exhaustion DoS.
- **Resource lifecycle and leak prevention**:
  - Tracked and cleanly destroyed active client sockets connected to `gateServer` upon `bridge.stop()`.
  - Cleared slash command fallback timers and unref'd timeout handles upon session disposal.
  - Avoided synthetic `Date.now()` timestamps on initial terminal snapshot, deferring `message_end` until actual command execution.

### Installation
```bash
# Standard Pi (~/.pi/agent)
pi install git:github.com/J3pf/Rp-plugin@v0.2.8

# gentle-shell (~/.gentle-shell/agent)
gentle-shell install git:github.com/J3pf/Rp-plugin@v0.2.8
```

---

## [0.2.7] - 2026-10-19

> **Note on v0.2.6:** Tag `v0.2.6` was created on git commit `d11ff11` without an associated GitHub release. Release `v0.2.7` encompasses all improvements from `v0.2.6` along with subsequent stability, performance, and security enhancements.

Special thanks to **Luis Eduardo Chacón Wilches** ([@lchaconw](https://github.com/lchaconw)) for core contributions to mobile slash commands, delivery queue concurrency, branch replay performance, and subagent memory bounding.

### Added
- **Mobile `/model` and `/thinking` slash commands**:
  - Support setting model directly via `/model <provider/modelId>` or `/model <modelId>` using `pi.setModel`.
  - Interactive model picker via `ctx.ui.select` when `/model` is invoked without arguments.
  - Support setting thinking level via `/thinking <level>` (`off`, `minimal`, `low`, `medium`, `high`, `xhigh`, `max`) using `pi.setThinkingLevel`.
  - Interactive thinking level picker via `ctx.ui.select` when `/thinking` is invoked without arguments.
  - Slash commands are acknowledged immediately with `disposition: "command"` and recorded in telemetry.
- **Thinking telemetry synchronization**:
  - Emit `thinking_level_select` event over the relay when mobile updates the thinking level, broadcasting `{ level, previousLevel }` to maintain client-session parity.
- **Regression test suite expansion**:
  - Comprehensive unit and integration test coverage for thinking level telemetry propagation, interactive select non-blocking behavior, subagent tool bounding, and backward branch replay.

### Changed
- **Delivery queue concurrency**:
  - Detached interactive `/model` and `/thinking` selectors from the sequential delivery queue, allowing subsequent messages and commands to be processed without blocking on open user dialogs.
- **Subagent memory bounding**:
  - Bounded `SubagentTracker` tool execution history to `MAX_SUBAGENT_TOOLS = 100`, preventing unbounded memory growth in long-running agent workflows while preserving the accurate cumulative `toolCalls` counter.
- **Todo branch replay performance**:
  - Optimized `replayTodoBranch` to scan backward from the branch tip, returning the active todo list in $O(1)$ time rather than traversing the entire session history.
- **Type safety hardening**:
  - Replaced `any` types in slash command handlers and delivery interfaces with strict TypeScript types (`PiModel`, `ThinkingLevelParam`, `ValidThinkingLevel`, and `unknown` error narrowing).

### Security & Dependencies
- **Security patch**:
  - Overrode transitive dependency `basic-ftp` to `^6.2.3` via npm overrides, resolving high-severity advisory GHSA-c475-qrg2-pj4r (CPU denial of service in Unix directory-listing parser).
  - Verified clean production audit: `npm audit --omit=dev` reports 0 vulnerabilities.
- **Dependency upgrades**:
  - Upgraded toolchain: `typescript` to `^7.0.2` and `vitest` to `^5.0.5` (aligned with Rp-relay toolchain).
  - Upgraded Pi SDK devDependencies: `@earendil-works/pi-ai` and `@earendil-works/pi-coding-agent` to `^1.3.0` (validated against unit and serial E2E test suites), keeping `peerDependencies` as `*` for broad runtime compatibility.
  - Upgraded `gentle-pi` to `^4.3.0`.
  - Upgraded `typebox` to `^1.4.2`.
  - Maintained `@types/node` on `^22.20.5` strictly aligned with the package engine constraint (`node >= 22.19`).

### Installation
```bash
# Standard Pi (~/.pi/agent)
pi install git:github.com/J3pf/Rp-plugin@v0.2.7

# gentle-shell (~/.gentle-shell/agent)
gentle-shell install git:github.com/J3pf/Rp-plugin@v0.2.7
```

---

## [0.2.5] - 2026-10-17

### Added
- Service self-healing and lifecycle hardening across Linux (`systemd --user`), macOS (`launchd`), and Windows (`Task Scheduler`).
- Telemetry redaction support for subagent tasks, todos, and session snapshots.
- Subagent timestamp normalization to epoch milliseconds.
- Prompt adapters for `pi-ask-user` and gentle-pi custom dialogs.
