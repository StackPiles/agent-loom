# History retention and UI scalability

## Status

Phase 1 establishes an opt-in measurement baseline. Phase 2a adds isolated reasoning storage; Phase 2b connects the Controller, preview protocol 3 and paginated detail API while preserving protocols 1 and 2. Phase 3 adds the native reasoning reader. The changes are under development and CI verification; bounded proactive migration and shared client history indexes are now implemented. Protocol 4 adds bounded message windows (100 per room plus necessary active output), on-demand older pages and compact run identities. Retention policy and separate successful tool-detail storage are implemented in the development branch. Full task/approval/activity metadata and the runtime's legacy full snapshot remain; these paths still need profiling. End-to-end performance validation and release acceptance remain outstanding. The entire feature set is intended to ship together as v0.24.0.

### Phase 2a storage contract

The existing objects table holds private reasoningIndexes and reasoningChunks records, scoped by the original room, message and optional task IDs. The index contains the stored length, bounded tail preview and truncation flag. Fixed 8,192 UTF-16-unit chunks are addressed by message identity and ordinal and carry SHA-256 integrity checks. The initial safety ceiling is 4,194,304 UTF-16 units per message (provisional; validate under realistic multi-turn workloads). The preview is at most 4,096 units and detail reads are limited to 65,536 units per page. These are storage offsets, not inference token limits. Explicit truncation survives legacy migration.

Migration verifies each chunk before retiring the inline source in the same SQLite savepoint. Appends update only the affected tail/new chunks and index; the canonical message JSON is not rewritten on each append. A damaged or missing chunk fails explicitly. Room deletion includes both new record kinds, and encrypted archive inspection checks scope, coverage, keys, checksums and preview consistency. The SQLite schema remains unchanged.

Do not activate these writes against production messages before implementing the matching public preview, paging and streaming/reconnect contract; the old client expects inline reasoning. No legacy message is migrated automatically in Phase 2a. Full backup/restore, runtime, transport, browser and performance validation remains required.

## Baseline

The current Controller snapshot contains every room's messages, tasks and activities. The client initially obtains it through HTTP and reconciles through SSE. The client reducer walks the message array for each reasoning delta; Chat scans room records, and each visible RunProgress scans related global collections. Store.patch reads and rewrites the JSON record on each append. Existing task archives change visibility, not storage. The model's Pi transcripts and already-excluded history backups are independent from these UI records.

Do not infer browser paint time or M7 memory pressure solely from these observations.

### Run the synthetic application benchmark

Use Node.js 24 and the normal npm ci installation. The script creates a fresh isolated temporary data directory, uses actual Store, Controller and client applyEvent, and does not start a model, scheduler, browser or network connection. It cleans the temporary directory in a finally block. Run each scale in its own process:

    node --import tsx scripts/history-profile.mjs benchmark 1000
    node --import tsx scripts/history-profile.mjs benchmark 10000
    node --import tsx scripts/history-profile.mjs benchmark 100000

The counts are historical messages, with half as many completed tasks and two activities per task across ten rooms; a live synthetic message is added separately. Start at 1,000 and increase only on a host with adequate available memory and temporary disk space. Large fixtures intentionally stress the current all-history snapshot path and are not routine CI jobs. The small deterministic test exercises correctness, not timing thresholds.

Compare snapshotBytes, snapshotRead, snapshotEncode, snapshotDecode, clientReducer, serverAppend, roomSelectionProxy and memory readings under the same hardware, Node version and fixture. The latter selection metric reproduces collection traversal, not actual React rendering. Server append excludes SSE transport, and memory samples are instantaneous, not peak. Measure actual browser long tasks, React commits, input-to-paint and SSE bytes separately with Chrome performance tooling on the same workload.

### Inspect a stopped installation or a consistent offline copy

Use the installation's actual LOOM_DATA_DIR (native default .loom). The diagnostic opens SQLite read-only and reports only aggregate counts and byte lengths, not text, credentials, record IDs or filenames:

    node scripts/history-profile.mjs inspect .loom

For a locked database, use a cleanly stopped instance or a complete consistent offline copy, not a copy of the active SQLite file alone. Do not stop a running production instance merely for this benchmark without coordinating its work. Do not share the data directory or secret.key. Fields are subsets of collection JSON, not additional bytes. Directory totals are logical lengths, so hard links may double count; SQLite reusable pages are not immediately freed filesystem bytes. Session assets, live JSONL and retained history backups are reported separately. Browser performance and the actual M7 storage profile remain unmeasured until a report is collected.

## Approved direction and engineering constraints

1. Split display payloads from execution data. Keep canonical requests, answers, IDs, task and work metadata, checkpoint state, learning records, approval evidence and operation receipts. Keep model context projection and task recovery exactly equivalent. Never delete an operation receipt merely because a UI task was archived.
2. Store provider-supplied reasoning in appendable, ordered chunks separate from the message record. Keep a bounded inline preview and an explicit completeness/truncation state. Read only the selected message's full retained text on demand. Do not synthesize missing provider data or promise that legacy truncation is recoverable. Migrate old reasoning losslessly; preserve redacted/provider-omitted semantics. Keep a disk/record safety bound with an explicit failure state.
3. Add a native reasoning dialog with independent scroll, approximately 90% viewport, close/Escape, copy retained text, and live update. Follow only at the bottom; opening and closing must not change room scroll. A closed dialog must not retain the full rendered text. Reconnect by revision/offset, not blind append, and distinguish archived, unavailable and expired text.
4. Move browser history to bounded per-room pages with stable cursor ordering (including same-millisecond messages), small global status state, on-demand run detail and targeted subscriptions. Maintain room unread, task steering, cross-room approvals, historical pagination and scroll anchoring. Keep the existing full internal snapshot contract until all runtime callers are separated; version the browser transport and support old clients during transition. Avoid sending full reasoning inside both deltas and record patches.
5. Add storage policy beside image storage: reversible compression after 30 days by default, optional deletion candidates after 90 days, automatic irreversible deletion off by default, configurable periods and explicit protection. Eligibility is based on authoritative completion and dependencies, not merely elapsed time or a manual archive flag. Protect incomplete/resumable tasks, active work and descendants, pending/uncertain operations, unresolved approvals, referenced checkpoints and explicitly protected records. Initially restrict irreversible deletion to display-only reasoning and redundant diagnostic text proved not to be required by any execution or audit path. Preserve operation arguments/results and intermediate progress with independent semantic value. Unknown dependency state blocks deletion.
6. Perform migrations in bounded, restartable batches. Atomically publish verified archives before retiring duplicate rows; validate length/checksum and decompression limits, preserve the original on any error, preserve data transfer and room deletion ownership, and recheck eligibility at commit. Report actual bytes reclaimed separately from logical archive size; reuse SQLite pages and schedule explicit compaction only under a reviewed idle/maintenance condition with enough free space. No silent deletion of Pi transcripts or migration backups.

## Acceptance gates

- Baseline 1k/10k/100k before changing behavior; compare identical fixtures afterward. Initial targets for large histories: at least 80% smaller initial wire payload and 70% lower initial load time; these are goals, not results.
- Browser traces: room switch, typing/scrolling with simultaneous streaming, initial load, history pagination, reasoning dialog update, closing/focus restoration.
- Exact model context equivalence and identical operation replay guards before/after migration; tests for paused/resumed, failed/interrupted tasks, active work, pending approval, unknown mail delivery, notification reply and encrypted transfer.
- Crash/restart at each migration boundary, archive corruption, insufficient disk, concurrent streams and room deletion; no lost canonical history.
- No routine large benchmark added to the three-platform CI matrix. Retention functionality is not enabled until implementation and regressions pass.

The startup migration walks a fixed rowid high-water mark, at most 64 records and approximately 256 Ki UTF-16 units of eligible legacy reasoning per tick. It yields 250 ms between batches, defers during maintenance/data transfer, and retains live, oversized, missing-room or failed records. Migration is idempotent across restart. Protocol 3 receives coalesced committed patches; legacy protocols continue receiving their original stream. Client indexes reuse immutable record references and avoid a global history scan for each visible task card. Protocol 4 pages message bodies; successful long tool details are fetched on expansion. Canonical runtime reads restore exact full details, including compressed data; image dependency and room deletion scans decode retained payloads. Automatic expiry is limited to display reasoning. Successful tool detail is reversibly compressed only; requests, answers, approval, execution and operation evidence are retained. The synthetic benchmark now reports both legacy and paged snapshot metrics for identical fixtures.

### Release performance gate

Apply the history-benchmark label to the development PR to run one comparison on isolated GitHub-hosted Linux runners, or manually dispatch the workflow after it is installed on main. It compares the Phase 1 baseline cfe87cb and the candidate checkout using the same 1k, 10k and 100k fixtures and Node version, with raw JSON reports. The benchmark is not a recurring schedule and is not part of routine CI. The sum of read/encode/decode medians is a processing proxy, not browser paint time or an actual M7 measurement. Compare results to the acceptance targets; no automatic claim of a pass based on a successful job.

Linux tests are partitioned into three non-overlapping shards with the exact same total test coverage. Each job can be retried independently after runner interruption; Windows and macOS use the reviewed portability and representative integration coverage described below. The additional Linux jobs build their own isolated checkout because some tests consume dist.

Runtime admission, pause, approval-wait checks, task-start conversation context and room_context use targeted reads where available. Legacy/custom hosts retain their snapshot-based fallback. Model context regression coverage compares the actual formatted context and request provenance, including same-timestamp ordering and room/task filters.

### CI portability review (v0.24.0 development)

Linux still runs every test file, divided into three non-overlapping shards. Windows and macOS still compile and run the application smoke test, but no longer repeat the full combinations of reviewed portable task state machines, mock-provider policies, scheduling, UI, and storage projections. The list in scripts/test.mjs records the reviewed suites; new files remain cross-platform by default, and additions of native behavior to excluded suites require reconsideration.

Review of CI #228: Windows took 698 seconds total, including 613 seconds for 114 test files; macOS took 265 seconds, including 209 seconds of tests. The previous 113-file Windows run took 546.39 seconds for tests alone. A significant part of the duplicated work exercises simulated model/approval queues, task steering and scheduling. This change reduces desktop selection from 114 to 61 files (53 reviewed suites moved to Linux-only CI), with all 166 files retained in the complete suite. No test cases or production features are removed. Actual wall-clock improvement must be measured by the next CI, not inferred from file counts or summed individual test durations.

Keep all native Chrome process and upload/path checks, symlink and filesystem boundaries, data directory locking, encrypted archive/restore, update launch/rollback, real transport and timeout tests, room/workspace/session isolation, reasoning storage reopen/transfer checks, SSE and representative app/runtime workflows on desktop. The full suite is still available on any supported OS via npm test. Linux sharding remains after repeated runner interruptions; it adds two dependency setup/build steps but not duplicate test cases.

### Second desktop CI review

CI #229 measured Windows at 422 s overall (318 s tests; 61 test files, 909 passed, 2 skipped) and macOS at 83 s (56 s tests). The residual Windows work includes archive validation (40 top-level cases, about 104 s summed case durations), mocked browser tools (about 75 s of matched case durations), update launcher (about 51 s of matched case durations), and image integration (about 31 s). Those sums overlap because files run concurrently; they are not additive wall times.

Keep all 61 desktop files but mark 73 reviewed test declarations within four mixed suites with fullBehaviorTest. Linux runs all original cases and all parameter variants. The desktop profile omits only the explicitly marked portable metadata-validation, mock-browser receipt/policy, image-parameter and task-admission permutations. Native archive authentication, path rebasing, malicious path and symlink rejection, archive limits, durable round trips, real file uploads, browser scope and credential/approval guards, real provider/transport tests, SQLite reopen/rollback, update launcher and filesystem interruption tests remain. The real 100 MiB binary upload and 10-second TLS connection deadline tests remain unchanged. No new suites or production changes. Unknown/new cases remain enabled by default; do not broadly skip by filename, duration, or test title pattern. The runner sets LOOM_TEST_COVERAGE for its child, with full runs explicitly resetting it; npm test continues to run the complete suite on every supported OS. Measure wall time in the next CI rather than interpreting skipped case counts as speedup.

### Protocol 5: scoped activity history

Protocol 5 snapshots contain the last 60 activity records per available room plus all active-task steps. Completed-run logs are fetched by task/message in descending cursor pages of at most 100 records, presented chronologically, and held only while the run's log is open. Legacy attribution of steps without a message ID is shared by the API and client. The cursor and message are verified against the requested task and room. The live client trims its activity cache after patches; task re-admission includes that task's steps. Protocols 1–4 and runtime reads retain their previous activity contract. Optional SQLite indexes are allowlisted for encrypted archive inspection. Canonical activity bodies, approvals, and operation receipts are unchanged; no new destructive cleanup is introduced.

The benchmark also reports browser activity count and per-collection serialized bytes to identify the next dominant payload instead of assuming which metadata is largest. The new tests extend existing Linux-only suites rather than adding desktop coverage.

### Protocol 5 follow-up: compact task output

The 100k comparison (b279b17) reduced initial data to 61,500,346 B and read/encode/decode to 1,007.49 ms on the matched runner (78.9% and 66.7% reductions). Of this payload, tasks alone accounted for 55,077,781 B; activities were 472,801 B. Keep every task identity, instruction, state, provenance, recovery and approval field. Protocol 5 now omits the completed task's redundant global output field from the browser projection, supplies its exact length, and allows reading the saved result in task details via an authenticated, no-store point read. Canonical output, messages, task context, Pi transcripts and older protocols are unchanged. Active and resumable tasks retain complete output. Activity presence is projected separately so a completed task with no log no longer creates an empty log panel. The Chrome image smoke caught an image viewport regression in the preceding version (the file itself was sent and decoded); retain the original visibility assertion and validate this fix without weakening it. No additional desktop test files.

### Final read-path and protection review

CI #233 passed on f8640ce, including real Chrome. The 100k baseline/candidate measurements were 291,632,539/39,389,254 bytes and 2,982.36/1,233.46 ms for summed read/encode/decode medians (86.5% payload reduction; 58.6% processing reduction). Candidate database read accounted for 893.53 ms. The 10k result was 79.8% and 53.7%; 1k payload was 12.4% smaller and processing 9.6% slower. These are synthetic processing proxies, not browser paint or M7 measurements.

The browser run-reference query now uses a covering partial expression index; the exact output predicate is shared with its schema, and canonical created_at/rowid ordering is unchanged. The existing activity-task index serves the presence query without scanning activity bodies. The browser task projection discards duplicate completed output as each isolated task JSON is parsed instead of retaining a second task array. Model inputs and canonical records are not changed. The optional index is included in existing archive-schema validation; creation adds one initial index build and ongoing message-index maintenance. Evaluate that cost in the same benchmark, including streaming append and startup. Pinned rooms are excluded from irreversible expiry (lossless compression remains allowed); explicitly restored/protected tasks and directed posts cannot be cleaned up by the task retention service. Regression assertions extend existing suites only. Automatic deletion remains off by default.


## v0.24.0 release candidate validation

CI #234 and opt-in benchmark #4 completed successfully on 5a36238. All Linux shards, desktop portability suites, real Chrome and container health passed. Windows job wall time was 309 s (235 s tests), macOS 73 s (46 s tests), compared with 698 s / 265 s before the portability review.

| Historical messages | Baseline bytes | Candidate bytes | Payload reduction | Baseline processing ms | Candidate processing ms | Processing reduction |
|---:|---:|---:|---:|---:|---:|---:|
| 1,000 | 2,910,039 | 2,550,166 | 12.4% | 19.59 | 20.45 | -4.4% |
| 10,000 | 29,112,539 | 5,883,946 | 79.8% | 256.65 | 78.35 | 69.5% |
| 100,000 | 291,632,539 | 39,389,254 | 86.5% | 3741.14 | 884.91 | 76.3% |

The 100k case exceeds the 80% payload / 70% processing proxy targets. The browser snapshot read was 463.85 ms, encode 296.82 ms and decode 124.24 ms. These are not end-to-end page load or actual production measurements. The full internal snapshot is deliberately retained; its memory/processing results must not be confused with the browser projection. Model accuracy has not been independently benchmarked.

Trade-offs: short-fragment persistence median rose from 0.18 to 0.43 ms (100k fixture; p95 0.41 to 0.65 ms), fixture seeding from 7.53 to 18.71 s, and controller startup after seeding from 1.98 to 2.13 s. Indexes and verified detail writes have write overhead; this startup measurement does not include building indexes in a populated production database. The first upgrade creates optional SQLite indexes and starts bounded, restartable display-log migration. Use the existing verified update launcher with its rollback snapshot. Manual downgrade of a migrated live database is not supported; restore the pre-update backup if required. Previously truncated reasoning is not recoverable; newly captured display reasoning is limited to 4,194,304 UTF-16 code units per run with an explicit truncation marker. Lossless compression after 30 days is on by default, auto-expiry off, and no VACUUM or transcript deletion is triggered.

The release candidate updates package metadata and both READMEs, extends the existing reopen regression to exercise the older schema without optional indexes, and avoids related-history scans for recent, expired or already-compressed records in automatic maintenance. Final CI must validate this exact candidate before merging. The M7 installation is not updated here.
