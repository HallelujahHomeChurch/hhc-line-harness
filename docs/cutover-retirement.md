# Cutover preparation and retirement gates

Status: **preparation only**. Legacy checkout inspected read-only at `08832350d8cd79e849dc658bd37b6f4df6a0a73e`; no legacy code/resource/credential was changed. Real consumers, owners, publication handles, active writers and cloud inventories have not been collected. No gate below is declared passed by synthetic tests.

## Source inventory and decisions still required

| Legacy responsibility | Current consumer / owning boundary | Required disposition before retirement |
| --- | --- | --- |
| helper `find_ppt_slides`, `find_sheet_music`, `find_resource`, `save_resource` | helper users; Graph/catalog/manual publications | Named owner for retained readers, original deadlines and cleanup, or explicit approved stop; not implicitly replaced by group search |
| helper `query_schedule`, `save_schedule` | schedule users; schedule/Notion storage | Named stop or accepted replacement and retention/export decision |
| helper `query_knowledge`, `query_wikipedia` | helper users; knowledge/index service | Explicit stop or accepted replacement; Harness does not fetch arbitrary URLs |
| helper `save_memory`, `retrieve_memory` | personal/group memory | Named retention/read termination/cleanup owner; no migration into the new Agent |
| main `download_weekly_paper`, `update_own_profile` | main users; Account/profile and weekly-paper owners | Separate owner acceptance or approved stop; new group Bot does not replace these |
| Dual binding codes, pending Account challenges, setup announcements, in-flight Reply/model/tool work | AccountFE/AdminFE/AccountAPI/legacy Bot | Cancel and restart old intents; do not translate old approvals; reserved/unknown Reply never replayed |
| Media original bytes, collection/item/root/cursor, ACL and existing Presenter links | Asset/Presenter | Preserve identities and original expiry; verify new-profile compatibility before new writes; no cross-message binary deduplication |
| Download/stage/activate/manual/Graph/catalog unknown effects | Legacy durable work stores + external owning service | Reconcile exact operation/handle against owning metadata; never retry an unknown external publication as a new operation |
| Audit outboxes and operations alerts | Audit and existing Monitor/Action Group | Drain or transfer exact immutable facts; receipt evidence, not log export, proves delivery |
| workers/warmer/catalog-sync/probe/periodic assurance/scaler/queue/CI | Legacy runtime and Azure infrastructure owners | Inventory actual resources and shared dependencies, disable all restart paths after bounded rollback; shared resources retained |
| secrets/roles/LINE channels/webhook subscriptions | Identity, LINE Console and platform owners | Consumer-by-consumer retirement; verify old credential rejection only after successor acceptance and rollback deadline |

Feature inventory comes from `config/profiles.json`; route inventory from `src/media-sync/http-routes.ts`, `src/transport/line/webhook-routes.ts`, `src/transport/http/health-routes.ts`. This is a source inventory, not proof that an endpoint is unused.

| Method | Legacy path | Consumer/disposition gate |
| --- | --- | --- |
| POST | `/api/line/webhook/helper` | LINE helper channel; single-writer controlled handoff |
| POST | `/api/line/webhook/main` | LINE main channel; separate feature/owner decision, never switched implicitly |
| GET | configured health path; configured readiness path (default `/readyz`) | Platform/monitor probes; successor acceptance before removal |
| GET, POST | `/api/line/media-sync/collections` | AdminFE inventory/create; new management path adoption + zero old clients |
| GET | `/api/line/media-sync/collections/:collectionId/status` | AdminFE operations; migration + unknown-work reconciliation |
| GET | `/api/line/media-sync/collections/:collectionId/binding` | AdminFE current binding; new group/version state adoption |
| POST | `/api/line/media-sync/collections/:collectionId/binding/pause` | AdminFE control; preserve policy denial semantics |
| POST | `/api/line/media-sync/collections/:collectionId/binding/resume` | AdminFE control; resume only valid sources, no backfill |
| POST | `/api/line/media-sync/collections/:collectionId/binding/unbind` | AdminFE control; lifecycle ownership survives disconnect |
| POST, DELETE | `/api/line/media-sync/collections/:collectionId/binding-code` | Old dual-code clients; cancel old challenges, remove only after no dependent clients |
| POST | `/api/line/media-sync/collections/:collectionId/work/:workId/retry` | AdminFE operations; unknown side effects require metadata reconciliation |
| GET | `/api/line/media-sync/acl-subjects` | AdminFE subjects; existing Account authority remains |
| PATCH, DELETE | `/api/line/media-sync/collections/:collectionId` | AdminFE collection management; retain non-LINE/shared Asset capability |
| GET | `/api/line/media-sync/collections/:collectionId/items` | AdminFE listing; preserve item/root/cursor |
| PATCH | `/api/line/media-sync/collections/:collectionId/retention` | Legacy retention; new source deadline cannot be overridden |
| PATCH | `/api/line/media-sync/collections/:collectionId/items/:itemId` | Legacy metadata; new-source policy gate remains |
| POST | `/api/line/media-sync/collections/:collectionId/items/retention` | Legacy retention; do not reset original publication time |
| POST | `/api/line/media-sync/collections/:collectionId/items/delete` | Legacy deletion; do not delete shared Asset references blindly |
| POST | `/api/line/media-sync/collections/:collectionId/items/content-tickets` | AdminFE ticket/read path; current source authorization required |
| POST | `/api/line/media-sync/collections/:collectionId/acl` | Legacy ACL addition; no bypass of new preview/group confirmation |
| DELETE | `/api/line/media-sync/collections/:collectionId/acl/:aclId` | Legacy ACL revocation; preserve immediate scoped denial |

Gateway owns forwarding manifests; Asset owns bytes/grants/shared collection endpoints; Account owns user/role bindings; Presenter owns device caches. Removing a legacy upstream never authorizes deleting those services or their shared APIs. Live access logs/client versions and repo consumers must be reconciled against this table before route removal.

## Immutable lifecycle manifest

`pnpm legacy import FILE reviewed-lifecycle-manifest` operates only while the runtime is closed. Required file shape is version 1, one channel and at most 10,000 entries. Each entry has an opaque UUID, exact channel/profile/group/message/source key, original Asset/collection/item IDs (nullable when not applicable), original publication/expiry and policy version, revoked flag, a named non-retiring cleanup owner plus its evidence hash, and external publication handles/outcome. Missing owners, indefinite/unknown expiry or unresolved retention policy block import; do not invent a new 90-day deadline.

A channel snapshot is immutable and repeat import must have the same parsed digest. The importer creates no groups, sources, registrations, binaries or publications. Unsend works even without a new group registration; existing tombstones are applied before import. Expiry preserves the original policy. Leave/member change sets a durable group block requiring owner revalidation; it never silently resumes old content. No automatic legacy writer, reader or external deletion adapter is installed.

The designated retained owner must consume this durable lifecycle state and enforce denial on **every** legacy content path before handoff acceptance. `pnpm legacy status OUTPUT` exports a mode-0600 snapshot of handoffs and sources, including blocks/pending cleanup; protect it as sensitive identity metadata. The owner must prove timely read denial and cleanup, including when the new intake is closed. A local ledger is not remote enforcement. Without this owner integration/acceptance, do not activate or retire the legacy service.

Unknown publication outcomes stay unknown until `pnpm legacy reconcile SOURCE_ID PUBLICATION_INDEX RESOLUTION_FILE` records exact `present` plus handle, or verified `absent`, with an immutable owner evidence hash. It never issues a publish call. `deny SOURCE_ID confirmed-source-denial` records denial; `ack-cleanup SOURCE_ID REVISION EVIDENCE_SHA256 owner-verified-all-handles` accepts only a current pending revision with every unknown effect resolved. A receipt means the operator has verified every original/publication reference; it is not produced by this tool. Pending/unknown metadata is never age-pruned.

## Single-writer handoff and rollback

1. Complete the inventory and immutable manifest with owner evidence. Close new intake. Stop/fence old webhook intake, workers, leases, scaler and CI restart paths; drain or reconcile external effects. One channel has one writer; copying the DB does not fence old cloud credentials.
2. `pnpm legacy freeze DIGEST WRITER_EVIDENCE_SHA256 all-legacy-writers-fenced` records the operator's external fencing evidence. Evidence hashes refer to separately retained approved records; their format alone does not prove reality.
3. Reconcile unknown effects. `pnpm legacy activate DIGEST EVIDENCE_FILE reviewed-consumer-and-owner-evidence` requires `consumerAcceptance`, `intentsCancelled`, `externalEffectsReconciled`, `compatibleRollback` evidence hashes. It only advances the local handoff; it does not change a webhook, open admission or activate groups.
4. Only after separately authorized deployed consumer acceptance and the actual single webhook switch may admission open. A database trigger blocks opening while any recorded handoff is incomplete or on a different runtime generation. Fresh group announcement remains required.
5. On failure, stop new intake and preserve lifecycle service. Roll back only to a compatible artifact that recognizes new sources and current denial state, never to an old writer that ignores the new profile. Do not replay unknown Reply/publication effects or extend expiry.
6. Recovery journal version 2 includes legacy manifest/denial/reconciliation metadata. Restore resets every handoff to `prepared`, blocks groups, and invalidates old operator attestations; reverify the single writer before admission. Version 1 journals are intentionally rejected by this unreleased version.

### Routine same-generation maintenance (operator only)

The maintenance session is for an already open runtime. It does not change the generation, ingestion floor, sources, booking configuration, or recovery proofs. Admission closes for all profiles, including booking; signed group denial events retain their existing closed-mode handling. Arrange a reviewed low-traffic window and externally fence/drain the relevant legacy and in-flight writers. Database mode and evidence SHA-256 values are not proof of external fencing, delivery, or consent.

Use the deployed, compatible CLI and the designated `LINE_CHANNEL_ID`. Generate a fresh UUID for the session and retain the operator's review records separately. `maintenance-status` returns only admission mode, generation, CAS revision, the selected channel's session and handoff metadata, and last same-generation reopen receipt. No contents or source identifiers are returned.

- `pnpm legacy maintenance-begin GENERATION OBSERVED_REVISION SESSION_UUID REVIEW_EVIDENCE_SHA256 reviewed-maintenance-window` closes an open generation atomically, advances the revision, and records the session. An identical retry of a still-active begin is safe. Initial closed, restoring, unrelated closed or pending-recovery runtimes are rejected.
- For an active session, add `SESSION_UUID MAINTENANCE_REVISION` to the existing `import FILE reviewed-lifecycle-manifest`, `freeze DIGEST WRITER_EVIDENCE_SHA256 all-legacy-writers-fenced`, and `activate DIGEST EVIDENCE_FILE reviewed-consumer-and-owner-evidence` commands. Use the revision returned by begin. Import is immutable; exact freeze/activate evidence can be retried in their resulting state during this session. Other sessions, channels, generations and revisions fail. The existing reconcile/deny/ack-cleanup commands retain their owner and lifecycle semantics.
- Before import the operator can abandon the transfer and reopen using the same session and expected manifest `none` only if the selected channel actually has no handoff. For an existing or newly activated handoff provide its exact reviewed digest. A prepared or frozen handoff cannot reopen. After a partial handoff, use status and resume the remaining identical steps; never change the digest or clear the handoff to make admission pass. Return to reviewed recovery if completion cannot be proven.
- `pnpm legacy maintenance-resume GENERATION MAINTENANCE_REVISION SESSION_UUID DIGEST_OR_NONE RESUME_EVIDENCE_SHA256 reviewed-writers-fenced-and-policy` requires the reviewed externally fenced/drained writers, compatible denial/cleanup authority and single accepted webhook disposition. The transaction checks the selected handoff and preserves the global 026 admission trigger. Update and last receipt are atomic. The receipt binds session, generation, new revision, expected manifest and both evidence hashes. A lost result can be checked with status or retried with the exact same arguments; the previous session cannot reopen a later closure. Preserve the receipt and signed operator evidence together. Do not treat a digest as confirmation that the underlying evidence was signed or reviewed.

Recovery quiesce or restore supersedes a routine session and invalidates its marker even when already closed. Never run an older recovery or legacy operator executable while the maintenance session is active. A recovery generation cannot be opened with a previous maintenance session. Do not use `recovery admit` as an ordinary resume or manufacture a recovery record. After a failed command check the durable state, keep the runtime closed where required, and do not replay unknown external effects. Before any real window rehearse the exact sequence and failure/recovery paths against an isolated copy; plan a separately authorized live cutoff and abort criteria.

The additive 035 schema introduces only maintenance admission state and its receipt. It must be applied as its own reviewed bounded schema expansion before using these commands. `node dist/src/tools/migrate.js maintenance-expand-035` accepts only the exact reviewed 034 or already-035 ledger, locks runtime_state with NOWAIT, and does not change admission. `verify-applied` requires the full current schema. The existing protected application-only release is verification-only and must not be used to apply 035; a separate reviewed release preview must bind the incumbent image, migration mode, verified new ledger, recovery pair and candidate image. No down-migration is part of rollback; old application/recovery compatibility is validated with the session settled, and the current compatible recovery CLI is mandatory during a maintenance session.

## Retirement completion

`pnpm legacy retirement-check EVIDENCE_FILE` reports blockers and returns nonzero until handoff, unknown publications, pending cleanup, rollback deadline and all evidence fields pass. Required evidence: `featuresDecided`, `consumersMigrated`, `lifecycleOwnersAccepted`, `outboxDrained`, `restoreAccepted`, `legacyCredentialsRejected`, `legacySchedulersDisabled`, `productionAccepted`, plus `rollbackUntil` in UTC.

This is a checklist validator, not authority to revoke credentials, disable jobs or archive repositories. A passing synthetic fixture is not actual retirement. Keep old code/resources and clean unmerged worktrees until real acceptance, explicit scope and bounded rollback are satisfied. Presenter releases remain Ray's responsibility.

### Lifecycle acceptance before removing the relay

Review of legacy source at `f3e39fe` found additional gates beyond the original inventory. Record each channel's owner, current route, accepted replacement or approved stop, verification evidence, rollback target and deadline. Never record raw webhook payloads, filenames or credentials.

- Helper handoff still runs legacy quote and media lifecycle processing before forwarding the signed batch. Reconcile legacy unsends, departure events and outstanding external effects with the retained cleanup owner. Test a repeated mixed batch and verify denial before ordinary work, one publication or reply at most, and no revived item after restore.
- Verify the disposition of main separately. The handoff branch can acknowledge an ignored event. An HTTP 200 alone cannot demonstrate feature parity.
- Inventory `POST /api/line/webhook/booking-vehicle` and `POST /api/line/webhook/booking-venue` independently, including standby and test channels. Confirm each active channel's own signing, destination, group scope, LIFF binding and single reservation outcome before switching that path. Leave unused channels disabled.

The read-only retirement check evaluates one database snapshot. A restoring runtime blocks handoff. An active source at or past its deadline blocks retirement even before the next bounded sweep. A terminal source needs completed cleanup with a valid receipt digest. Reconcile unknown publications using the original owner's evidence. The check never performs a sweep, acknowledges cleanup or changes admission. Re-run after lifecycle work and immediately before retirement while the old writers remain fenced.

### P2 channel evidence contract (read-only)

Before using the new checker, add these fields to the existing retirement evidence file. The previous aggregate-only file intentionally fails closed. No import, activation or recovery format changes.

- `manifestDigest` must match the imported manifest for the selected channel. `generation` must be the current runtime generation as a positive decimal string. Use the authorized handoff record. Recollect acceptance after recovery, even for an unchanged manifest.
- `channels` must have exactly the four keys below. Supply a distinct lowercase SHA-256 digest of each channel's separate signed decision record. Include the channel, manifest, generation, owner, actual console subscription and destination, tested route, disposition, rollback deadline and evidence in that record. Keep records private. For unused channels require verified non-use and an approved stop, never a placeholder.
- Missing, duplicate or malformed channel evidence returns `missing_retirement_evidence`. A different active manifest or generation returns `stale_retirement_evidence`. The checker validates shape and handoff scope only. Reviewers must verify signatures, contents, digest-to-channel mapping and current cloud evidence separately.

| Channel | Source path to verify before any change | Required acceptance or blocker |
| --- | --- | --- |
| helper | Legacy suffix /helper versus direct Harness /api/line/webhook | Keep signed relay until unsend, quoted-message denial, group departure, expiry, outstanding Asset and publication cleanup are accounted for. Test duplicate delivery with one reply and restore with no revival. |
| main | Legacy suffix /main | Handoff may ignore it. Require separate weekly paper, profile, binding and pending intent decisions. Never forward main as helper. |
| booking-vehicle | Exact suffix /booking-vehicle | Verify dedicated relay and receiver independently from the helper vehicle group and LIFF. Confirm one Operations result and cancellation or approved stop. |
| booking-venue | Exact suffix /booking-venue | Verify its own subscription, signing, group, LIFF and Operations scope or approved stop. Do not reuse vehicle evidence. |

Before retiring workers, reconcile the attachment app scaler, scan queue, pending leases, failed deliveries, durable tombstones, original deadlines, Presenter identities, audit outbox and backup restore. A Manual job can still be started by release or scheduled assurance workflows. Inventory those triggers separately. Preserve shared Redis, database, storage and identities until ownership is confirmed.

This step changes only local evidence validation. To withdraw it, revert the checker and its tests through review and retain all evidence. Never interpret a pass from an older checker as authorization. No traffic, credential or resource changes follow automatically.
