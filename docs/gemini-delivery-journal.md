# GeminiNest delivery journal

R adds startup recovery for a future writer W. A normal installation without
`delivery.journal` continues to use the existing `state.json` version 1 saves,
including the two durability barriers before ACP. R leaves recovered queued
messages in the existing queue. Unknown delivery appears as an interrupted turn
and a dispatching entry with a non-retryable delivery error.

## Disk contract

Both files live in the GeminiNest daemon's state directory. The daemon is the
single state owner. The managed updater serializes release switches and stops
the old owner before starting the new one. Each concurrent test or development
instance needs its own state directory and socket.

- `state.json` keeps `version: 1`. An optional top-level
  `deliveryJournal: { epoch, seq }` identifies a generation of the journal and
  the greatest consecutive sequence incorporated in that snapshot. Use a
  random 128-bit epoch encoded as 32 lowercase hexadecimal characters. Start
  each generation with a durable base snapshot at sequence zero.
- `delivery.journal` contains consecutive binary frames. Each frame contains
  a little-endian unsigned 32-bit UTF-8 payload length, its little-endian
  bitwise complement, a 32-byte SHA-256 digest of the payload, then the payload.
  Payloads are JSON objects. The first frame is `{ format: 1, epoch }`. The
  remaining frames carry consecutive integer `seq` values starting at 1.
  The maximum payload is 128 MiB and the maximum file is 256 MiB. W must plan a
  checkpoint or use the full snapshot before reaching either limit.
- `enqueue` adds the existing v1 queued message and receipt. Its fingerprint
  uses the existing request fingerprint, including queue mode. The record can
  carry session binding (`nativeId` and `accountId`, with changed `defaults` and
  `options`) and model discovery results. The target thread and its ordinary
  settings must already exist at this point in the durable history. A draft is
  cleared only when its saved timestamp matches the record. Project drafts
  additionally require the thread's project ID. `clearedAt` is the timestamp
  of the replacement blank project draft. Fallback titles use the existing
  default-title rule. Other fields, including existing turns and browser
  binding, come from the snapshot.
- `dispatch` identifies the thread, queued receipt, and turn. It appends the
  existing v1 user item and its delivery receipt, using the queued message as
  the source. The turn starts at `startedAt` or joins that exact current turn.
  `updatedAt` is the new summary timestamp. A dispatch for an edited queued
  message or after session settings or binding changes needs those changes
  durable before the dispatch record. Ordinary snapshots are sufficient.
  [Exact record types and reader](../apps/gemini-server/src/delivery-journal.ts)

A repeat of the same thread-local `clientMessageId` and fingerprint returns the
existing receipt, including after replay or compaction. A different fingerprint
conflicts. W must serialize this check with admission and append only one
enqueue and one dispatch per message. A second physical frame at the same
sequence or a new enqueue for an already represented receipt is an error. On
restart the watermark skips already incorporated frames, with format, checksum
and sequence validation still applied to those frames.

A complete initial header and a matching snapshot watermark are mandatory.
Only an incomplete final frame past the complete header can be discarded. With
fewer than eight bytes at EOF there is no complete length field. With eight or
more bytes the length and complement must validate even if the frame is
incomplete. A complete bad frame, a gap, an unknown epoch, or a journal ending
before the saved watermark blocks startup and preserves both files. This
distinguishes an interrupted append from detectable corruption. The durability
model assumes the filesystem preserves writes after successful file and
directory sync.

## Serialization and crash semantics

W must serialize journal appends and full snapshots through the same commit
order. A snapshot's data and watermark must be captured together. Before
advancing a watermark every covered record's effects must be in the snapshot,
including cases where a later ordinary mutation edits or deletes that effect.
An ordinary mutation that conflicts with the delivery deltas or their
prerequisites must commit in the same order. This includes queue edits,
deletion, thread settings, account binding, drafts, and in-flight turn updates.
Capturing live mutable state for a newer record with an older watermark is
invalid. Appending a record based on a mutation outside the durable order is
also invalid.

W must make the complete journal header and its directory entry durable before
accepting journaled work. Persist enqueue before acknowledging it and persist
dispatch intent before writing any ACP prompt bytes. On append or sync failure,
stop using that journal until recovery determines its valid prefix. A complete
record that reached disk despite a lost ACK can still replay. An enqueue
without complete dispatch intent stays queued. From complete dispatch intent
until a durable ordinary snapshot records the outcome, delivery may be
unknown. Recovery never resends that prompt, even if the crash occurred before
ACP received it.

R replays before API readiness and before account initialization starts any
background work. It normalizes interrupted turns using the existing v1 rule,
writes and syncs one atomic v1 snapshot with the new watermark, then unlinks
the journal and syncs the directory. Failure before durable snapshot commit
leaves the journal available. A crash after snapshot commit with the journal
still present (or with its unlink lost) skips represented frames. The v1
snapshot retains optional generation metadata so it can recognize that
leftover journal. After the directory sync B0 can use the recovered v1 state,
including the receipts and interrupted delivery. W may retire a generation
using the same order. A new epoch starts only after the previous journal's
removal is durable.

## Managed rollback

An R-managed release switch checks that `delivery.journal` is absent. The
check applies to setup, promotion, and failed-update fallback. It blocks a
transition even for an unreadable journal. Use the supported reader to recover
first. Do not remove the file to satisfy the check. Without a journal, the
existing updater sequence and readiness checks apply to B0 → R and R → B0.
B0 cannot check for the journal. A B0 updater, direct checkout switch, or direct
service start must never be used against an installation that could have an
unfolded journal.

For W the initial update must launch with journaling disabled, including during
draining and first readiness. W must stay disabled until the installed updater
has successfully promoted that exact build and verified that the actual
rollback release is the approved, exact R commit. The W work must implement
that proof under the management lock, binding the successful switch to the
full W and R SHAs and the immutable installed R artifact. An older or stale
`previous` symlink, a short application version, the latest channel release,
or the API reporting ready alone does not provide that proof. A missing,
ambiguous or changed rollback target keeps W disabled. The verified R release
must stay installed for as long as an unfolded journal can exist.

When a journal exists, the W updater must either block release switches until
the state has been recovered or permit rollback only to that verified R after
stopping W. That path must use the managed updater and the exact R artifact;
the R daemon must finish recovery before it reports ready. W must demonstrate
the crash and rollback paths with admitted-but-undispatched work and a durable
dispatch intent, including loss of the W process without shutdown. Subsequent
rollback to B0 is allowed only after R has completed recovery and retired the
journal. R provides the reader and blocks unsupported switches. W activation,
writer serialization, and the exact-target proof are future release gates.

## Updater bridge (R′)

R′ keeps the same reader and legacy writes as R. The installed R′ manager
creates a handoff only for a normal manifest-driven update from its own
healthy release. R and B0 can install R′ normally. A transition initiated by
either older manager, setup, or an installer invoking the target's manager
does not create a handoff.

The manager owns `manage.lock` for the entire switch. It verifies the
manifest's full target Git SHA against the detached release and measures the
running origin, identified by the installed manager's path and exact daemon
health. The origin includes the full detached Git SHA, matching
`.gemininest-built` provenance, canonical release path, and SHA-256 of the
installed server and client bundles, workspace packages, npm dependencies,
manager scripts, and Node binary. This measures the local build at preparation
and assumes the publisher, installation owner, and system runtime are
trusted. The lock serializes supported management operations. An actor who
can execute code as the owner can also modify the installation or its key.

`update-handoff.json` in the private config directory contains
`{record, mac}`. The HMAC-SHA-256 key is installation-local. Format 1 records
contain `format`, `phase`, a random `attempt`, `origin: {path, commit, digest}`
and `target: {path, commit}`. Only `phase: "promoted"` can authorize W.
The manager writes and syncs `prepared` before draining or switching services.
After the target proves exact draining and then exact ready with the existing
restart protocol, the manager rechecks the origin digest and target SHA. It
syncs the environment and release links, then atomically writes and syncs the
matching `promoted` record with the `current` and `previous` link identities
(device, inode and ctime). Failed promotions remove the record before verifying
the rollback artifact and waiting for the origin to recover. The journal guard
still applies to release switches and failed-promotion rollback. An interruption
that leaves `prepared` grants no authorization.

For format 1, W pins the **published full SHA of the accepted R′** as its
approved origin and supplies its own running path and full Git SHA to
`readPromotedHandoff`.
The reader requires the same management lock, validates the MAC, phase, SHAs,
paths and links, and remeasures the rollback artifact. The target daemon must
start in legacy mode and must never wait on this lock to report readiness.
W can probe after promotion with a nonblocking lock acquisition and must keep
legacy writes on any missing or invalid proof. W must revalidate the measured
artifact before choosing it for a managed rollback, retain it while a journal
exists, and apply the retirement ordering above before any other switch.

## W

The W daemon starts with legacy writes. A separate local process waits for the
installed updater to release the management lock, verifies format 1 handoff
for its own installed release and the pinned R′ SHA
`8348928cd6c9000ea702f02c8e1c865a4b3a3063`, and enables journaling only on
success. Daemon readiness does not depend on that process. A missing or
invalid proof leaves legacy writes enabled.

The engine orders state capture and delivery records. A thread-local
checkpoint can prepare and sync its temporary file while unrelated threads
append to the journal. Snapshot rename and directory sync share the append
durability order. The snapshot carries the watermark from its original
capture, so every subsequent frame still replays. Changes to the same
thread's delivery prerequisites either wait for the prepared snapshot or
use a full checkpoint. An enqueue can
carry a new session binding and model discovery. A dispatch uses an ordinary
checkpoint when its changed prerequisites cannot be represented by the
dispatch record. A checkpoint captures immutable bytes and its watermark
together. Completed turns are encoded once and their bytes are reused for
subsequent v1 checkpoints. Live queues remove messages at ACP handoff as before.
Checkpoints keep the dispatching entry until ACP resolves so that recovery can
report ambiguity even when the intent's sequence is already folded. Any
uncertain write stops the writer and daemon. The next owner checks and replays
the valid prefix. Large or unrepresentable records use ordinary snapshots, and
a checkpoint retires a generation above 64 MiB.

The W manager stops the old owner before checking for an unfolded journal.
With a journal, the only release it can select is the measured rollback
release from the valid handoff. It waits for the reader to retire the journal
before unpausing the installation. Normal W shutdown checkpoints and retires
its generation.

## Subsequent managed updates

The updated manager issues format 2 for normal manifest-driven switches from
its own exactly ready release. It measures that release before requesting
restart and writes `prepared` after stopping it and confirming the journal is
absent. An update that must recover a journal through the existing verified
rollback release does not issue new proof. As in format 1, promotion requires
exact candidate readiness, remeasurement of the rollback artifact, and durable
release selection under `manage.lock`. Automatic fallback checks the measured
origin before starting it. Format 2 uses the same MAC, path, SHA, link identity
and artifact checks. It attests the installed manager's own reader-capable
release, so the approved rollback release advances with each healthy update.
Format 1 remains accepted only for the pinned R′.

A manager from the original W series, including `55ba26b`, does not issue a
handoff. Its first button-driven update to a release with the updated manager
therefore stays on legacy writes. The next button-driven update to a distinct
release containing the same handoff support starts from the now-installed
manager, issues format 2 and activates the journal after promotion.

- If the installation took `55ba26b → eafb95e`, the next update
  `eafb95e → 442281d` can activate the journal. The handoff names `eafb95e`
  as the origin and `442281d` as the target.
- If the installation took `55ba26b → 442281d` directly, keep `442281d` in
  rolling until the installation confirms it is running that build and is
  ready. Then offer the next release with handoff support and use the update
  button again. Its promoted handoff names `442281d` as the origin and the
  next release SHA as the target.

In both paths, confirm activation by checking for the promoted format 2
handoff followed by a new journal generation. Any direct update from
`55ba26b` to a later release still starts in legacy mode. Setup and manual
release switching cannot bootstrap proof.
