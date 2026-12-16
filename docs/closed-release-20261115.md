# Closed release implementation

This implements the approved staged migration. Foundation PR #225 is applied;
the database lock was restored and existing Apps/Jobs remained unchanged.
It does not establish LINE/device acceptance or authorize early retirement.

## Scope and ownership

- Reuse PR CI as a callable main verification job. It must run every test/security
  gate on main and export the exact tested Linux image as an immutable artifact.
- A manual main-only workflow in repository ID 1456180919 publishes that artifact
  with the dedicated publisher identity; a separate production-environment job
  uses the deployer. Neither identity acquires additional permissions here.
- Only `hhc-line-harness-api` and manual `hhc-line-harness-migrate` in resource
  group `hhc-line-harness` are deployed. API uses 0.25 CPU/0.5 GiB, one replica;
  migration uses the same limits, one execution/replica, no retries, 300 seconds.
- Pin secret versions in Key Vault. API and migration use distinct DB logins and
  identities. The retained helper channel secret is copied securely into its
  dedicated slot, without rotating the old channel or token.
- Keep HARNESS_ENABLED, AGENT_ENABLED and EMBEDDING_ENABLED false. No worker,
  scaler, webhook change, group activation or legacy shutdown in this stage.
- Deploy migration first, require its exact execution to succeed, then deploy
  the private API. Validate preview scope and actual digest/identity/configuration
  and readiness. Failure preserves the legacy writer; do not downgrade the DB.

## Implementation and verification

1. Add failing tests for artifact provenance, deployment scope, pinned secrets,
   private ingress, disabled admission, resource limits and preview rejection.
2. Implement the single-image handoff and narrow closed-release renderer/runner;
   add the callable CI and manual workflow. No application behavior changes.
3. Run full PostgreSQL tests, typecheck, format, build, browser/image smoke and
   the new release checks. Three fresh independent reviewers per round; fix and
   repeat until no actionable findings, then required hosted CI before merge.
4. Bootstrap dedicated DB logins/privileges and exact secret slots through the
   owner path. Runtime roles cannot own schema, create objects or modify migration
   history. Cap API connections at 16 (two revisions), worker at 3, migration at 1.
   Bootstrap vector before the unprivileged migration role runs.
5. Release merged source through the manual workflow. Record source, run, artifact,
   registry digest, execution, revision and observed readiness separately.

## Later gates

Full lifecycle runtime, service caller credentials, recovery journal custody,
actual LINE membership/announcement and Asset contracts precede intake. Retain
the Taiwan proxy. Audit actual legacy sources and unknown operations before
single-writer handoff; preserve IDs/deadlines and verify cleanup ownership.
Only accepted cutover and the bounded rollback window permit legacy archival.
Presenter package/tag publication remains user-controlled.

Azure Container Apps does not expose a read-only-root setting in the selected
2025-07-01 resource schema. Docker's read-only image smoke is local evidence;
do not claim that mount policy is enforced by ACA. Runtime remains nonroot and
content intake stays disabled in this stage.

## Configured runtime release

The same manual workflow accepts `serving=true` after peer credentials and Asset policy are ready. The decoded `LINE_RUNTIME_IDENTITIES_B64` map pins the helper destination as both LINE channel scope and bot ID, the existing LINE Login channel, and the independently verified runtime generation. `RUNTIME_SECRET_URIS` supplies exact versioned Harness secret slots; secret values never enter workflow variables. The API remains private and the event worker consumes only `hhc-line-harness-wakes`, at most one execution with its own three-connection role. API credentials are not provided to the worker. Agent/embeddings remain disabled.

This option does not open database admission, change the LINE webhook, import old sources or retire their cleanup owner. Migration refuses a configured API or enabled/undrained queue worker; stop/drain writers through the existing recovery procedure before later schema releases. Human LINE/mobile/Presenter acceptance follows the usable deployment; the old version and cleanup responsibilities remain available during rollback.

## Original model and embedding wiring

The model follow-up completes the original plan's runtime wiring: OpenAI `gpt-6.1-terra` through the preserved OpenAI-only Taiwan CONNECT proxy; the existing Azure `hhc-bulletin-ai` deployment as fallback; and the existing Azure `text-embedding-3-small` deployment at 1536 dimensions. No Azure model deployment or capacity is changed. Existing credentials are copied to dedicated, versioned Harness slots without rotating the legacy channel/provider credentials.

The dedicated embedding identity can read only the Harness API database secret, pull the image and invoke the existing Azure resource. It cannot read LINE, reply, Account, Asset, Gateway, Audit or OpenAI secrets. Its separate scheduled job runs every 15 minutes, with one replica, no platform retry and a 660-second limit. The embedding pool uses at most three connections; with the API's eight, the shared 16-connection role retains headroom. The original-download worker retains its separate role and has no model credentials. Migration refuses either enabled or undrained background job.

The new database had no imported legacy sources at initial admission. This schedule indexes only new Harness sources; legacy Graph/media cleanup remains with the old service. Enabling an embedding provider does not bypass the existing index evaluation/activation gate or claim real-corpus retrieval quality. Human group/mobile/Presenter acceptance follows deployment.

Pricing snapshot checked 2026-11-15: [OpenAI standard pricing](https://developers.openai.com/api/docs/pricing) gives Terra input/output/cached/30m-write/12h-write of USD 1/5/0.05/1.25/2.50 per million tokens. [Microsoft's Global Standard Terra table](https://techcommunity.microsoft.com/blog/azure-ai-foundry-blog/gpt-6-1-terra-now-generally-available-in-microsoft-foundry-build-agents-that-see/4567769) confirms short-context input/output/cached/write at USD 1/5/0.05/1.25. The existing bounded run stays below the long-context tier. The embedding input snapshot is USD 0.02 per million tokens. Provider smoke, identity readback and semantic-index state must be reported separately from source tests.

## Mobile search and download entry

The optional `LINE_LIFF_ID` in this map enables the existing mobile app and result links. The renderer accepts only a LIFF ID belonging to the configured existing LINE Login channel, and passes it only to the API. The provider-side app uses `https://www.alive.org.tw/api/line/harness/app`, full view, and only `openid`; no existing channel token is rotated. The existing member checks still authorize every result/download. LINE mobile login and actual group membership remain device acceptance checks after deployment.

### Online booking schema expansion through 034

For the serving helper at commit `e0efc00d00b2d7c515750ad4326b954c8eec5069` (release 46952102180, schema 034), the normal Release Harness workflow accepts `serving=true` and `booking_expand_034=true`. The migration verifies the existing 034 ledger and returns without executing DDL. The current helper-only configuration must match the reviewed manifest. The API must be healthy in single-revision mode with one minimum replica. Each serving revision, draining replica, worker template and active job execution must use the verified old image or the immutable image published by this same release. This option leaves the LINE webhook, database admission, group allowlists and booking profiles unchanged.

The migration job verifies fingerprints for the whole historical ledger and every local SQL file. It accepts exactly the 031 baseline or an already complete 034. The schema change runs in one PostgreSQL 17 transaction with a 750 ms transaction limit, a 500 ms statement limit, and immediate acquisition of the existing groups/sources locks. On contention or timeout the transaction rolls back and deployment stops while the helper continues serving. Retry failed jobs in the same release run after contention ends. Any other pending migration requires the existing stop-and-drain workflow.

The release CI builds the pinned previous source with its own dependency lock. It exercises signed synthetic webhooks over local HTTP against PostgreSQL through lock contention, rollback, mixed revisions, old-consumer rollback and duplicate delivery. The ACA API switches in single-revision mode only once the candidate passes readiness. If a later job fails, retain the last healthy API and retry the failed deployment in the same run. Keep the expanded schema when rolling consumers back. Do not run the older migrator against 034.

### Application rollout on the serving helper

The reviewed baseline is Release Harness run 49690310273, attempt 2 (source `2577571b05f08da5a201a8c797a3ecd26ecbc379`). Verify the API, queue and embedding workers and the existing `verify-applied` Job against that receipt. Dispatch Release Harness on merged main with `serving=true`, `application_only=true`, and `booking_expand_034=false`.

For an application update after file writes have already opened, explicitly set `file_writes_live=true`. Both pinned and candidate dispatchers and recovery tools must understand the file actions. CI exercises the serving build and candidate together, retaining the pre-file incompatibility test. Before deployment and after dispatcher retirement, both unauthenticated empty probes must return 401. The receipt records `authentication-required`. This only confirms rejection of those probes. Verify the serving and standby Gateway configuration separately. Do not change route policy during the rollout. The default remains closed with both probes requiring 404 for the initial cutover. This option never enables file writes.

The application rollout admits the pinned previous writer digest and the candidate. Each stage checks the existing serving configuration, active and draining writers, and API health. The migration Job runs `verify-applied` in a read-only transaction and requires the candidate files and applied ledger to match the reviewed 034 fingerprint before API or worker changes. Database admission, booking activation and webhook ownership remain separate.

A different deployed baseline requires review of the writer pin and mixed-version fixture. For a partial rollout, retain the workflow receipts and reconcile the actual writer digests before retrying. A fresh publish can produce a different digest.

#### Opening the file writes and recovering a partial deployment

1. For the initial file cutover from an incompatible dispatcher, keep Gateway's two POSTs `/api/line/harness/admin/files/{id}/retry` and `/remove` closed while the Harness rolls out. Verify both active and standby Gateway revisions/configurations still use the deny fallback for these paths. The workflow also sends empty unauthenticated probes for both paths and requires 404. An unauthenticated response alone does not identify a Gateway revision.
2. Before opening the routes, retain the exact recovery image and dispatcher receipt with the backup owner as specified in [Recovery and release](recovery-release.md#recovery-tool-custody-after-enabling-file-writes). Open those routes only after Audit supports both actions, all Harness release stages succeeded and the final dispatcher receipt identifies the candidate's healthy serving revision and zero old API replicas. The old helper's API process runs its own Audit dispatcher and can permanently dead-letter an event it does not understand.
3. If deploy fails after publish, preserve the verified Gateway policy. For the initial cutover keep the routes closed. Reconcile stage receipts and the live API/jobs, then retry the failed deploy in **the same run** with `gh run rerun RUN_ID --failed`. A successful publish job supplies its original immutable digest to the repeated deploy job. Do not rerun all jobs or create another workflow dispatch for a partially applied digest. If the original run can no longer be retried, review and pin the observed partially deployed digest and source in a recovery PR before resuming.
4. Before rolling back to an API that predates the two Audit actions, close both routes through Gateway's reviewed release path. Confirm every serving and failover node has the closed config, old Gateway workers and their in-flight upstream POSTs have drained, and no request admitted by the old policy is still executing in Harness. Keep the compatible dispatcher running. From the authorized private Harness DB operations session run `psql -X -v ON_ERROR_STOP=1 -f scripts/file-audit-drain.sql`. A pending row includes delayed retries and live or expired leases. Every retained fact of either action blocks an incompatible rollback, including delivered rows. The old recovery tool reads the complete outbox history when exporting its journal and cannot decode these two actions. Keep a compatible dispatcher for all retained facts. After the routes have opened, every external restore requires the receipt-pinned API/dispatcher, worker and recovery CLI pair, even after live retention removes every file Audit fact. Require the recovery stop, staged-image and outbox checks before reconnecting any writer. Restore Audit availability first; use the existing audited recovery procedure for terminal failures and repeat the check. Never mark facts delivered, purge them or drop the worker to force completion. If request drain cannot be demonstrated or file facts remain retained, keep the compatible API or roll forward with the two producer handlers removed and compatible recovery code intact. Wait until that producer revision has retired, then repeat the DB check. Keep the routes closed until compatible writers and receivers are healthy again.

On a same-run failed-deploy retry, a terminally failed latest candidate may be replaced with a fresh revision of the same digest. Recovery requires the pinned previous revision to be healthy, have a replica and have 100% effective traffic. The failed candidate must have zero traffic and the expected image and configuration; other active or draining revisions block recovery. The new suffix identifies the retained run and retry attempt. The rollback and outbox checks above still apply before activating any incompatible dispatcher.

### Vehicle standby and single-group pilot

Before dispatch, store the exact UTF-8 runtime identity map as single-line base64 in the production environment secret `LINE_RUNTIME_IDENTITIES_B64`. Use a private stdin pipe. The encoding preserves one maskable value in GitHub Actions, while the environment secret provides confidentiality. Never put a live scope in a repository variable. The release deliberately fails closed without the secret.

The pinned API already has a dedicated vehicle profile in standby. Keep the original four identity fields, their order, versioned secret references and the helper settings unchanged. With empty groups and boolean standby set to true, leave the workflow input `vehicle_pilot_sha256` empty. This route verifies signed empty events only. LINE chat membership does not grant booking authority.

Before activation verify the actual LINE group with trusted channel evidence and its current membership, check the dedicated Account channel and Operations resource scope, and keep provider delivery off. Check pending and active assignments on the other channels. Confirm that the existing audience, review rules, return and notification settings are appropriate. Keep the reviewed standby configuration available for recovery.

For an approved pilot, replace the empty groups map with one group and one resource key and remove standby. Keep the config in the protected identity map. Supply the lowercase SHA-256 of the exact UTF-8 compact JSON profile string (no trailing newline) as the workflow input. This binds the dispatch to that reviewed configuration. Do not place raw identities or credentials in a dispatch input, log or receipt. Use application-only mode with the existing live file policy. Never combine this dispatch with a schema expansion or venue activation.

Verify the deployed API, all jobs, previous replica retirement and the signed empty webhook before enabling provider delivery. Only the approved group may use the designated resource. Keep the provider off during any failed or partial rollout. Reconcile receipts and serving digests before a same-run retry. To suspend, turn off provider delivery first, reconcile pending work and keep existing reservations and booking-only exclusions. Reverting a completed deployment requires a reviewed update of the writer pin and configuration for the new baseline.
