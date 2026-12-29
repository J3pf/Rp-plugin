# rp-plugin

Paquete de [Pi](https://github.com/earendil-works/pi) (`@j3pf/pi-rp`) y demonio de escritorio multiplataforma (`rp-host`) que conectan sesiones nativas de Pi y agentes externos (Antigravity/AGY, Claude Code, Codex y OpenCode) a la app móvil **RemotePi**, mediante un relay central o en **Modo directo** (`/rp serve`) con cifrado de extremo a extremo bidireccional (`enc1`, ECDH P-256 + HKDF-SHA256 + AES-256-GCM).

> **Estado**: implementado (extensión + `rp-host`, **`v0.12.0`**). Requiere **Node.js ≥ 22.19**. Compatible con **Pi 1.5.x** y **gentle-pi `^5.0.0`** (rango probado `>=4.0.0 <6.0.0`). Incluye **`@j3pf/piquota` `v0.17.0`** empaquetado como dependencia.
> **Repositorios hermanos**: [`Rp-relay`](https://github.com/J3pf/Rp-relay) (contratos [`docs/PROTOCOLO.md`](https://github.com/J3pf/Rp-relay/blob/main/docs/PROTOCOLO.md) y [`docs/PROTOCOLO-V2.md`](https://github.com/J3pf/Rp-relay/blob/main/docs/PROTOCOLO-V2.md)) · [`Rp-app`](https://github.com/J3pf/Rp-app) (app móvil Android e iOS).
> **Distribución**: ni `@j3pf/pi-rp` ni `@j3pf/rp-relay` se publican en npm; las versiones oficiales se distribuyen por tags/GitHub Releases y GHCR.

---

## Instalación (por cada PC)

### Desde GitHub Releases (recomendado)

```bash
# Pi estándar (~/.pi/agent)
pi install git:github.com/J3pf/Rp-plugin@v0.12.0

# gentle-shell (~/.gentle-shell/agent)
gentle-shell install git:github.com/J3pf/Rp-plugin@v0.12.0
```

### Alternativa offline (tarball de la release)

Pi registra la ruta local donde se instala el paquete; descomprime el `.tgz` en una ubicación permanente (por ejemplo, `~/.pi/agent/packages/j3pf-pi-rp-0.12.0`):

```bash
mkdir -p ~/.pi/agent/packages/j3pf-pi-rp-0.12.0
tar -xzf j3pf-pi-rp-0.12.0.tgz -C ~/.pi/agent/packages/j3pf-pi-rp-0.12.0 --strip-components=1
cd ~/.pi/agent/packages/j3pf-pi-rp-0.12.0 && npm install --omit=dev
cd ~/.pi/agent && pi install ./packages/j3pf-pi-rp-0.12.0
```

### Desde código fuente local

```bash
git clone https://github.com/J3pf/Rp-plugin.git
cd Rp-plugin && npm install && npm run build
pi install .
```

### Actualización desde una versión anterior

- **Instalación `git:` existente**: vuelve a ejecutar `pi install git:github.com/J3pf/Rp-plugin@v0.12.0` (o con `gentle-shell install`). Pi actualiza el clon y el registro automáticamente.
  > **Advertencia**: no ejecutes `pi remove` con un ref anterior (`@vX.Y.Z`). Pi identifica el paquete por repositorio, no por tag; `pi remove` desinstala el plugin por completo.
- **Migración desde una ruta local previa**: instala primero `git:github.com/J3pf/Rp-plugin@v0.12.0`, elimina la ruta antigua desde `~/.pi/agent` con `pi remove ./packages/j3pf-pi-rp-...` y reinicia tus sesiones de Pi. Actualiza el servicio de host con `rp-host install` (o permite que la auto-reparación lo migre al iniciar Pi).

### Inicio rápido (emparejamiento)

Dentro de Pi (`pi` o `gentle-shell`):

```bash
# Con un relay existente
/rp pair https://tu-relay.ejemplo.com CODIGO_EMPAREJAMIENTO --name "Mi PC" --context personal
/rp doctor

# O sin servidor propio (Modo directo: relay embebido + túnel + QR v2)
/rp serve
```

> Guía detallada por sistema operativo y solución de problemas en [docs/INSTALACION.md](docs/INSTALACION.md).

### Memoria Engram remota (`host.memory.query`)

Los agentes de IA usan Engram por **MCP (`engram mcp`, transporte stdio)**, que accede directo al SQLite local y **no abre ningún puerto HTTP**. Para navegar la memoria Engram desde el teléfono (**Memoria Engram…** en cualquier agente online), el servidor HTTP de Engram debe estar corriendo en la PC (por defecto `http://127.0.0.1:7437`, configurable con `ENGRAM_URL` en loopback o `https://`):

```bash
# Opción rápida (daemon en segundo plano gestionado por Engram)
engram run -d

# O como servicio systemd --user persistente en Linux (~/.config/systemd/user/engram-http.service):
# ExecStart=/ruta/a/engram serve 7437
systemctl --user enable --now engram-http.service
```

---

## Arquitectura y capacidades

### Extensión Pi (`src/extension/` y `src/shared/`)

| Capacidad | Módulos |
|---|---|
| Transporte WS (con proxy) + respaldo HTTP long-poll, reconexión, cola acotada, `agent.devices.update` en vivo y espera fail-closed del directorio (`armDirectoryWait`) | `src/extension/connection.ts`, `src/shared/http.ts` |
| Eventos de Pi → `agent.event` (coalescidos, truncados, `redactContent`), snapshots y estado | `forwarder.ts`, `snapshot.ts`, `status.ts` |
| Espejo de diálogos (`select`/`confirm`/`input`/`editor`) y carrera terminal ⇄ móvil | `prompts/mirror.ts`, `prompts/broker.ts`, `prompts/classify.ts` |
| Adaptadores de `ask_user`, `ask_user_choice` / `ask_user_question` (`gentle-pi ^5.0.0`, con extracción + sellado `enc1` de `PromptContext`) y consentimiento de review | `prompts/adapters/` (`review-consent.ts`, `gentle-ask-user-*.ts`, `pi-ask-user.ts`) |
| Compatibilidad con **Gentle Shell Desktop y Server** (`gentle-desktop` / `gentle-server` / `terminal`, `prewarm()` sin fantasmas, widget `gentle-agents` y `gentle_ui` hasta 64 KiB en `tool_execution_update` y `tool_execution_end`) | `environment.ts`, `index.ts`, `forwarder.ts`, `subagents.ts` |
| **Gentle Control Plane y `desktop-rpc/v1`** (`agent.control`): permisos (`normal`/`auto`/`yolo`/`super-yolo`), modo revisión RDD, **Perfiles v2** (`get_profile_editor`, `save_profile` sin bypass de `confirmation`), sesiones recientes, cancelación e hilo de subagentes, jobs en segundo plano, cambios de sesión con filtro de secretos, política `background_subagents`, estado de actualización, `desktopRpcAvailable` (con guard `pi.getCommands()`), selector dinámico de modelos (`list_models`/`set_model` + `thinkingLevelMap`) y paginación pre-compactación (`buildEarlierHistoryEntries`) | `desktop-rpc.ts`, `gentle-control.ts`, `snapshot.ts`, `runtime.ts`, `inbound.ts` |
| Autorizaciones propias (sin `gentle-pi`) y herramienta `rp_ask_user` condicional | `prompts/gate.ts`, `prompts/askUser.ts` |
| Entrega de mensajes del móvil (`api`, `interactive`, `herdr`) y comandos slash (`/model`, `/thinking`, `/term`) | `delivery/` |
| Adjuntos entrantes (imágenes inline, resto en inbox) y subida inline de media del agente (`agent_media` → `/v1/blobs`) | `attachments.ts`, `src/shared/media-upload.ts` (`AgentMediaUploader`) |
| Subagentes, tareas Todo de `gentle-pi`, Agent Mesh (`intercom` / `orchestrator_send_message`) y estado OSC 7501 (Rex/Ghostty) | `subagents.ts`, `todos.ts`, `comm.ts`, `osc7501.ts` |
| Modo directo (`/rp serve`), cifrado E2E `enc1` bidireccional (ECDH P-256 + HKDF-SHA256 + AES-256-GCM) y confianza de dispositivos | `direct.ts`, `sealing.ts`, `src/shared/e2e/{directory,identity,seal}.ts` |

### Demonio `rp-host`, puentes y herramientas (`src/host/`)

| Capacidad | Detalle y módulos |
|---|---|
| Backends de sesión | `herdr` (`backends/herdr.ts`), **Rex** (`backends/rex.ts`, con validación estricta `sanitizeRexServer`), `tmux` (`backends/tmux.ts`), Windows Terminal/consola (`backends/windows.ts`) y backend opt-in **`agy acp`** JSON-RPC 2.0 (`backends/agy-acp.ts`, siempre con `--dangerously-skip-permissions=false` y `shell: false`, más `bridge/agy-server-client.ts` solo loopback). Aliases de launcher `gentle-shell-desktop` y `gentle-shell-server` (`validate.ts`). |
| Puentes de multiplexores | `HerdrAdapter` (`bridge/multiplexer.ts`, `bridge/herdr-discovery.ts`) y **`RexAdapter`** (`bridge/rex-adapter.ts`, descubrimiento con `rex ls`/`block ls`/`process`, propagación de progreso OSC 7501 y OSC 9;4 vía `rp:progress` y eventos live `rex events --all --json`). |
| Cifrado E2E en agentes externos | `BridgedAgentSession` (`herdr-bridge.ts`) y `AgyAcpSession` aplican el mismo cifrado `enc1` bidireccional (sellado de `prompt.open` incl. `PromptContext` y `agent.hello.openPrompts`, descifrado de respuestas/mensajes entrantes, pinning en `agent.history.earlier` y recarga en caliente de `devicePins` desde `machine.key` tras `/rp device re-pair` sin reiniciar `rp-host`). |
| Lectores de transcripts y paginación pre-compactación (`earlier-history.ts`) | **AGY v1.6.4+** (`agy-transcript.ts`, `bridge/agy-normalize.ts`, `bridge/agy-paths.ts`: `update_steps` todos, `ERROR_MESSAGE`, `schedule`, `swarm`/`run_workflow`, subagentes async y ventana por modelo); **Claude Code** (`claude-transcript.ts`); **Codex** (`codex-transcript.ts`). Paginación stateless hacia atrás (`agent.history.earlier`, cursores anclados `off:<byteStart>:<eid>`, tope 180 KB, sin mutar lectores vivos). |
| Respaldo terminal-only (**OpenCode** y otros agentes) | Cuando no existe transcript JSONL estructurado, el puente mantiene detección de estado, contexto de terminal, entrega de prompts y terminal live (`herdr-bridge.ts`, `bridge/external-metadata.ts`). |
| Hooks `PreToolUse`, ciclo de vida y `agy-statusline` | **Claude Code** (`bridge/claude-hooks.ts`, instala en `~/.claude/settings.json` preservando ajustes y hooks ajenos a RP) y **AGY v1.6.4+** (`bridge/agy-hooks.ts`: `gate.agyTools`, aprobaciones editables `overwrite` firmadas con HMAC, `Stop`/`SessionStart` y `bridge/agy-statusline.ts` con `stack_with_default: true` + tee a `piquota`), coordinados por `AgyGateServer` (`bridge/gate-server.ts`). |
| Catálogo y artefactos Brain de AGY | `agy-catalog.ts`: `host.agy_catalog` (modelos, agentes, conversaciones) y `host.agy_artifacts` confinado estrictamente a archivos de primer nivel en `~/.gemini/antigravity-cli/brain/<uuid>/*` (sin `scratch/`, con rechazo de symlinks y `O_NOFOLLOW`), más `compactAgyConversations` y `ask_question` (`bridge/agy-ask-question.ts`). |
| Explorador remoto de archivos | `host.files.list` y `host.file.read` acotados a `roots` y filtrados contra secretos (`files.ts`, `validate.ts`). |
| Memoria persistente Engram | `host.memory.query`: puente endurecido hacia la API HTTP local de Engram (`ENGRAM_URL` o `http://127.0.0.1:7437`, fail-closed por proyecto y bloqueado con `redactContent`) (`memory.ts`). |
| Workspaces y puente `gentle-shell-server` v0.1.39+ | Descubrimiento con caché warm vía `gsd workspace list --json` / `workspaces.json` en `host.dirs` (`workspaces.ts`), y puente JSONL `gentle-shell-server stdio` (`gentle-shell-server.ts`) con handshake `hello` v1 obligatorio para `host.gentle_sessions` (`list` conservando `closed: true` + `capabilities`, `wake`/`undo` vía `attach`, `hibernate`, `close`, `details` sin despertar y redactado, `close_asleep`, `hold` persistente con TTL acotado, `restart_if_idle` en una sola sesión) y `host.gentle_bots` (Private Bots, tareas, respuestas y agenda diaria con confinamiento a `roots`). |
| Exportación de archivos PC → móvil | `host.file_export`: sube archivos validados (hasta 25 MiB) a `POST /v1/blobs` con protección `O_NOFOLLOW`, inode/dev, guard UNC y soporte confinado para artefactos raster de AGY (`file-export.ts`). |
| Terminal interactiva en vivo | `host.term.snapshot` (tail de 32 KiB sin ANSI + ETag) y `host.term.input` con lista blanca de teclas (`terminal.ts`). |
| Túnel HTTP para servidores dev locales | `host.tunnel.http.req` / `.res` / `.chunk`: proxy exclusivamente por loopback a puertos dev descubiertos, filtrando cabeceras sensibles (`tunnel.ts`). |
| Git diff, discard, worktrees y `continueLast` | `host.git_diff`, `host.git_discard`, creación de worktree en `.rp-worktrees/` o continuación de última sesión (`continueLast` → `--continue` / `resume --last`) vía `host.spawn`, y limpieza segura vía `host.worktree.remove` (`git.ts`, `manager.ts`). |
| Telemetría, cuotas (`piquota` v0.17) y ciclo de vida | `activeTask`, `gitDirty`, progreso OSC 7501 / OSC 9;4 (`rp:progress`), uso de contexto, cuotas de IA vía `@j3pf/piquota` v0.17.0 embebido (sparklines, ritmo/pace, burn rate, gasto, `resetCredits`, provenance, recomendación y ventanas `unlimited`) (`quota.ts`) y sincronía bidireccional de cierre de paneles (`host.herdr_close`). |
| Stack embebido de Modo directo | `serve/{index,relay,supervisor,tunnel}.ts`: relay `single-host` y transportes supervisados (`cloudflared`, `cloudflare-named`, `tailscale`, `tailscale-serve`, `lan`, `none`) con reutilización/validación estricta de puerto y sonda `/healthz` HTTPS fijada por certificado. |

---

## Comandos

### Comandos `/rp` dentro de Pi (`src/extension/commands.ts`)

| Subcomando | Descripción |
|---|---|
| `/rp pair <url> <código> [--name N] [--context C]` | Empareja la PC contra un relay remoto, sube la clave pública de máquina (`pubkey` de `machine.key`) para E2E `enc1`, detiene cualquier Modo directo activo y guarda las credenciales en `config.json`. |
| `/rp serve [--tunnel <proveedor>] [--funnel] [--port P] [--host IP] [--tls-cert PEM --tls-key PEM] [--tunnel-token T --public-url URL] [--data-dir ruta] [--name N] [--context C] [--relay-path ruta] [--relay-command cmd]` | Arranca Modo directo (relay embebido + transporte + emparejamiento local) y dibuja el QR v2. Proveedores `--tunnel`: `cloudflared`, `cloudflare-named`, `tailscale`, `tailscale-serve`, `lan`, `none`. Usa `/rp serve help` para ver opciones en terminal. |
| `/rp status` | Muestra estado de conexión, endpoint actual y huella de máquina. |
| `/rp doctor` | Comprueba red, proxy, certificados CA, versión de `gentle-pi` y conectividad al relay. |
| `/rp on` / `/rp off` | Activa o detiene la conexión RP (en `/rp off` detiene el stack de Modo directo y restaura `previousRelay` si aplica). |
| `/rp e2e [on\|off]` | Consulta o activa/desactiva el cifrado E2E (`enc1`) de forma persistente en `config.json` (desactivado por defecto). |
| `/rp gate [auto-detect\|off\|dangerous\|writes\|all]` | Consulta o cambia el modo de autorización móvil. |
| `/rp test` | Envía una prueba de extremo a extremo hacia el relay/móvil. |
| `/rp unpair` | Desempareja la máquina y apaga el stack directo si está activo. |
| `/rp device trust` | Lista los dispositivos cifrados fijados con sus huellas SHA-256 completas. |
| `/rp device re-pair <deviceId>` | Confirma interactivamente el reemplazo de la clave fijada de un dispositivo (desbloquea también sesiones puenteadas sin reiniciar `rp-host`). |

### Comandos CLI de `rp-host` (`src/host/main.ts`)

| Subcomando | Descripción |
|---|---|
| `rp-host run` *(por defecto)* | Conecta al relay por `/ws/host`, atiende RPCs `host.*`, ejecuta el puente de agentes externos y limpia el inbox expirado. |
| `rp-host serve [opciones]` | Inicia el relay embebido y el transporte en primer plano e imprime una línea JSON con `publicUrl`, `port`, `dataDir` y `tunnel`. Opciones: `--tunnel <cloudflared\|cloudflare-named\|tailscale\|tailscale-serve\|lan\|none>`, `--no-tunnel`, `--port <puerto>`, `--host <ip-lan>`, `--tls-cert <pem>`, `--tls-key <pem>`, `--tunnel-token <token>`, `--public-url <https://...>`, `--data-dir <ruta>`, `--relay-command <cmd>`, `--relay-path <ruta>`. |
| `rp-host install` | Instala el servicio de usuario del SO (systemd `--user` / Task Scheduler / launchd) y configura (best-effort) los hooks `PreToolUse` de AGY y Claude Code. |
| `rp-host uninstall` | Elimina el servicio de usuario instalado. |
| `rp-host status` | Imprime en JSON la configuración de host, backends detectados, backend por defecto y agentes lanzados. |
| `rp-host doctor [--json]` | Diagnostica servicio, linger en Linux, rutas de Node/script y carpetas `roots`; devuelve código de salida `1` si hay problemas. |
| `rp-host roots [list \| add <ruta> \| remove <ruta>]` | Gestiona las carpetas de proyectos autorizadas para exploración, lectura, exportación y git desde el móvil. |
| `rp-host init` | Crea un `host.json` por defecto si no existe. |
| `rp-host agy-hook` | Punto de entrada de hooks `PreToolUse`, `Stop` y `SessionStart` de Antigravity CLI (lee evento por stdin y escribe decisión JSON en stdout, con soporte `overwrite` firmado con HMAC). |
| `rp-host agy-statusline` | Puente `statusLine` de AGY (`stack_with_default: true`) que encadena scripts de usuario sin pérdidas, guarda telemetría `0o600` y reenvía en segundo plano a `piquota ingest agy-statusline`. |
| `rp-host claude-hook` | Punto de entrada del hook `PreToolUse` de Claude Code (lee evento por stdin y escribe `hookSpecificOutput` en stdout). |

---

## Modo directo y cifrado E2E (`enc1`)

### Cómo funciona `/rp serve` y `rp-host serve`

Si no dispones de un servidor VPS para el relay, `/rp serve` (desde Pi) o `rp-host serve` (desde CLI) levanta un relay embebido con perfil `single-host` detrás de un transporte supervisado:

1. Genera o reutiliza el par de claves P-256 de la máquina en `machine.key` (permisos `600`).
2. Asigna el puerto (reutiliza `preferredPort` / último puerto directo si está libre; exige puerto estricto con `--port` explícito o `cloudflare-named`), arranca el transporte y escribe `<data-dir>/relay.json` con la `publicUrl` obtenida.
3. Lanza el relay como proceso hijo supervisado hasta que responda `/healthz` (con verificación de huella SHA-256 del certificado cuando se habilita TLS en `--tunnel lan`).
4. Empareja esta PC contra su relay local (guardando `machineId`/`machineToken` en `<data-dir>/machine.json`) y pinta el QR v2:

```text
rp://pair?u=<publicUrl>&c=<código>&k=direct&f=<huella>&n=<nombre>
```

La app fija la identidad del endpoint mediante `k=direct` y la huella `f` antes de enviar credenciales. Si cambia la URL pública de un túnel efímero, basta con volver a escanear el QR sin re-emparejar la máquina.

#### Proveedores de transporte (`--tunnel`)

| Proveedor | Exposición | Requisitos y comportamiento clave |
|---|---|---|
| `cloudflared` *(por defecto)* | Internet pública (URL efímera `trycloudflare.com`) | Sin cuenta ni dominio de Cloudflare. Si `cloudflared` se reinicia con una nueva URL, `onUrlChange` actualiza `relay.json`, `config.json` y el estado en vivo. |
| `cloudflare-named` | Internet pública (URL HTTPS permanente) | Requiere `--tunnel-token` (`RP_SERVE_TUNNEL_TOKEN` / `serve.tunnelToken`, enviado solo por entorno `TUNNEL_TOKEN`, nunca en `argv` ni logs) y `--public-url` (`RP_SERVE_PUBLIC_URL` / `serve.publicUrl`). Aplica `strictPort` cuando se configura puerto preferido. |
| `tailscale` *(o `--funnel`)* | Internet pública (DNS del tailnet) | Usa Tailscale Funnel (`tailscale funnel --bg <puerto>`). Al detenerse cierra de forma acotada con `tailscale funnel --https=443 off` (con respaldo `reset`). |
| `tailscale-serve` | Privada solo dentro del tailnet (HTTPS estable) | Usa `tailscale serve --bg <puerto>` sin exponer el puerto a internet pública; al detenerse ejecuta `tailscale serve --https=443 off`. |
| `lan` | Red Wi-Fi / LAN local (`0.0.0.0`) | Autodetecta IPv4 RFC1918 no virtual (o usa `--host` / `RP_SERVE_LAN_HOST` / `serve.lanHost`). HTTP por defecto (requiere build debug/red local en la app); pasa `--tls-cert` y `--tls-key` (`RP_SERVE_TLS_CERT` / `RP_SERVE_TLS_KEY`) para HTTPS en builds release con sonda `/healthz` fijada al certificado. |
| `none` *(o `--no-tunnel`)* | Solo loopback (`http://127.0.0.1:<puerto>`) | Pensado para pruebas locales en la misma máquina. |

#### Ciclo de vida y restauración de configuración

- El stack directo se detiene de forma limpia (`stopActiveDirect()`) al cerrar la sesión (`session_shutdown`), al volver a ejecutar `/rp serve`, al cambiar a un relay remoto con `/rp pair`, con `/rp off`, `/rp unpair` o ante cualquier error durante el arranque.
- Al apagarse, `config.json` restaura automáticamente `previousRelay` (`relayUrl`, `machineId`, `machineToken`) si existía un relay configurado previamente.
- El flag explícito `--tunnel` en CLI tiene prioridad incluso si `RP_SERVE_TUNNEL` contiene un valor inválido en el entorno.

#### Requisito del binario de `rp-relay`

`@j3pf/rp-relay` **no está publicado en npm**. Para usar Modo directo necesitas disponer de `rp-relay` en el `PATH` o apuntar a una instalación local compilada:

- Descarga una release oficial de [`J3pf/Rp-relay`](https://github.com/J3pf/Rp-relay/releases) (o la imagen de GHCR para despliegue en contenedor), o clona y compila el repositorio localmente (`git clone https://github.com/J3pf/Rp-relay.git && cd Rp-relay && npm install && npm run build`).
- Pasa `--relay-path /ruta/a/Rp-relay/dist/cli/index.js` o `--relay-command <cmd>`, o configúralo de forma persistente en `host.json` (`serve.relayPath` / `serve.relayCommand`) o mediante `RP_RELAY_PATH` / `RP_SERVE_RELAY_PATH` / `RP_SERVE_RELAY_COMMAND`.

Variables de entorno para Modo directo: `RP_SERVE_TUNNEL`, `RP_SERVE_RELAY_COMMAND`, `RP_SERVE_RELAY_PATH` (o `RP_RELAY_PATH`), `RP_SERVE_DATA_DIR`, `RP_SERVE_LAN_HOST`, `RP_SERVE_TUNNEL_TOKEN`, `RP_SERVE_PUBLIC_URL`, `RP_SERVE_TLS_CERT`, `RP_SERVE_TLS_KEY`.

### Cifrado de extremo a extremo (`enc1`)

Cuando el móvil anuncia la capacidad `enc1`, la máquina aplica cifrado bidireccional mediante `src/shared/e2e/` (sin depender de `@j3pf/rp-protocol` y validado contra los vectores compartidos con `Rp-app` y `Rp-relay`), tanto en sesiones nativas de Pi (`Runtime`) como en agentes externos puenteados (`HerdrAgentBridge` / `BridgedAgentSession`: AGY, Claude Code, Codex, OpenCode y Rex):

- **Criptografía e identidad**: `ECDH P-256` + `HKDF-SHA256` (`rp-e2e-v1`) + `AES-256-GCM` con AAD por emisor/tipo/id. Tanto `/rp serve` como `/rp pair` suben la clave pública de máquina (`pubkey` de `machine.key`).
- **Sellado saliente**: `prompt.open` (`title`, `message`, `context.{happening,done,risk,recommendation,ifUnanswered}`, `options[].label`, preguntas de cuestionario `questions[].question`, `questions[].header` y `questions[].options[].label`, más `sealedFor` con un único dispositivo o `sealedViews[]` con vistas selladas por dispositivo y copias `push` cifradas por dispositivo) y `agent.hello.openPrompts`. Los metadatos de enrutamiento (`id`, `kind`, `category`, `danger`, estados y marcas de tiempo) permanecen en claro.
- **Descifrado entrante**: `user.message.text` y `prompt.answer` (`answer.text`, `answer.answers[].text`, `text` y `pendingAnswers` entregadas en `agent.welcome`), rechazando en modo fail-closed degradaciones a texto claro mientras E2E esté fijado, incidencias activas de pin o directorio sin asentar (y bloqueando `agent.control` mientras el cifrado esté bloqueado). Si falla el descifrado de un `user.message`, se responde de inmediato con `user.message.ack` (`disposition: "rejected"`) para que el cliente móvil falle rápido sin esperar timeout.
- **Directorio en vivo, fail-closed y recarga de pines**: `Connection` procesa avisos `agent.devices.update` en vivo y aplica una espera acotada (`armDirectoryWait`, 3 s por defecto) cuando existen pines pero el directorio aún no ha asentado, abortando envíos en lugar de degradar a texto claro ante discrepancias de clave o ausencia de `enc1`. La primera clave se confía al primer uso y puede auditarse o rotarse con `/rp device trust` y `/rp device re-pair <deviceId>`; ante incidencias de pin o re-emparejamiento en la misma sesión, tanto sesiones nativas de Pi como sesiones puenteadas recargan `devicePins` desde `machine.key` automáticamente (`tryRecoverSealFailure`, sin E/S en ruta sana) sin reiniciar `rp-host`.
- **Aislamiento multidispositivo sin texto en claro (`sealedViews[]`)**: cuando existen múltiples dispositivos `enc1` simultáneos, la máquina cifra una vista completa independiente por cada dispositivo dentro de `sealedViews[]` (y su cuerpo `push` cifrado por dispositivo), dejando únicamente un marcador neutro de enrutamiento en el sobre exterior; el relay nunca recibe texto en claro, elimina `sealedViews[]` antes de difundir y proyecta a cada cliente conectado únicamente su propia vista sellada (PROTOCOLO-V2 §10).

---

## Configuración

### Extensión (`config.json`)

Ubicación: `~/.config/rp/config.json` (Windows: `%APPDATA%\rp\config.json`; respeta `XDG_CONFIG_HOME`; permisos `600`). La crea `/rp pair` o `/rp serve`; los valores opcionales son:

```jsonc
{
  "e2e": false,                            // true: habilita cifrado E2E (enc1) con machine.key
  "redactContent": false,                  // true: solo estados/preguntas/respuestas; deshabilita files, export, terminal, tunnel y diffs
  "gate": {
    "mode": "auto-detect",                 // auto-detect|off|dangerous|writes|all (auto-detect: off con gentle-pi)
    "dangerousPatterns": ["\\brm\\s+-[a-z]*r", "\\bsudo\\b"],
    "alwaysAllowTools": ["read", "grep", "find", "ls"],
    "useAnnotations": true,
    "approverWaitMs": 5000
  },
  "mirrorDialogs": true,
  "delivery": { "method": "auto", "interactive": true }, // auto|api|interactive|herdr
  "subagents": "skip",                     // skip|connect
  "hostAutostart": true,                   // false: desactiva comprobación/reparación automática de rp-host
  "inboxDir": null
}
```

Variables de entorno: `RP_RELAY_URL`, `RP_DISABLED=1`, `RP_E2E=1|0`, `RP_CONFIG`, `RP_DEBUG=1`. Flags de Pi: `--rp-off`, `--rp-spawn-id`, `--rp-no-auto-host`.

### Demonio de host (`host.json`)

Ubicado en el mismo directorio que `config.json`. Campos soportados: `roots`, `backend` (`auto|herdr|rex|tmux|wt|console|acp`), `launchers`, `defaultLauncher`, `herdrSession`, `rexServer` (validado sin inyección de flags ni espacios/caracteres de control), `quotaEnabled`, `quotaCommand`, `quotaIntervalSec`, `serve` (`tunnel`, `relayCommand`, `relayPath`, `dataDir`, `lanHost`, `tunnelToken`, `publicUrl`, `tlsCert`, `tlsKey`).

Si no configuras `roots`, `rp-host` autodetecta carpetas habituales (`~/proyectos`, `~/Projects`, `~/dev`, `~/code`, etc.); si no encuentra ninguna, `rp-host doctor` solicita añadir una con `rp-host roots add <ruta>`.

### Autostart del servicio por SO

Tras emparejar la PC, `rp-host install` configura el servicio de usuario:
- **Linux**: `systemd --user` con `PATH` capturado y lingering.
- **Windows**: tarea XML (UTF-16LE con BOM) ejecutada en segundo plano con `conhost.exe --headless` (sin ventanas emergentes ni límite de 72 h, habilitada en batería y con reinicio automático).
- **macOS**: agente `launchd` con `PATH` y logs dedicados.

Al iniciar una sesión de Pi (`session_start`), la extensión verifica el servicio como máximo una vez cada 10 minutos y lo repara o inicia en segundo plano sin bloquear Pi.

---

## Desarrollo y documentación adicional

```bash
npm install
npm run typecheck && npm run build
npm test                # suite completa (unidad + contrato + integración)
npm run test:unit       # excluye pruebas E2E de TUI/tmux/RPC
npm run test:e2e        # TUI real en tmux + gentle-shell/gentle-pi reales
npm run fixtures        # regenera test/fixtures/protocol/*.json
```

> **Nota sobre `dist/`**: Pi instala paquetes Git con `--omit=dev` sin ejecutar compilación, por lo que `dist/` se mantiene versionado junto con `src/`. Ejecuta siempre `npm run build` antes de confirmar cambios.

### Documentación del proyecto

- [INSTALACION](docs/INSTALACION.md) · [ARQUITECTURA](docs/ARQUITECTURA.md) · [PLAN-PLUGIN](docs/PLAN-PLUGIN.md) · [RESILIENCIA](docs/RESILIENCIA.md) · [COMPATIBILIDAD](docs/COMPATIBILIDAD.md) · [QA manual](docs/QA.md) · [Spikes](docs/spikes/README.md)
- Contratos de red en `Rp-relay`: [`PROTOCOLO.md`](https://github.com/J3pf/Rp-relay/blob/main/docs/PROTOCOLO.md) · [`PROTOCOLO-V2.md`](https://github.com/J3pf/Rp-relay/blob/main/docs/PROTOCOLO-V2.md)
- Referencias: [Pi](https://github.com/earendil-works/pi) (`1.5.x`), [gentle-shell / gentle-pi](https://github.com/Gentleman-Programming/gentle-shell) (`^5.0.0`), [gentle-ai](https://github.com/Gentleman-Programming/gentle-ai), [herdr](https://github.com/herdrdev/herdr), Superlogical Rex.
