# Desktop logging

English | [中文](logging.zh.md)

Persistent log collection for the desktop application: installer failures on end-user machines and runtime errors during normal use are written to local JSONL files, and error/warn records are uploaded to a configurable endpoint. Before this system shipped, the NSIS installer left no trace on failure and runtime errors only reached the Electron console, which packaged builds discard.

## Data flow

```
error sources                      local disk                        upload
┌────────────────────┐   ┌──────────────────────────────┐   ┌──────────────────────┐
│ NSIS installer     │──▶│ %APPDATA%/<app>/logs/        │   │ cursor incremental   │
│ main process       │──▶│   installer-<ts>.log         │──▶│ read of error/warn   │
│ renderer (IPC)     │──▶│   main.jsonl renderer.jsonl  │   │ lines → batched POST │
│ host child         │──▶│   host.jsonl host-stderr…    │   │ → DSH_LOG_UPLOAD_URL │
└────────────────────┘   └──────────────────────────────┘   └──────────────────────┘
```

The log root is `app.getPath('userData')/logs` (the installer writes the same directory using the escaped package name, so a fresh install that never starts the app still leaves evidence). Each source owns one JSONL file, which avoids multi-process write contention. Every append is `appendFileSync` with `flush: true`, so the last record before a crash survives.

## Record format

One JSON object per line:

```json
{"time":"2026-09-24T11:30:00.000Z","level":"error","source":"main","pid":4212,
 "message":"…","stack":"…","detail":{"phase":"boot"}}
```

- `source` — `main` (Electron main process), `renderer` (forwarded over the `dsh-desktop:log-record` IPC after payload validation), `host-<name>` (cordis `ctx.logger` warn/error via a file exporter), `host-stderr` (child stderr tee, heuristic level), `installer` (imported NSIS log lines), `crash` (`child-process-gone`), `upload` (upload queue's own diagnostics).
- `stack`/`detail` are optional; `detail` must be JSON-serializable and is redacted recursively before the write.

Installer logs are plain text (UTF-16LE from NSIS), one line per event: `[YYYYMMDDHHMMSS] LEVEL message`. At startup the main process imports ERROR/WARN lines from installer logs it has not seen before (deduplicated by file name + mtime) into `upload-pending.jsonl`, so installer failures upload on the next app launch even though the installer itself never runs again.

## Retention and redaction

- Per-file rotation at 8 MB keeping 3 history files (`main-1.jsonl`, …); the directory is pruned to 64 MB total at startup; the 10 most recent `installer-*.log` files are kept.
- Messages and details are redacted before they touch disk: sensitive key names (`password`, `token`, `secret`, `authorization`, `apikey`, …) have their values replaced with `[REDACTED]`, in both object form and common `key=value` / `"key":"value"` text forms. Long strings and stacks are truncated (8 KB / 16 KB).
- The redaction patterns live in `apps/desktop/src/logging/log-record.ts`; `apps/desktop-host/src/index.ts` carries an inline copy for the host package — change both together.

## Upload

Upload is opt-out and on by default; the application menu exposes an "Upload error logs automatically" checkbox backed by `logs/logs-settings.json`.

- Endpoint: upload is disabled unless packaged with `DSH_DESKTOP_LOG_UPLOAD_URL` (http/https, e.g. `https://collector.example.com/api/desktop/log/upload`); `DSH_LOG_UPLOAD_URL` overrides it for local testing. When `DSH_DESKTOP_LOG_UPLOAD_KEY` is configured, every request carries it in the `X-Desktop-Log-Key` header.
- Only `error` and `warn` records are uploaded, batched at up to 400 records **or 2 MB per `POST`** (whichever is hit first):

```json
{"schemaVersion":1,"kind":"desktop-logs","product":"deepseek-harness-desktop",
 "identity":{"installId":"<uuid>","appVersion":"…","platform":"win32","arch":"x64","locale":"zh-CN"},
 "records":[ …log records… ]}
```

- Semantics are at-least-once. `upload-cursor.json` records a byte offset per file and advances only after a 2xx; failures retry on the next cycle (5-minute interval). Files that shrank due to rotation are re-read from the start — duplicates are possible, loss is not.
- `install-id.txt` holds a random install ID (regenerated only when the logs directory is removed); it identifies one installation, never a person.

## Configuration

| Variable | Scope | Effect |
|---|---|---|
| `DSH_LOG_UPLOAD_URL` | main process | Upload endpoint override; disabled when neither packaged URL nor env override is set. |
| `DSH_LOG_LEVEL` | main process | Disk level for main-owned files: `error`/`warn`/`info` (default)/`debug`. |
| `DSH_DESKTOP_LOG_FILE` | host child (injected) | Host JSONL path; set by the main process automatically. |
| `DSH_DESKTOP_LOG_LEVEL` | host child (injected) | Host exporter level; the main process injects `warn`. |

## User-facing entry points

Application menu → "Open Logs Folder" opens the log directory; "Export Diagnostics…" saves a single text bundle (environment summary plus the tail of every log file) through a native save dialog. The fatal-error dialog copy points at the log file instead of the Electron console.

## Immediate installer log upload (Windows)

At every failure branch of the installer (rejected modes, preflight, extraction, `.onInstFailed`, finish-page launch failure — nine sites) the installer invokes the system-bundled `curl.exe` to POST the whole `installer-*.log` (raw text; emitted BOM-less single-byte, UTF-8 compatible) to `POST /api/desktop/log/upload-raw` (same shared key; the server parses the line format into the same table; upload failures are silent and never affect installation; curl runs with `--ssl-no-revoke` — an unreachable schannel revocation server blocks the handshake synchronously for about a minute and `--max-time` cannot interrupt it). After a **successful installation** the `.onInstSuccess` callback (fires for interactive, silent `/S`, and auto-update installs, right before the installer window closes) uploads the log once more; the log carries `installation succeeded` and `success upload result` terminal lines, without the user ever launching the app (the app-side import keeps only ERROR/WARN lines, so successful installs never produce a second structured record). Note: the new-api side of `/upload-raw` must admit INFO lines, otherwise an INFO-only success payload is rejected by the server with 400 `no uploadable desktop log lines`. The installer keeps its own `logs/installer-install-id.txt` (NSIS and Electron file encodings differ, so the app's install-id.txt is not shared; the server can correlate via IP/time/file name). Upload identity travels as query parameters aligned with the app-side error-log identity: `install_id`, `app_version` (from the `VERSION` define electron-builder passes to makensis; before this fix the never-defined `PRODUCT_VERSION` was read instead, so `app_version` always arrived empty), `platform=win32`, `arch=x64` (hard-coded; x64-only builds), `locale` (BCP-47 name from `GetUserDefaultLocaleName`, empty on failure), and `pid` (installer process id; the server stores 0 when missing or invalid). So even if the user never launches the app after a failed install, the failure log still reaches the server; in the rare finish-page launch-failure-then-retry case the same install_id delivers a failure upload followed by a success upload — both real events.

## Privacy summary

Uploaded content is limited to redacted error/warn records plus coarse identity (install ID, versions, platform). No session content, no credentials, no URLs of user actions. Turning the menu checkbox off stops all uploads immediately; the cursor simply stops advancing and local files are unaffected.

## Code map

- `apps/desktop/src/logging/` — record/redaction (`log-record.ts`), files/rotation (`log-file.ts`), logger + global handlers (`desktop-logger.ts`), upload queue (`log-upload.ts`), installer import (`installer-log.ts`), diagnostics export (`diagnostics-export.ts`), IPC payload validation (`renderer-log-input.ts`).
- `apps/desktop/src/main.ts` — early initialization, `reportFatal` wiring, menu entries, host env injection, IPC handler.
- `apps/desktop-host/src/index.ts` — `uncaughtException` fail-loud persistence and the cordis file exporter.
- `apps/desktop/installer/installer-log.nsh` — NSIS log macros; instrumented call sites in `scripts/installer.nsh`, `installer/lifecycle.nsh`, `installer/pages.nsh`.
- Tests: `apps/desktop/tests/logging.spec.ts`, `apps/desktop/tests/log-upload.spec.ts`.
