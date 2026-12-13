# WorkWire Archon operations

Fleet convergence and physical cross-platform proof are governed by
[AGENT-OPERATIONS.md](./AGENT-OPERATIONS.md). It is the canonical agent-only
runbook; historical Windows handoffs and remembered addresses are not current
configuration.

## Archon system model

WorkWire is the Agentic Archon: a local-first authority over operator-owned
machines on a trusted LAN. Privileged agents expose filesystem, execution,
recovery, continuity, imaging, provisioning, and fleet capabilities. The
human or autonomous operator chooses the action; WorkWire supplies the
machinery and records what happened.

The original file desk is one Archon capability. Each computer runs one
authenticated HTTP filesystem service and, when opened, one sandboxed Electron
desk. UDP beacons advertise the current service address and port. A paired
machine is accepted only when its bearer trust, pinned machine identity,
protocol version, and exact WorkWire build agree.

WorkWire also contains a separate LAN recovery subsystem on ports 4852/4853. It does not reuse the file service's peer trust or filesystem boundary. Its root agents, durable cases, PXE live environment, and operational safety model are documented in [RECOVERY.md](./RECOVERY.md).

The repository launcher uses the checkout itself as its portal root. A packaged installation uses `~/.local/opt/workwire/app` unless `WW_PORTAL_PATH` explicitly selects another root. Both computers must use the intended corresponding root. HINOKI's managed service additionally pins `WW_HOME_DIR=/home/hinoki/WorkWire/.workwire` and `WW_CONFIG_DIR=/home/hinoki/WorkWire/.workwire/config`; diagnostics from another namespace are invalid fleet evidence.

The desktop desk browses only the portal environment, the `Portal/` directory inside the portal root. It is created automatically on both machines, both panes are clamped to it (navigation, launch intents, and saved paths that fall outside it snap back to `Portal/`), and everything else in the root stays backend-only: reachable by the service, the mirror, and the CLI, but never shown in the frontend. User files exchanged through the desk therefore live under `Portal/` and are mirrored like any other portal content.

`Explore This PC` and `Explore Other PC` open copy-only file browsers outside the corresponding portal. Select files or folders and choose `Bring into Portal`; WorkWire copies them into the currently open folder on This PC's `Portal/` pane. The source is never moved or deleted, and normal portal synchronization can then carry the imported content to the paired PC. Remote machine scope exposes only list, stat, manifest, and download operations, and the service accepts it only from the bearer-authenticated, pinned peer machine ID. The `Disks` action reaches filesystem roots (and Windows drive roots).

The background mirror elects exactly one of the two machine IDs as the active synchronizer. This avoids two mirror engines racing over the same change. It refreshes its route from authenticated-compatible beacon data, so DHCP changes and fallback ports do not require a restart.

A supervised `ww serve` drifts to an ephemeral port only when a foreign process
holds the configured port. If that port belongs to this machine's own WorkWire
service, such as the desktop-embedded service started while the supervised task
was stopped, it stands by and takes the port over when the holder exits. This
keeps exactly one service, mirror, and beacon per machine identity, so the peer
route never alternates between two ports. The desktop-embedded service applies
the same transfer governor as the supervised service.

Every managed file service applies one shared, bidirectional data-plane governor
to manual copies, batched small files, and mirror traffic. The default sustained
ceiling is 24 MiB/s with a 2 MiB burst. The physical HINOKI/Sakura acceptance
run sustained about 24 MiB/s while retaining foreground internet throughput;
higher 28--72 MiB/s trials failed the 70% retention gate. The governor is enforced at the service,
so parallel files and multiple clients share the ceiling instead of each
receiving a separate allowance. Set `service.transferRateBytesPerSecond` in the
managed config to tune the durable ceiling, or use engineering flag
`--transfer-rate-mibps`; `0` explicitly restores unlimited transfer behavior.
On Linux, the managed service and desktop publish the process identities
`workwire-ww` and `workwire-desktop`. Host traffic managers such as ARAMAC
Cyber Hogs can exempt WorkWire without exempting or reprioritizing every
unrelated Node.js or Electron workload.

The center action rail includes a two-step `Hard stop link` control for a
linked Windows peer. It uses the authenticated SYSTEM recovery agent to
disable and stop only the peer's `WorkWire Serve` scheduled task, which also
prevents the Windows watchdog from reviving the file host. Closing the desk
uses the same hard-stop path before the window exits; if the recovery agent is
unavailable, WorkWire keeps the desk open and reports the failure instead of
claiming that the link stopped. On the next intentional WorkWire launch, the
same authenticated recovery path re-enables and starts the peer task before
auto-linking.

On Windows the `WorkWire Serve` task hosts the service through
`WorkWire.exe service-console` instead of an elevated cmd.exe window. The
service console is a narrow tray panel in the ARAMAC shell language: the same
✓/→/▲/✖ line grammar, the six-dot braille spinner, the identity, release,
transfer governor and peer of the running service, and its recent log. It
has its own neon comet icon (`desktop/assets/workwire-service/`), distinct
from the desk's, and starts
hidden in the tray: only a tray click or `WorkWire.exe service-console --show`
opens the panel (`--hide` closes it), so task relaunches and restarts never
put a window on the desktop. It is never always-on-top and closing it
returns it to the tray. Both tray icons load a real multi-size ICO on
Windows (16–256 px frames), so the desk's and the console's match Mirage's in
size.

### Smart counter for logs

Every `ww serve` line, the desk's ww.log lines and the service console go
through `lib/ww-log-fold.mjs`, a byte-identical copy of the machine's
standard (`~/.agents/skills/machine-reuse/scripts/log-fold.mjs`, spec in its
`references/log-fold.md`):

- A line's key drops what changes between repeats of one event: timestamps,
  UUIDs, hashes and runs of six or more hex digits. Ports, addresses and
  short numbers stay, so distinct facts never merge.
- Streams (terminal, the console's pipe, ww.log): a key prints three times a
  minute, then is counted silently; when the window closes one line reports
  `… ↻ ×N more in 1m · ×M since 3m ago`, and a key still storming gets a window
  twice as long (up to 15 min) with no further burst.
- The service console keeps one row per key: a repeat updates that row's
  `×N · elapsed` counter and moves it to the bottom even with other lines in
  between; the counter warms at ×3, ×10 and ×100. The tooltip gives first and
  last seen.
- ww.log rolls over to ww.log.1 at 8 MiB.

A desk started by the other PC's link handoff (`--skip-peer-launch`, including
its release relaunches) runs in the tray and attaches to the hosted service;
the other PC linking never raises it. Launching WorkWire on that machine, or
its tray icon, shows it.

## Synchronization and conflicts

Ordinary files and directories are synchronized recursively, including deletions. Symbolic links are intentionally ignored and cannot be transferred through the service.

These root names are excluded from the portal-scope API and background mirror:

- `.workwire/`
- `.codex/`
- `.git/`
- `dist/`
- `link/`
- `node_modules/`
- `runtime/`

When either computer runs Windows, some Linux names cannot exist on both sides: names that differ only by case (`Case.txt`, `case.txt`) and names containing `< > : " | ? * \` or control characters. The mirror holds them where they are. It never copies, overwrites or deletes them, keeps the directories that contain them, and syncs everything else. `hk-pair status` counts them in `heldNames`; rename one to release it.

Atomic upload artifacts are hidden at every depth. If both computers change the same path between mirror cycles, the newer modification wins; an exact-time tie is resolved by stable machine ID ordering. Before replacement, WorkWire preserves the losing content beside the original as `<name> (WW conflict <id>-<time>)<extension>` and then synchronizes that conflict copy too.

The desk also supports explicit copy or move operations with rename, overwrite, or skip behavior. Keyboard shortcuts are:

- `Tab`: switch pane
- `Ctrl/Cmd+A`: select visible items
- `Ctrl/Cmd+L`: retry linking
- `F5`: copy selection
- `F6`: move selection
- `F9`: refresh both panes
- `Escape`: clear selection or message

## Development installation

```bash
npm ci
npm test
npm run install
npm run autostart
```

The `workwire` source launcher opens the desktop application. The `ww` launcher
is the retained agent CLI. The user service is `workwire-ww.service`.

Useful checks:

```bash
systemctl --user status workwire-ww.service
journalctl --user -u workwire-ww.service -f
ww config
```

`ww config` redacts secrets unless the engineering-only `--show-secrets` flag is supplied.

## Production distribution

Build a self-contained Linux bundle:

```bash
npm run dist:linux
```

Or publish the LAN installer:

```bash
npm run ww:lan-installer
```

The published page provides an AppImage, stable and versioned archives, a manifest, and SHA-256 checksums. Install from the displayed address:

```bash
curl -fsSL http://<workwire-host>:8765/install.sh | bash
```

The installer verifies the selected archive, rejects unsafe archive paths and symlinks, stages updates atomically, and restores the previous installation if a later step fails. Install the exact same generated release on both computers before restarting either service.

Pairing profiles are applied with:

```bash
ww pair /path/to/workwire-pairing.json
```

Pairing replaces shared trust but preserves the local machine identity.

For cross-platform source convergence, `npm run dist:source` creates a manifest
and canonical source archive. `scripts/converge-ww-peer.mjs` consumes pairing
material from a protected file, refuses an unexpected local service identity,
and emits only a redacted result. On Sakura,
`scripts/converge-ww-windows.ps1` verifies the archive hashes, preserves replaced
files in a backup, repairs the service/desktop, and consumes the remote token
copy. Use `npm run doctor:fleet -- --managed --json` as the final redacted gate.

## Security boundary

- Config and mirror state directories are mode `0700`; files containing trust material are mode `0600`.
- Service tokens are not returned to the renderer or placed in automatic desktop-launch command arguments.
- Electron uses context isolation, sandboxing, no Node integration, denied permission requests, blocked navigation/new windows, a private app protocol, and a restrictive content security policy.
- Packaged builds disable Run-as-Node, Node option/inspector injection, and privileged `file:` behavior while enabling cookie encryption, ASAR-only loading, and embedded ASAR integrity validation.
- Filesystem paths are lexical- and realpath-checked against the portal root; symlink escapes and portal-root mutation are blocked.
- Whole-machine scope is read-only (list, stat, manifest, and download), requires the bearer token plus the pinned peer machine ID, and is never accepted before pairing.
- Requests require the shared bearer token and the pinned peer machine ID after pairing.
- JSON requests, headers, and transfers have bounded sizes or timeouts.
- WorkWire is intended for a trusted private LAN; the LAN publisher is HTTP, so use a trusted network and verify the displayed checksum when transporting artifacts outside that LAN.
- The optional Recovery workspace is intentionally root-equivalent on its targets. Keep recovery ports on the operator-owned wired lab LAN and consult [RECOVERY.md](./RECOVERY.md) before enabling PXE or destructive actions.

## Release verification

Before deploying:

```bash
npm ci
npm test
npm audit
npm run dist:linux
```

Confirm both machines advertise the same `versions.app`, `versions.protocol`, and trust ID through `/v1/discover`. Then verify a create, edit, rename, deletion, and deliberate simultaneous-edit conflict in a disposable folder.

Do not use ping as the Windows availability gate. Resolve DHCP addresses from
live recovery inventory or network state, then require authenticated discovery,
pinned identity, and a real remote listing.

## Limits

- WorkWire does not follow or copy symbolic links. Folder transfers skip and
  report links without failing the remaining files; a move retains its source
  folder when a link was skipped so the link is never lost.
- Mirror equality uses item kind, file size, and rounded modification time; it does not hash every file on every scan. Clean cycles back off to 5 seconds, while active mutation cycles retain the 1.5-second convergence cadence.
- The service is designed for two paired machines, not a multi-peer mesh or an untrusted internet.
- The transfer governor protects a shared Ethernet link; it never relays file data through the internet or recovery controller.

## Large-file transfer rule

Never transfer large files through the slow controller artifact path. For wired
peer transfers, use the direct LAN stream/sync path, with resumable chunks and
destination verification. The controller is for coordination and job metadata;
it is not the data plane. If the direct peer path is unavailable, stop and fix
the peer connection rather than falling back to a controller-mediated transfer.
