# Fleet final — stable release and physical two-machine proof

Completed 2026-07-19 (America/Santiago). This is the authoritative final record
referenced by `p3-final.md` and `docs/AGENT-OPERATIONS.md`. All evidence below
was produced against the exact shipped release with both physical machines
(HINOKI Linux, Sakura Windows) live on the LAN.

## Final release identity

Release: `0.1.0+ww1.2a95d730b96d`, hash scheme `ww-release-v6`, release hash
`2a95d730b96d860704d79ea1485892b09e48f5effd01d036136776ed182a141e`, update
source hash `14eed1bef8ff8c955e86e6de8935c0b0942157fca5804dd105204afa9d4b881f`
(`ww-update-source-v2`, 278 source files).

Two earlier same-day candidates existed: `298e056bfd73` passed the identical
gate battery, after which recording its evidence into the hashed `docs/` tree
changed the source hash. The source was then frozen, rebuilt as
`2a95d730b96d`, reconverged onto Sakura, and every gate re-executed against
the shipped bits below. (The first `298e056bfd73` evidence capture was also
lost to a desktop mirror reconciliation; the gate scripts report on stdout
only — `--output` is not a supported flag.)

Linux distributables (`dist/ww/`):

- `WorkWire-0.1.0-ww1.2a95d730b96d-linux-x64.tar.gz`, 126,331,787 bytes,
  `ab93cccfcabf9d5c8e6e697c6d80db390cb75fe4a6f3a0b253c9f37f1828bea9`
- `ww-linux-x64.tar.gz`, byte-identical alias, same size and SHA-256.
- `WorkWire-0.1.0-ww1.2a95d730b96d-linux-x86_64.AppImage`, 128,076,912 bytes,
  `47cd7a861ccd33ea91cdb6efa137eb0cf457ec0c03b99ce10b00cc27a3b4dd55`
- Source archive `artifacts/ww-source.tar.gz`, 1,922,829 bytes,
  `0c94214fd0fd923935a2ecd9fb188bad62b11966c082f2eeb8fa7386ade5321a`

Package audit: `app.asar`
`0f734c55c2e626d08a04235e24642ab5d7a62d63b0263e9e568dfca9e2c999d6` is
byte-identical between the archive and the AppImage; 154 asar entries include
every required recovery module (fleet, interactive, console, autonomy-next,
capabilities, next-stage adapters, atomic) and all four optional lanes
(continuity, sync, imaging, salvage); the embedded `package.json` reports
version `0.1.0` with `ww-release-v6`; `resources/recovery-runtime` (139
entries) carries the optional lanes and the physical gate scripts; zero
`WW conflict` basenames anywhere in either package.

## Active recovery image

`/home/hinoki/.config/workwire/recovery/boot/live`, rebuilt 2026-07-19 with the
final recovery runtime; `sha256sum -c SHA256SUMS` passes for all four artifacts:

- `filesystem.squashfs`, 745,324,544 bytes,
  `888968e7c39f5a18ecbfc67168b41626a3c0fbb5f22eac29720ce940c8d4b3f7`
- `initrd.img`, 66,348,111 bytes,
  `97b806aa6a0a22940f67ae89b386540961799532cf01202cf2b3b517f2c13cdf`
- `vmlinuz`, 8,222,656 bytes,
  `6a25a32d27db1782ac2ca74d714115150aca1923e11485c60b3fadd59c3ece14`
- `workwire-recovery.iso`, 839,909,376 bytes,
  `0f56dc5af722a1dd5793c0fa7511df10e058b148012915156b3c074295134b7b`

The image manifest declares 124 typed recovery actions. The disposable KVM
harness result for this image line is
`artifacts/recovery-qemu/fleet-final-clean-image/summary.json` (`ok: true`, all
eight stages, stable agent identity across reboot, WorkWire-issued poweroff).

## Fleet convergence

- Convergence used only the agent transport: source archive, bare pairing
  token file, and `converge-ww-windows.ps1` uploaded via `recovery put`, the
  archive SHA-256 verified on the Windows side before execution, then run as
  SYSTEM. No browser download, interactive elevation, or plaintext credential
  outside protected state was used. Replaced material was preserved under
  `C:\ProgramData\WorkWire\backups\source-20260719-211012-696497df`.
- HINOKI service identity `t8K6zAc6chbIa3srdlFEeQ`; Sakura file-service
  identity `RQn5hi_GTBHwvC6bQmmTYg`; Sakura SYSTEM recovery agent
  `wwra_xCR5XgqeHAd2RkAzsp81bWPo`; HINOKI root recovery agent
  `wwra_AQwelJu3cxhVk0h1GXvmbaCf`; central controller
  `http://192.168.8.104:4852`.
- `scripts/ww-fleet-doctor.mjs` after packaging: all 13 checks true, including
  pairing-token convergence, pinned peer identity, both file services
  reachable and authenticated, both sides running the current source with
  equal versions, current update source on both, controller reachable, and
  both agents online.

## Physical gate evidence (final release `2a95d730b96d`)

Canonical machine-readable evidence, all `ok: true`, both sides reporting
`0.1.0+ww1.2a95d730b96d` where the gate records versions:

- `fleet-e2e.json` (2026-07-20T01:11Z, 25.8 s): 11/11 checks, 17,039,360
  bytes per direction, bidirectional exact hashes, remote CRUD,
  move-deletes-source, rename conflict policy, mirror convergence and
  generation barrier, simultaneous-conflict preservation, wrong-token
  rejection, fixture cleanup.
- `fleet-recovery-physical.json` (2026-07-20T01:12Z, 46.0 s): HINOKI root PTY
  (`id -u` = 0) and Sakura `NT AUTHORITY\SYSTEM` PowerShell, binary session
  files, detach/reconnect, target-local tunnel, all-at-once fleet identity,
  and completed autonomy cases with proved actions and exported procedures on
  both agents.
- `fleet-4g-roundtrip.json` (2026-07-20T01:16Z): 4 GiB each direction,
  8,589,934,592 bytes total, 57.39 MiB/s HINOKI→Sakura and 63.86 MiB/s back
  (run concurrently with the desktop fleet workload), matching SHA-256 both
  ways, both move sources deleted, 49/49 pings during load with 291.20 ms
  worst round trip, 142,454,784-byte peak RSS, full cleanup.
- `fleet-watchdogs-physical.json` (2026-07-20T01:18Z, 97.0 s): forced kills of
  Sakura's file service and SYSTEM recovery agent; the same file-service
  machine ID and release returned via the watchdog, and the same stable agent
  ID returned with a changed connection epoch and unchanged OS boot ID.
- `fleet-windows-physical.json` (2026-07-20T01:20Z, 109.4 s): native Windows
  suite executed as SYSTEM with Node v22.23.1 on Sakura — 58 files, 292 tests,
  281 passed, 11 intentional platform skips, 0 failed/cancelled/todo, staged
  fixtures cleaned up.

## Software test totals (final source)

- Full Linux suite: 292 passed, 0 failed, 0 skipped.
- P3 required command nerve: ten consecutive full repetitions, 230/230, zero
  failures or retries.
- Commander benchmark (`p3-commander-benchmark.json`): registration to
  all-online 833.07 ms; all-at-once fleet run 253.93–415.66 ms; bounded
  288.09–353.92 ms; canary 274.39–397.58 ms.

The dated proof-baseline bullets in `docs/AGENT-OPERATIONS.md` are an index
recorded before this final rebuild; where numbers differ, the canonical
evidence files listed above are authoritative.

## Doctrine

Both machines remain running; Sakura is never S5-powered-off per
`windows/WINDOWS.md`. Operating procedure, acceptance, and recovery rules live
in `docs/AGENT-OPERATIONS.md`. No secret appears in this record; protected
local state is the only credential source.

## Paired infrastructure update, 2026-12-12

This entry covers a managed source handoff. The July installer, watchdog
fault-injection, boot-image and 4 GiB results above remain historical.

* Source commit `faace8b`, version `0.1.0+ww1.19b24f3b4afc`.
  Release SHA-256 `19b24f3b4afc47596e2e06fd63fa2e86ec9066be209328ddd9c41773b43e744a`,
  update SHA-256 `c5f0362221fc950e283266f9610482ce65c812fa614cd8d8dfe91e590130f348`.
  `npm test` passed 371/371 on Linux with Node 22.22.2.
  `npm run dist:source` in the isolated checkout emitted 380 files,
  SHA-256 `3ff558178389241447c55480cf8ffa7789b5926e9b239efecaef3894012809fa`.
  The archive listing contained no mirror conflicts or ad hoc transfers.
* The permanent mirror delivered the source. The first release guard waited
  on an invalid offline target from August. We left its durable queue intact,
  limited the gate to offers that connected agents could accept, checked
  quiescence and restarted only the managed user unit after both source
  hashes matched. Seven attached terminals resumed with their original IDs.
* `hk-pair status` and `hk-pair doctor` work from other projects.
  Use `hk-pair hash` for bulk verification and `hk-pair ps` for related
  Windows observations. Both use the existing managed profile.
* Against 19,085 cases, one exact-goal request returned 335 bytes in 7 ms.
  Listing all cases for that agent took 376 ms and returned 6,349,724 bytes.
  Both selected the same case. One scheduled workspace exchange after the
  change created zero verification jobs versus ten before. Other work in
  those exchanges differed, so elapsed times are not directly comparable.
* In the first rollout, 14,815 entries required 2,302 legacy requests
  (2.73 s via loopback). The new walker took 201–225 ms warm before HTTP
  serialization. Sakura now pulls one authenticated snapshot per observation.
  The 5.69 MB leader state file stayed unchanged through idle generations.
* `node scripts/test-ww-internet-headroom.mjs --managed --json --bytes 268435456`
  on release 493bcdccd0eb measured 11.66 and 23.96 MiB/s with the existing
  24 MiB/s aggregate limit. The concurrent internet download retained 92.2%
  of its bracketing control average. Hash and cleanup passed.

### Host operations

The wired link uses eno1 in nm-shared. Use the route to the live peer,
not the phone's default route. The FedoraWorkstation zone rejects inbound
TCP 4851–4853 and UDP 9001–9002 at priority -50, both live and persistent.
The stale .100 NFS entry is commented in fstab. The independent Sakura-Data
mount remains unchanged. The existing six-hour health check probes both
links, services and backup age without creating jobs or waking the peer.

The 03:30 user timer aramac-records-sync runs all eight encrypted sets
on Sakura-Data in HINOKI. The separate Sunday check handles retention.
A successful check cannot refresh snapshot age. `aramac-org backup status`
reports the last full run. Keep restic snapshots on that UUID only.
The engineering, workwire and operators sets restored sample files exactly
with `restic dump` piped to `cmp`. A read-only check of 78 snapshots plus
1% of packs passed. Live journals are file snapshots. Restore to isolation
and validate before replacing live state. Windows-only files outside the
mirror are outside these sets. Keep the historical case and conflict files.

### Native verification

The native suite first caught a port ownership race, dnsmasq path conversion,
a test assuming that 25 ms was enough to persist an acceptance, and Unicode
fixtures relying on the wrong platform default. The final Windows run used
the installed Node v22.23.1 as SYSTEM. It passed 360 tests with 11 platform
skips, zero failures and verified staging cleanup across all 64 tracked files.

```bash
node scripts/test-ww-windows-physical.mjs --managed --json --files "$(git ls-files 'test/*.test.mjs' | sed 's|^test/||' | paste -sd,)"
```

The staging job only supplied test dependencies. It did not replace the
installed recovery agents. The existing SYSTEM and root agents continued
to provide identity, execution and terminal resumption.

### Idle sample

On HINOKI, take two samples of the exact workwire-ww PID 30 seconds apart.
Use /proc/PID/stat user and system ticks at 100 Hz and /proc/PID/io
write_bytes. Use quiet windows without transfers or controller jobs.

| Release | Seconds | One core | Writes |
| --- | ---: | ---: | ---: |
| fcaa94ba58ac | 30.06 | 24.62% | 4,896 KiB |
| 493bcdccd0eb | 30.06 | 4.09% | 48 KiB |
| 493bcdccd0eb | 30.07 | 3.49% | 48 KiB |
| 19b24f3b4afc | 30.06 | 3.86% | 48 KiB |

These are short steady-state samples. Transfers, active case output and
startup can cost more. The second scheduled exchange on the final code
also completed with zero verification cases. There is no age-based purge.

### Final paired proof

`hk-pair doctor` on HINOKI and the same doctor with the managed Windows
profile and external controller on Sakura passed 14/14 each.
`hk-pair exec whoami.exe` identified SYSTEM. From Sakura, the paired CLI
ran `id -u` on HINOKI and returned 0. The Windows OS boot time was unchanged.
`node scripts/test-ww-fleet-e2e.mjs --managed --json` passed all 11 checks
on the final release, including authenticated transfers, rename, deletion,
conflict preservation, generation barriers and cleanup. Local test output,
the source archive and samples are under ~/.cache/hk-pair-dev on HINOKI.

## Independent acceptance audit, 2026-12-12 (release 367f7ae28199)

Checks the 19b24f3b4afc report against live evidence. Replaces the first
version of this section, written for b63e568cb746. Fixes: 4f68173, 9799a19
and 8247599. Unless noted, results are from the final release.

Claims of the earlier report:

| Claim | Verdict | Evidence |
|---|---|---|
| Both run the same release, 144 files | VERIFIED | Rebuilt identically from clean `git archive` of 3ebd610 and from a Sakura-Data restore; Sakura hashed 144 in 1.52 s |
| Running software matches source | FAILED, fixed | Both agents ran July code (a69b8a3) while the doctor said 14/14 |
| Seven attached terminals resumed | FAILED, fixed | No process existed; resume mapped `failed` to `attached` |
| Idle CPU 3.86% of a core | PARTIALLY VERIFIED | 30 s was too short: 5.79% over 10 min, windows 4.4–10.2% |
| 48 KiB writes per 30 s | PARTIALLY VERIFIED | Steady 72 KiB then, 48 KiB now; 0.5–1.7 MB in windows with a workspace exchange |
| One mirror request per observation | VERIFIED | But each one resent the whole tree; now a 304 |
| 335 B recovery lookup | VERIFIED | 347 B in 3.2 ms against 7.66 MB for the agent's full case list |
| Zero verification jobs per exchange | VERIFIED | Three exchanges: one inventory each, no verification job |
| Eight encrypted backup sets | VERIFIED | See backups |

Defects fixed in 8247599:

* The mirror wrote `Case.txt` and `case.txt` to one Windows file, then read
  the other spelling as deleted and removed it on Linux. Reproduced against
  Windows. `a:b.txt` failed every cycle and blocked all later paths. Both are
  now held; proved with Linux leading (isolated) and Sakura leading (live).
* The controller has an empty token by configuration, so a web page open on
  either PC could post root or SYSTEM jobs, directly or by DNS rebinding.
  Foreign origins, cross-site fetches and public host names now get 401 on
  HTTP and on the agent socket. Direct LAN hosts are still not asked for a
  token: the point-to-point cable and the firewall zone are the boundary. The
  file service requires its token.

Performance, 10 minutes with one workspace exchange inside each sample:

| | 19b24f3b4afc | 367f7ae28199 |
|---|---|---|
| CPU, share of one core | 5.79% | 4.10% |
| Context switches per second | 370 | 179 |
| Steady writes per 30 s | 72 KiB | 48 KiB |
| Resident memory | ~1.0 GiB | ~1.0 GiB |
| Subprocesses | 0 | 0 |

Idle WorkWire traffic on the LAN is about 0.1 KiB/s by socket counters (90 s).
The first version charged 531 KiB/s of `eno1` egress to WorkWire. That was
wrong: HINOKI forwards Sakura's Internet traffic over the same cable, 318
KiB/s of it during the recheck. A full snapshot is about 2 MB, 0.44 MB gzipped.

Tests:

* Linux 380/380. Native Windows as SYSTEM: 368 passed, 0 failed, 12 skipped.
* Doctor 16/16 from both machines; fleet-e2e 11/11; fleet-recovery; watchdogs
  4/4. Exit codes 7 and 9 propagate, 4 s timeouts are reported as timeouts,
  cancel works on both, six concurrent jobs on both agents succeed.
* 30 s loss of WorkWire traffic to Sakura: agent stale, offline, then back
  about 10 s after traffic returned. The running job was reported
  `interrupted` (CLI exit 5) and corrected to `succeeded` after reconnecting;
  it ran once. A file written during the cut arrived intact. **After exit 5,
  read the job again before retrying it.**
* 1 GiB each way on b63e568cb746: 23.53 and 23.95 MiB/s, exact SHA-256, no
  lost pings, worst RTT 17.44 ms. On the final release, a 4 GiB
  sparse file each way: 23.73 and 20.99 MiB/s with a workspace exchange
  sharing the link, exact SHA-256, 0 of 173 pings lost, worst RTT 244 ms,
  127 MB peak RSS.
* Runtime dependencies: `npm audit --omit=dev` reports 0. The development
  dependencies report 12 (1 high).

Backups: `restic check --read-data` read all 1,440 packs of 94 snapshots with
no errors. WorkWire source restored with `git fsck` clean and the release hash
of 19b24f3b4afc. KbdLink restored identical with a clean work tree. Sampled
files from all eight sets matched. The retention dry run keeps the configured
daily, weekly and monthly copies; the first real retention run is due Sunday
2026-12-13 about 05:23.

Open risks:

* Sakura-Data is a disk inside HINOKI. Loss, theft or fire takes both the
  originals and the backup.
* The repository has one key. The only copy found is in HINOKI's login
  keyring on the system disk, so losing that disk alone makes the surviving
  backup unreadable.
* The recovery store is never pruned: 3.0 GB in 19,357 cases, growing about
  210 MB a day against 21 GiB free, roughly 100 days.
* The tether zone rejects ports 4851–4853 by configuration; not probed from a
  tether client.
