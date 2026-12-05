# Workspace preview A (closed rollout)

Local candidate only. No workspace.file-preview.v1 advertisement, production RPC,
Desk UI, binaries in release assets, or installed app changes. MD is complete plain
text; CSV is a bounded passive grid. XLSX/PDF and trusted workspace-output
provenance are not part of A. Do not enable any format on the basis of these tests.

- Core typed host-private authority lives in file-preview-contract.ts /
  file-preview-tickets.ts. IDs are separate per reference/lease/operation
  and format; no media/line-link ID is convertible. Each client has 96 combined
  references/leases, with an aggregate cap of 1024. The private host adapter
  reuses the saved-message or completed work-card grant policy and rejects
  sensitive paths independently of the global model-sensitive override.
  Nothing is appended to model transcript or persisted as preview content.
- Native deployment must bind the existing P2 authenticated native connection
  and obtain genuine user confirmation, not a renderer claim. Both ends
  negotiate the reviewed format intersection; unknown bounded format names
  do not erase known reviewed formats. Old snapshots are unchanged.
  The native broker must compare the ATTR_CMN_NAME fd spelling of every
  directory and leaf byte-for-byte (the C primitive is in name-witness.c),
  together with no-follow, actual volume, exact chain, size and timestamps,
  before/after the content read and immediately before delivery. No path is
  accepted by the parser. The native confirmation and read implementation is
  still a separate paired Desk step; do not interpret this primitive as a
  complete broker.
- The authoritative visible lease check is native polling, at strictly under
  2-second intervals (including latency). Missed/failed checks clear the modal
  and thumbnail; WS events can only close early. A 5-minute reference is consumed
  at issue, native operation has its own 3-second bound, and the 5-minute
  non-renewable visible lease starts at final successful open confirmation.
  No auto thumbnail, background
  read, or reference-on-selection from preview DOM. Preview is local ephemeral
  state; no transcript/export/storage/logging. Explicit copy is separate.
- The Rust parser uses no_std and fixed caller-owned buffers; C sets CPU/FD
  rlimits. No network or exec beyond the helper itself, no fork, no home, no
  ambient env. The native supervisor uses the existing deny-default
  sandbox-exec pattern without a project-directory grant. It enforces
  input/output counts and an absolute time bound; proc_pid_rusage physical
  footprint polling (256 MiB threshold) is a watchdog, not a hard OS RAM cap.
  On rejection it kills and reaps the child; unknown cleanup holds the slot.
- G3 requires one compile-time supervisor mode: HARA_PREVIEW_LOCAL_B or
  HARA_PREVIEW_DISTRIBUTION_A. The latter embeds exact supervisor and worker
  role/build identifiers; no default or runtime mode selection exists.
  Link Security and CoreFoundation. The worker remains unchanged and receives
  no socket, file path, authorization metadata or inherited ambient environment.
  The signed helpers must be regular canonical single-link files, current UID,
  mode 0555. Formal supervisor verifies its own Developer ID requirement and
  the worker's matching Team, distinct role and same build identifier. Local
  supervisor verifies the exact worker CDHash and ad-hoc hardened identity.
  Both require a parsed empty/absent entitlement set and verify the worker
  immediately before readiness and immediately before spawn.
- In G3 the parent first opens a short, canonical 0700 private directory and
  one-shot UDS listener. Local argv is worker, format, socket, worker CDHash;
  distribution argv is worker, format, socket only. The supervisor connects
  after exec and writes exactly R on both the UDS and stdout. The actual native
  parent must authenticate the UDS peer's kernel LOCAL_PEERTOKEN (full token,
  child PID and effective UID), obtain the actual running SecCode guest with
  kSecGuestAttributeAudit, check its exact requirement (including build ID in
  formal mode; exact CDHash in local mode), flags and empty entitlements, and
  recheck child/operation/authorization and absolute deadline. Only then send
  G and snapshot bytes on stdin. No PID-only or old stdout-only fallback.
  Socket and pipes close on failure. This static worker check is not atomic
  exec; no claim against an OS-compromised same-user trust boundary.
- The private reference runner verifies SHA-pinned bytes, stages only those
  binaries at 0555 and uses the test-only audit-token gate for synthetic
  LOCAL_PEERTOKEN verification. The gate is never shipped or an RPC. The
  reference runner never stages document contents.
  No raw worker response goes to the DTO consumer: strict schema, UTF-8,
  size and canonical serialization checks first. The real Desk port must
  validate/re-encode itself and visibly escape all Unicode Cf format controls
  (including supplementary tag characters) before display.
  Final signed packaging, immutable product binary identity, AppKit/native
  consent, P2 gate and actual UI integration are NOT established here.

Local test (Node 22.23.1 and existing compatible dependencies, Darwin):

    node node_modules/typescript/bin/tsc
    node --import ./test/setup-isolated-home.mjs --test test/workspace-file-preview-a.test.mjs
    node native/workspace-preview/test-a.mjs
    python3 native/workspace-preview/test-g3-native.py

The last test builds short-lived synthetic binaries from this directory and
runs the actual worker under Seatbelt. It uses only a private fixture canary,
a new loopback test listener and synthetic file names. No real user state.

The G3 test uses only ad-hoc signed synthetic binaries (no distribution keys).
Actual minimum-OS, true signed App parent, formal bundle and delivery checks stay pending.
