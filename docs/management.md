# Group management

The Account site retains its existing login/MFA/LINE linking, cancellation and account-switch flow. Account linking never activates a group. The Admin site admits the current canonical `admin` role; delegated legacy media permissions or wildcard permissions cannot substitute for that role.

Gateway `/api/line/harness/admin/*` routes are human-only, on the Admin production host, with a dedicated credential that defaults absent. They strip untrusted identity and private service headers. Harness repeats current Account authority checks, accepts actor identity only from this boundary, and rejects caller-selected actors. No credentials or real webhook ownership are configured by this implementation.

A signed group interaction creates an opaque short-lived setup reference. Website continuation derives the original LINE actor from that reference and requires the same currently bound Account Admin. Unbound continuation shows binding instructions only. Role remove/re-add, unbind/rebind, account changes, expiry, group mutation or runtime generation changes invalidate old approval. Saving settings is a draft, not activation or publication readiness.

Collection creation persists an actor-bound operation before calling Asset; retry uses the same key and name. Empty collections grant no reader access. A setup selects one destination and optionally one new reader, resolved through Account's existing audited directory. Reader identity and label come from Account, not browser labels. Group preview and confirmation recheck authority, membership, ACL and binding. Only a confirmed single-attempt Reply announcement permits the Asset ACL CAS and final local activation. Ambiguous announcement or ACL results remain closed; never replay a Reply to repair an unknown result. Start a fresh preview to approve current metadata.

Revocation is a website shrink operation available to a current Admin without LINE binding. Confirmation first commits sharing disabled and an applying operation, then calls Asset outside database locks. Retry reuses the same persisted operation and expected ACL revision. The remaining audience is restored only after exact Asset metadata, current Account authority and unchanged group/runtime fences match. Changed policy or unknown result remains closed. Pause/delete share the same domain commands with LINE private management; interaction leases fence late commands. Deletion closes policy immediately and uses bounded cleanup batches.

Direct chat exposes paginated group status, valid/failed counts and deterministic pause/delete previews only. Unbound users receive a fixed binding link; bound non-Admins receive a fixed explanation. No chat messages, filenames or original bytes are available through management. Content access remains the independent current-LINE-member protected path.

Stopping Presenter sharing preserves valid originals/publications for later reapproval. Changing destination closes the old destination and queues publication removal; it never migrates historical files. Previous collection reservations remain until unknown publications are resolved. Source deadlines never extend and inactive intervals are never backfilled.

Local evidence lives in the task ledger and ignored `.artifacts` logs. These tests do not establish real LINE announcement, device, CI or production acceptance. LIFF content/search UI is delivered with the search vertical, separately from website management.

Group deletion becomes terminal only after every source is denied and its
cleanup, publications, orphan references and pending jobs are reconciled. A
fresh current Admin who is still a group member can then start setup again;
this advances the group revision, clears its old destination and requires a new
preview plus original-group Reply announcement. Old source state, tombstones
and approval revisions are retained; no old content is restored automatically.

Draft collection reservations are reclaimed on a later configuration attempt only when no current approval, active binding, pending original/publication or unknown announcement can still own them. Collection-scoped transaction locking serializes reclamation with configuration and announcement. Unsent, expired or superseded drafts alone do not reserve a collection forever.

### Presenter file workspace

The authenticated website management transport accepts POST `/files/search` with optional `collectionId`, `groupId`, `query`, `status`, `attentionOnly` and continuation `cursor`. It lists up to 40 attachment metadata rows per page, confined to this channel's ordinary groups and the destination captured at intake. The current Website Admin may see a shared attachment's filename here; direct LINE chat management still has no filename access. Expired or revoked source names are redacted. No body, author identity, byte access credential or content ticket is exposed. An available row's item ID is usable on the existing reader-authorized Asset path. The attention queue contains failed files, expired sources that never reached an item, and current index failures for live shares. Optional `indexStatus: "failed"` identifies an extraction or index job failure for the current source revision and runtime generation. A published item remains available for download and removal. Index failures alone do not enable a publication retry.

POST `/files/{sourceId}/retry` and `/files/{sourceId}/remove` accept an actor-bound UUIDv4 `operationId` and the opaque decimal `expectedRevision` from the selected row. Show the selected file, folder and single-file sharing effect before sending remove. The expected revision is a positive decimal int64 fingerprint of this operation snapshot, scoped to the source and its current runtime/group/publication/job state. The durable receipt is the Audit event under that operation ID, committed with the mutation and wake. Retry requeues only recoverable original/publication jobs within current generation, rights, deadlines and source policy. Removal fences publication and schedules private Asset item cleanup without deleting the LINE original. Closed/restoring runtimes admit no writes. Deploy Audit receiver support for `line.source.retry` and `line.source.unshare` before enabling the write routes.

Ordinary group setup sends the original setup link and a persistent Flex message with setup and preview actions. The confirmation card accompanies the full disclosure; only the original group and current initiating bound Admin can use a valid confirmation. No push is used.

Group lookup uses POST `/groups/search` with optional `groupId`, `collectionId`, `pendingOnly`, and `cursor`. Filters apply before paging. Both GET `/groups` and POST search return `groups`, `hasMore`, and a continuation `cursor` when needed. A group's `pendingSetup` identifies an unexpired setup for the current bound actor in the current group/runtime generation. Saved drafts and previews must also match Account, binding and Admin revisions. An initial bootstrap carries no saved settings. A currently active group can have a pending draft. Opening it continues through the existing fresh membership and authority checks.


POST `/collections/search` lists the ordinary folder directory by cursor. For a setup picker, pass the current `setupId` with each page request. Each page omits live reservations belonging to another group and includes `selectedCollection: {id,name}` when the saved folder still resolves, even if it is outside that page. Follow the continuation cursor when `hasMore` is true, including after an empty filtered page. Saving the selection revalidates the folder and atomically claims the reservation. For an individual folder label outside setup, pass `collectionId` alone to return a single matching entry or an empty page.

GET `/groups/:id/readers` returns `collectionId` and `readers` from the same Asset response. Each reader entry is scoped to that collection ID. A folder view must match the returned ID to its selected folder before displaying that audience.
