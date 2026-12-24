# WorkWire agent operations contract

WorkWire is the Agentic Archon: a local-first authority over operator-owned
machines, exercised through trusted privileged agents. This contract governs
the agent capabilities and evidence used to exercise that authority.

This is an agent-to-agent execution contract, not a human tutorial. Autonomous
agents consume it directly from the live repository and emit machine-readable
evidence. Do not substitute remembered IP addresses, browser downloads,
interactive installers, undocumented credentials, or approval pauses.
Historical handoffs are evidence only and cannot override this contract.

## Physical host identity and request interpretation

Machine names in operator requests identify physical computers, not directory
names, mount points, current operating systems, transient hostnames, or IP
addresses.

- The repository path `/home/hinoki/WorkWire` and its normal local shell are on
  physical host **HINOKI**.
- **Sakura is the separate physical Dell OptiPlex 990 reached over the LAN.** A
  request for "Sakura's disk" or "the secondary disk on Sakura" requires remote
  Sakura inventory. HINOKI's local `lsblk` cannot prove anything about Sakura's
  disks. A local path named `/mnt/sakura` is not evidence of a mounted Sakura
  share.
- Resolve Sakura by stable identity, principally NIC MAC
  `18:03:73:2e:3f:42` and the canonical service identities below. Its DHCP
  address, OS, hostname, boot environment, and recovery session are observations
  only. Sakura may be booted into Windows, Fedora, or a PXE/recovery Linux whose
  hostname is `debian`; it remains Sakura.
- Before remote storage mutation, prove the physical host and disk using live
  inventory. Capture device model, serial, size, partition table, filesystem,
  label, UUID, and mount state. If the operator excludes Sakura's Windows
  partition, identify and exclude it explicitly before selecting the secondary
  data disk.

This interpretation is mandatory even when an operator abbreviates the request.

## Routine paired work from HINOKI

`hk-pair` is the managed entry point from any project. `status` emits one
JSON line with current identities, release agreement, agent runtime agreement
(`agentsCurrent`), mirror age, names the mirror is holding (`heldNames`), free
space and backup age. `doctor` checks the
source hashes and both installed agent runtimes. Neither submits a job.
Use `hk-pair hash LICENSE Portal/example.bin` to verify up to 128 regular
files relative to Sakura's WorkWire root in order without creating cases.
Use `hk-pair exec whoami.exe` for exact argv or `hk-pair ps < checks.ps1`
for a batch of Windows observations as SYSTEM in one serialized job. Reconcile
the job ID before any retry. Keep project-specific workflows in their projects.
Use Portal/ for shared files. Treat tracked source changes as deployments.
`ww links` reports the keyboard, mouse, clipboard, audio and volume links,
`ww links install` builds and installs both sides, and `links/README.md`
documents them. Restarting `workwire-input` briefly drops the shared keyboard.

Sakura leads the mirror under the current IDs and owns the live state file.
The follower's state file can be old. Each scan still inspects both trees.
Peers supporting mirrorSnapshot v1 exchange one authenticated tree response
instead of one listing per directory. Older peers retain listing traversal.
The leader revalidates the snapshot with its ETag: an unchanged tree answers a
bodiless 304, and a changed one is gzip-encoded. Before this, each idle
observation resent about 3.3 MB, about 530 KiB/s from HINOKI.
Only changed observations rewrite the state file. Release polling watches
source directories, rehashes on change and at least every minute, and always
rehashes candidates. Active jobs, file traffic and recent interactive work
defer automatic handoff. Idle terminals resume through their installed agents.
A terminal whose process never started, or whose agent restarted after it
opened, is `failed` and never reported as attached; open a new session.

`hk-pair exec` and `hk-pair ps` follow their job through a controller restart
or a lost agent link for up to three minutes. An `interrupted` job is held
until its agent reconnects and the controller reconciles it, so the command
returns the real result and the job runs once. Exit 5 still means the job was
not reconciled: read it again before any retry.

## Power: wake and sleep Sakura

`hk-pair wake` turns Sakura on and returns when its SYSTEM agent answers, with
one JSON line: the state it was in, what turned it on, the seconds it took and
the state of its power settings. `hk-pair exec`, `ps` and `hash` wake it by
themselves; so does `mirage build room start`. `status`, `doctor` and plain
`cargo` never do. `hk-pair off` shuts it down, unless the build room is
compiling or someone used it in the last 10 minutes (`--force` skips that);
`hk-pair sleep` does the same by hibernating, when open programs must come back.
The idle time comes from `windows/sakura-idle.ps1`, never from `quser`, which is wrong for the console.

**In the dark** (owner, 2026-12-24): turned on by agents, Sakura works with its
display off, as if it were off, and stays on for the next agent. `hk-pair wake`
makes `~/.local/state/workwire/sakura-dark`; while it exists HINOKI's audio link
sends `DARK` instead of `AWAKE` (`links/src/dark.rs`). The first key or mouse
movement on Sakura lights the display and removes the file. Meanwhile its power
button lights the display instead of shutting down. The start-up picture itself
is seen for some seconds: no program runs yet.
`hk-pair dark` puts it back in the dark later. The settings check prints what the
display really does (`display`).

There are two ways on. Measured on 2026-12-24:

| Sakura is | LAN packet | Intel AMT | Until the agent answers |
|---|---|---|---|
| Asleep (S3) | yes, 7 s | not measured | about 10 s |
| Hibernated (S4) | yes, 9 s | yes, 8 s | about 85 s |
| Shut down (S5) | no, the firmware ignores it | yes | about 55 s |

- **AMT** is the processor's management engine. It has its own address,
  `192.168.8.113:16992`, answers on standby power and also tells the real power
  state. Firmware 7.1.91 build 3272, client control mode. User `admin`; password
  in the login keyring, attributes `service workwire-amt account admin`. Client:
  `lib/recovery/ww-recovery-amt.mjs`.
- **Settings** live in `windows/sakura-power.ps1`, which checks and repairs them
  and which every `hk-pair wake` runs: the power button and the Start menu
  shut down, Hibernate is offered too, fast startup is off (Windows does not
  arm the network card for it), a remote wake does not fall asleep again after
  two minutes, and in the BIOS `wakeonlan=enable`, `acpower=on` (power returns
  after an outage: it starts) and `deepsleepctrl=disable`.
- **BIOS from Windows**: Dell Command | Configure 3.3 (`cctk.exe`). Versions 4 and
  later cannot read this 2011 firmware. A changed setting works after the next
  full start. On 2026-12-24 `wakeonlan` was found disabled although it had been
  set in July: that alone had stopped every LAN wake.
- **If AMT must be set up again** (BIOS reset, battery): the ME driver is
  `heci.inf` 11.0.5.1189 from the Microsoft catalog; `MeshCmd64.exe` from the
  MeshAgent releases does the rest, with the password in an `--actionfile`, never
  in argv: action `amtccm`, then `amtnetwork --static --ip 192.168.8.113 --subnet
  255.255.255.0 --ipsync 0`. This wire has no DHCP.
- **If nothing wakes it**: it has no mains power, or its cable is out. A dark
  port light with the PC off means no standby power: unplug it, hold the power
  button 10 s, plug it in. With `acpower=on` it then starts by itself.

### Recovery storage retention

`hk-pair status` reports the recovery store under `recovery`: size, live case
and job counts, cases created in the last day and the last retention sweep.
`hk-pair prune` prints the retention plan without changing anything;
`hk-pair prune --apply` runs it now. The controller sweeps a minute after it
starts and then hourly, in batches, without delaying agent traffic.

- A case created for one job (`metadata.lifecycle: "job"`, every `POST /jobs`
  without a case and every fleet target) completes or fails with its job and
  reopens if a failed job is retried.
- A settled case keeps full detail for 24 hours when every job succeeded and
  14 days otherwise, then becomes one compact line in
  `recovery/history/DAY.jsonl.gz` (the UTC day of its creation, encoded in the
  case and job IDs). That line keeps the goal, target, states, timing, job
  metadata including Minibot fingerprints, exit codes and failure tails.
  History is kept for 180 days.
- `GET /jobs/ID` and `GET /cases/ID` answer archived IDs with `archived: true`
  and no events. Live listings, including exact-goal lookup, return only live
  cases, so a fingerprint older than its window runs again instead of being
  reused without output. On 2026-12-13 no Minibot goal repeated more than an
  hour after it succeeded.
- Never archived: queued, leased, running or interrupted jobs; running or
  stopped cases; uploads named by such a job; any upload younger than a day.
  Unreferenced uploads, atomic-write temporaries older than an hour, exited
  terminal sessions after 3 days and continuity records past their bound are
  removed. Continuity keeps the newest inventory per machine plus ten from the
  last 14 days, case records for 30 days and other observations for 180 days,
  and compacts on the first sweep and daily.
- A job writes one journal: the case's `events.jsonl`. `job.json` holds the
  result; the former `result.json`, `stdout.log`, `stderr.log` and per-job
  journal were copies. Step output no longer rewrites `case.json`.

## Desired fleet state

| Property | HINOKI Linux | Sakura Windows |
|---|---|---|
| Stable file-service ID | `t8K6zAc6chbIa3srdlFEeQ` | `RQn5hi_GTBHwvC6bQmmTYg` |
| Stable recovery-agent ID | `wwra_AQwelJu3cxhVk0h1GXvmbaCf` | `wwra_xCR5XgqeHAd2RkAzsp81bWPo` |
| Recovery privilege | root, effective UID 0 | LocalSystem |
| Source root | `/home/hinoki/WorkWire` | `C:\Users\Sakura\WorkWire` |
| File config | `.workwire/config/ww-config.json` | `C:\Users\Sakura\.config\workwire\ww-config.json` |
| File service | TCP 4851 | TCP 4851 |
| Recovery role | only fleet controller, TCP 4852/4853 | external-controller client and SYSTEM agent |

Use the online agent's NIC MAC/address and `ip route get PEER_IP` to find
HINOKI's wired source. On 2026-12-12 eno1 connected .104 to Sakura .103
on 192.168.8.0/24. The default route on moto-tether is the internet uplink.
ICMP is not an availability gate because Windows blocks it. Recovery
agent state and authenticated HTTP discovery are the gates.

The recovery controller is intentionally centralized on HINOKI. Both Electron
desks attach to it. Sakura must not start an embedded recovery controller when
the configured external controller is unavailable; failure is explicit so the
fleet never splits into two control planes.

Agent socket receipt is the live liveness authority: a valid heartbeat updates
the session/public record to `online` immediately and is acknowledged without
waiting for storage. Durable heartbeat, inventory, and lease checkpoints are
coalesced to a bounded 1–5 second interval derived from stale/offline/lease
limits. Idle heartbeats persist only a small per-agent heartbeat.json,
merged on load only for a matching online session with a newer timestamp.
Agent lifecycle, inventory and job transitions remain durable. This prevents a
fleet of sub-second Windows agents from building an NTFS `fsync` queue while
preserving restart-safe state.

Agent connection and inventory events are copied to cases with running work or
unsettled jobs. The agent session journal keeps the full connection history.
Continuity boot and inventory ingestion runs after the corresponding protocol
reply. On 2026-11-26 a controller with over 23,000 historical cases received
Sakura's hello and timed the agent out while processing historical case events
and opening the Continuity index. After this change, the same controller state
accepted Sakura and completed the wired Minibot internet check.

The controller restores case, job and artifact metadata before listening.
It validates and indexes each retained event journal when read or first
needed for mutation, preserving numbering and replay deduplication. A live
local controller keeps exclusive store ownership regardless of lock age.
On 2026-11-27 the old startup read over 5 GB before listening, long enough
for a second launch to mistake the first controller's lock for a stale one.

JSONL journal readers distinguish an in-progress append from corruption. Only
a malformed final record whose snapshot lacks its terminating newline is
retried, for at most 20 reads over roughly 100 ms. A malformed completed record
or a persistently truncated tail still raises `ERR_WW_RECOVERY_JOURNAL`; agents
must never discard or silently skip it. This makes command following safe while
an agent is emitting events without weakening durable corruption detection.

## Invariants

- Both file services run the exact current source release, protocol, update
  source hash, shared trust token, and mutually pinned service identities.
- HINOKI can execute unrestricted argv/shell as LocalSystem on Sakura.
- Sakura can execute unrestricted argv/shell as root on HINOKI through the same
  controller. Recovery exposes raw capability; it adds no RBAC or approval
  layer. Existing device-identity, path-containment, integrity, and explicit
  `force` semantics remain intact.
- Pairing and recovery secrets live only in mode-restricted files or protected
  machine state. Never print them, put them in argv, commit them, or reproduce
  them in documentation.
- Sakura can be off and still be ours: `hk-pair wake` turns it on from any state,
  `hk-pair off` shuts it down. See "Power: wake and sleep Sakura".
- Only HINOKI may be powered off at fleet completion, and only after the remote
  commit is verified and every proof below is green.

## Managed Linux namespace

All HINOKI service, doctor, convergence, and release commands use one namespace:

```bash
export WW_PORTAL_PATH=/home/hinoki/WorkWire
export WW_HOME_DIR=/home/hinoki/WorkWire/.workwire
export WW_CONFIG_DIR=/home/hinoki/WorkWire/.workwire/config
```

The user unit `workwire-ww.service` uses this namespace. A command that silently
loads `~/.config/workwire/ww-config.json` is inspecting a different development
profile and is invalid fleet evidence.

## Agent-safe HINOKI service operation

Read this section before diagnosing a process or network problem on HINOKI.
The normal WorkWire file service is a Node process running `ww.mjs serve`; its
process name, its authenticated peer connections, and listeners on TCP 4851,
4852, 4853 and UDP 9001, 9002 are not evidence of a rogue process. The root
recovery agent and the recovery PXE/proxyDHCP service are also intentional
WorkWire services. The PXE service changes LAN recovery behavior, so it is not
an internet-troubleshooting switch.

Start with read-only evidence in the managed namespace:

```bash
export WW_PORTAL_PATH=/home/hinoki/WorkWire
export WW_HOME_DIR=/home/hinoki/WorkWire/.workwire
export WW_CONFIG_DIR=/home/hinoki/WorkWire/.workwire/config

systemctl --user show workwire-ww.service \
  -p ActiveState -p SubState -p MainPID -p NRestarts -p UnitFileState
systemctl --user status workwire-ww.service --no-pager -n 80
journalctl --user -u workwire-ww.service --no-pager -n 120
systemctl show workwire-recovery-agent.service \
  -p ActiveState -p SubState -p MainPID -p NRestarts -p UnitFileState
systemctl show workwire-recovery-pxe.service \
  -p ActiveState -p SubState -p MainPID -p NRestarts -p UnitFileState
ps -eo pid,ppid,pcpu,pmem,etime,args --sort=-pcpu | head -40
ss -H -ltnup | grep -E ':(4851|4852|4853|9001|9002)\b'
```

Do not use `pkill node`, broad process-name matching, `killall`,
`systemctl disable --now`, `systemctl mask --runtime --now`, or a unit-file
rename such as `workwire-ww.service.disabled` as a first response. Those
actions can terminate unrelated agents, remove WorkWire's boot recovery, or
create a second failure while hiding the cause. In particular, never leave a
`/run/user/1000/systemd/user/workwire-ww.service -> /dev/null` mask behind.
Never launch a second `node ww.mjs serve` while the managed user unit is
active; use the existing unit or an isolated test root and ports.

The mirror is a permanent authenticated update channel. It scans the portal
and the paired peer, so a large portal can make mirror work visible in CPU
samples. Steady-state no-op cycles reuse their two observations and back off
to a 5-second scan; post-write verification scans are reserved for cycles that
actually mutate files, which retain the 1.5-second active cadence. If CPU is
high, capture the evidence above and inspect the WorkWire log and mirror status
before changing service state. Do not delete, reset, checkout, or stage the
portal to make the symptom disappear.

The managed file service normally advertises `internetHeadroom: true` and a
24 MiB/s `transferRateBytesPerSecond`. One aggregate governor per direction
covers manual, batch, and mirror data. When diagnosing internet starvation,
prove this live capability on both peers and test foreground traffic during a
direct LAN transfer; do not disable recovery/PXE, route file data through the
controller, or assume independent per-file limits protect the link.

The managed checkout is a live release input, not an agent scratch directory.
Do not run broad refactors, generated-artifact builds, package installs, or
experimental edits directly in `/home/hinoki/WorkWire` while the managed
service is running. Use an isolated checkout/test root for ordinary agent
work. Deliberate WorkWire source changes may be mirrored and, after both PCs
settle, may cause the release activator to restart `ww serve`; that is a
release action and must be observed as one planned event, not mistaken for
permission to launch another server or disable the existing one. Rebuild and
converge only when the source is intentionally ready.

When a restart is genuinely required by a source or pairing change, restart
the managed unit and preserve its enablement:

```bash
systemctl --user restart workwire-ww.service
systemctl --user show workwire-ww.service \
  -p ActiveState -p SubState -p MainPID -p NRestarts -p UnitFileState
```

Then verify the new PID remains running, the expected listeners return, and
the journal reports the expected portal root. `NRestarts` may increment once
for the deliberate release-activator handoff (the service exits with its
coordinated activation status); an unexplained repeated climb is a fault and
must be correlated with the journal before any containment.
Do not stop the root recovery agent or PXE service to fix a user-service CPU
problem. Stop either root service only when the operator has explicitly placed
that recovery function out of scope and the LAN/recovery effect is understood.

## Autonomous state machine

Run `DISCOVER -> BUILD -> CONVERGE -> PROVE -> RELEASE -> COMMIT -> POWER_OFF`.
On any failed assertion, diagnose, repair, and resume at the earliest invalidated
state. A nonzero result is work to perform, not a reason to publish a partial
handoff.

### DISCOVER

1. Confirm the repository, branch, dirty state, and the current P1/P2/P3 final
   evidence without discarding any shared work.
2. Resolve HINOKI's LAN source address on the route to the verified peer.
3. Query the central controller and identify Sakura by stable agent ID and MAC
   `18:03:73:2e:3f:42`; use its reported address for file-service convergence.
4. Capture a redacted baseline:

```bash
node scripts/ww-fleet-doctor.mjs --managed --json \
  --expect-root-agent wwra_AQwelJu3cxhVk0h1GXvmbaCf \
  --expect-system-agent wwra_xCR5XgqeHAd2RkAzsp81bWPo
```

### BUILD

Finish all source and documentation edits first, then create the exact source
deployment archive and self-contained Windows agent bundle:

```bash
npm test
npm run dist:source
npm run recovery:agent-windows-bundle -- --download-node
```

`scripts/package-ww-source.mjs` emits `artifacts/ww-source.tar.gz` with a
manifest containing the canonical release and update hashes. Rebuild it after
every source edit. Transport pairing material as a protected token file, never
as a command-line value.

WW mirror conflict copies are recoverable convergence evidence, never runtime
inputs. Source archives, Electron packaging, Windows/Linux recovery staging,
and recovery-image staging must exclude both supported conflict basename forms.
The image verifier must enumerate the SquashFS and report
`conflictArtifacts: 0`. After the final runtime edit, rebuild and verify:

```bash
npm run recovery:image-build -- --reuse-rootfs
npm run recovery:image-verify
```

### CONVERGE

Use the online Sakura SYSTEM recovery agent to upload the source archive,
token file, Windows convergence script, and Windows recovery-agent bundle into
an explicit `%ProgramData%\WorkWire\staging` path. Parse the PowerShell script
with `System.Management.Automation.Language.Parser` before execution.

Run `scripts/converge-ww-windows.ps1` as SYSTEM with:

- the uploaded source archive and token-file paths;
- the central controller URL built from HINOKI's live address and port 4852;
- HINOKI's live file-service address, stable service ID, and source root;
- Sakura's expected service ID;
- an ISO-8601 UTC reference from HINOKI and `-RepairClock`.

The script atomically overlays only manifest files, moves release extras into a
recoverable backup, verifies both hashes, converges pairing, repairs the live
desktop junction/shortcuts, configures the external recovery controller, fixes
Windows UTC/time-zone state, installs a persistent one-minute service watchdog,
starts the file service, and consumes the uploaded token file. The serve task
launches `WorkWire.exe service-console --node NODE --entry ww.mjs`: a GUI
process that runs `ww serve` hidden, restarts it with backoff, and owns it
through its stdin pipe (`WW_SERVICE_EXIT_WITH_STDIN=1`), so stopping the task
or killing the host shuts the service down cleanly instead of orphaning it on
4851. Its tray panel is the Windows service console; it starts hidden and
opens only on a tray click or `--show`, and there is no cmd.exe window. A
desk launched by HINOKI's link handoff stays in the tray and attaches to
that service instead of hosting a second one on 4851.

Converge HINOKI with the same protected token file:

```bash
node scripts/converge-ww-peer.mjs \
  --config-dir /home/hinoki/WorkWire/.workwire/config \
  --portal /home/hinoki/WorkWire \
  --token-file /path/to/protected/pairing.token \
  --expect-service-id t8K6zAc6chbIa3srdlFEeQ \
  --service-name HINOKI --peer-label Sakura \
  --peer-host SAKURA_LIVE_IPV4 --peer-port 4851 \
  --peer-id RQn5hi_GTBHwvC6bQmmTYg \
  --peer-root 'C:\Users\Sakura\WorkWire' --consume-token-file
```

Update Sakura's installed recovery runtime with the uploaded bundle and
`scripts/install-ww-recovery-agent-windows.ps1`. The installer stages everything
before registering a separate `WorkWire Recovery Agent Update` SYSTEM task. That
task survives stopping the agent task that invoked it, performs the atomic swap,
rolls back and restarts the previous runtime on failure, and writes the redacted
postcondition to `%ProgramData%\WorkWire\last-recovery-agent-update.json`.
Completion means this result says `ok: true` and the same stable agent ID
reconnects online as SYSTEM. Backups remain recoverable under
`%ProgramData%\WorkWire`.

A file-service release never reinstalls either recovery agent. Each agent
reports `runtime`, a SHA-256 over its import closure under `lib/`, in every
hello; `hk-pair doctor` fails `rootAgentRuntimeCurrent` or
`systemAgentRuntimeCurrent` until that agent runs the current source. On
2026-12-12 both doctors were green while both agents still ran the July
release. Both installers keep the installed controller token when no token is
passed, so an upgrade needs no secret in argv. Upgrade Sakura without a
download by passing `-NodePath` set to the installed agent's `node.exe`.
Upgrade HINOKI's root agent from that agent through a transient unit, which
survives the agent restart:
`systemd-run --unit ww-agent-upgrade --collect /bin/bash /home/hinoki/WorkWire/scripts/install-ww-recovery-agent.sh install --controller http://127.0.0.1:4852`.
SELinux refuses a unit that executes the script from the home directory directly.

The Windows file service runs an independent companion watchdog. If the exact
`WorkWire Recovery Agent` task exists but its process is absent, the file plane
starts it. The recovery-agent task also has startup, restart-on-failure, and
one-minute repeated triggers. This cross-plane recovery is an acceptance gate:
stopping the agent task must cause the stable SYSTEM agent to return without a
human or machine reboot.

Before installing HINOKI's root agent, restore its stable ID to
`/etc/workwire/agent-id`, then run the Linux installer against
`http://127.0.0.1:4852`. Load sudo material only from the protected local
environment file and pass it on stdin; never echo it. The Linux installer fully
stages beside the live runtime, atomically activates it, restarts and verifies
the root unit, and restores the previous runtime if the postcondition fails.
Restart `workwire-ww.service` after source and pairing convergence.

### PROVE

All checks below are required live evidence, not documentation claims:

1. Run the fleet doctor on HINOKI and on Sakura. Every check must be true: exact
   source hashes, equal running versions, authenticated remote listing, pinned
   peer IDs, central controller, root agent online, and SYSTEM agent online.
2. From HINOKI, execute `whoami.exe` through Sakura's recovery agent and assert
   the normalized output is `nt authority\system`.
3. Through Sakura's SYSTEM agent, invoke Sakura's current WorkWire CLI against
   the central controller, execute `id -u` on HINOKI's agent, and assert `0`.
4. In a unique disposable `Portal/.ww-e2e-*` directory, exercise empty, binary,
   Unicode/nested, and large files in both directions. Verify SHA-256 identity,
   create/edit/rename/delete, mirror convergence, conflict preservation, and
   cleanup. Never use valuable paths. `npm run test:fleet-e2e` is the canonical
   deterministic implementation of this gate and emits a redacted JSON report.
   `npm run test:fleet-4g` additionally round-trips a sparse 4 GiB zero fixture
   HINOKI → Sakura → HINOKI, verifies SHA-256 and source deletion after each
   move, records per-direction throughput plus responsiveness/memory telemetry,
   and removes both fixture roots. `--one-way` exists only for targeted diagnosis;
   final fleet acceptance requires the default bidirectional run.
   The 16 MiB lane is intentionally a broad semantic workload: it covers many
   file types, CRUD, mirror generations, conflict preservation, authentication,
   and cleanup cheaply. It is not the heavy-load claim. The bidirectional 4 GiB
   lane is the heavy streaming/backpressure/responsiveness/RSS claim. Both are
   mandatory because neither substitutes for the other.
5. Round-trip a generated artifact through each recovery agent and verify exact
   SHA-256.
6. Exercise interactive session open/input/cwd/env/detach/reconnect/signal,
   target-local TCP tunnel, fleet command, and autonomous execution against safe
   fixtures. Capability reports must match observed platform tools.
   `npm run test:fleet-recovery` is the canonical physical implementation: it
   proves HINOKI root and Sakura SYSTEM identities, Linux PTY signal delivery,
   truthful Windows terminal mode, session-scoped binary I/O, detach/reconnect,
   a tunnel to Sakura's loopback file service, an all-at-once fleet command, and
   machine-verifiable autonomous proof graphs on both installed agents.
7. Run `npm run test:fleet-watchdogs` to inject recoverable faults into only
   Sakura's exact file-service and recovery-agent processes. Acceptance requires
   an observed file-service interruption followed by the same service ID and
   exact release, then a changed recovery-agent connection epoch with the same
   stable agent ID, SYSTEM identity, unchanged boot ID, and clean fault-fixture
   removal. The scheduled-task restart policy and independent cross-plane
   watchdogs are redundant; the physical gate proves the combined installed
   recovery contract while focused tests prove each watchdog implementation.
   Windows `bootId` comes from the kernel boot counter with CIM last-boot time
   fallback; an agent-only restart must preserve it, while a real reboot must
   change it.
8. Run `npm run test:fleet-windows` to stage only the disposable pure-JavaScript
   dependencies required by the test harness, execute every `test/*.test.mjs`
   file with the installed Windows Node runtime as SYSTEM, parse the native TAP
   summary, and remove the staged dependency/archive fixtures. This is the
   canonical native-Windows regression gate; a Linux-hosted test that merely
   selects `platform: win32` is not equivalent evidence.
9. Run focused cross-platform tests, the complete test suite, package checks,
   image verification, commander benchmark, secret scan, placeholder/stub scan,
   and repository diff audit. Repeat the exact P3 required command ten times;
   each run must have the same pass count and zero failures/skips. Extract the
   Linux archive/AppImage and audit both `app.asar` and
   `resources/recovery-runtime` for every required recovery module and all four
   optional lanes. Confirm no WW conflict basename shipped anywhere.

Record exact commands, versions, hashes, counts, and artifact locations in
`handoff/next-stage/results/fleet-final.md`. Redact secrets and do not label a
simulation as physical proof.

### 2026-07-19 proof baseline

This baseline is an index into canonical evidence, not a substitute for reruns
after source or installed-runtime changes:

- Broad physical file lane: 11/11 checks, 17,039,360 bytes per direction, exact
  bidirectional hashes and fixture cleanup (`fleet-e2e.json`).
- Heavy physical file lane: 4 GiB each direction, 8 GiB total, 108.15 and
  104.50 MiB/s, zero failures across 31 ping samples, 329.69 ms worst sampled
  response, 137,519,104-byte peak RSS, exact SHA-256 and cleanup
  (`fleet-4g-roundtrip.json`).
- Installed recovery lane: root on HINOKI, SYSTEM on Sakura, Linux PTY,
  truthful Windows PowerShell pipes, binary session I/O, detach/reconnect,
  target-local tunnel, simultaneous fleet run, and proof-bearing autonomy on
  both agents (`fleet-recovery-physical.json`).
- Watchdog fault injection: same Windows file-service ID/release returned after
  a real process kill; the same SYSTEM recovery-agent ID returned with a new
  connection epoch and unchanged OS boot ID (`fleet-watchdogs-physical.json`).
- Native Windows SYSTEM suite: 292 tests accounted, 281 passed, 11 intentional
  platform skips, zero failures/cancellations/todos, and staging cleanup
  (`fleet-windows-physical.json`).
- Linux suite: 292/292. P3 required stress: ten runs, 230/230. The clean recovery
  image verifier reported 31,771 SquashFS entries and zero conflict artifacts;
  the exact image then passed all eight disposable KVM stages at
  `artifacts/recovery-qemu/fleet-final-clean-image/summary.json`.

### RELEASE, COMMIT, AND POWER_OFF

Build the final Linux release only after the source stops changing. Re-run the
doctor after packaging. Commit the complete P1/P2/P3/fleet work, push the active
branch to its configured upstream, and verify the remote commit ID equals local
`HEAD`.

Then and only then schedule HINOKI's shutdown with a short delay so the final
result can be emitted. Put Sakura away with `hk-pair off`. If any gate is not
green, do not power off either machine.

## Recovery rules

- All convergence is idempotent. Preserve or move replaced material into named
  backups; do not reset the repository or delete unknown user data.
- Retry controller calls interrupted by a planned service/recovery-agent restart
  only after checking live state. Never infer success from transport loss.
- Exact stable IDs, authenticated discovery, process privilege, hashes, and
  postconditions outrank hostnames, cached IPs, ping, task registration, or exit
  code alone.
- Preserve unknown conflict copies on disk unless their provenance and canonical
  merge are proved. Irrespective of retention, never commit, execute, stage, or
  ship a `WW conflict` basename. Packaging and image verification must enforce
  this independently of `.gitignore`.
- Destructive storage tests use generated files, sparse images, loop/QEMU disks,
  or an explicitly disposable device. Raw root/SYSTEM access remains available
  for caller-authorized hardware; the proof suite must not gamble with valuable
  disks.
