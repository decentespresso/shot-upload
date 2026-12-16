# Decent shot upload plugin

`shot-upload.reaplugin` uploads eligible Decaid espresso shots to the signed-in user's Decent account. It keeps the live `shotStored` path, covers historical shots imported from de1app when they have verified captured machine identity, and reconciles missed local shots while the machine is idle.

This repository is the plugin's source of truth. Decaid bundles a pinned, checksum-verified release and associates installed copies with this repository for later updates.

## Install

Download `shot-upload.reaplugin-vX.Y.Z.zip` from Releases and install it through Decaid's plugin settings, or install the repository's `main` branch through Decaid.

Automatic upload is off by default. Enable **Upload shots automatically** in the plugin settings to opt in. That single switch covers live shots and prior and future de1app history with verified machine identity for both new and existing users; there is no separate history toggle, per-batch confirmation, or migration. Existing saved choices, including users who already enabled automatic upload, are preserved.

## Imported de1app history

Decaid persists de1app history with `de1app-<clock>` IDs, where the clock is a
numeric integer. Those persisted IDs are recognized after a restart even without
event logs. Malformed IDs with the reserved `de1app-` prefix fail closed and are
never uploaded.

When **Upload shots automatically** is on, eligible imported history is included
in automatic uploads, including history stored before the setting was enabled and
edits made later. Eligibility reads the persisted record: it requires
`workflow.machine.provenanceStatus === "captured"` and a canonical positive
decimal firmware serial number string from 1 to 2147483647 without leading zeros
(for example `"1234"`), and that serial must pass the
existing linked-machine ownership guard. Missing provenance status,
`"unavailable"`, unknown status, missing or zero serial, mock, malformed or
mismatching identity, and a serial that conflicts with a previously uploaded
serial are not sent. Imported history never fills identity gaps from the
connected machine, plugin cache, event payload, user selection, global settings,
or legacy `settings.sn`. Unlinked serials use the same pause behavior as other
shots. Missing identity is not recorded as a permanent rejection, so older
de1app records remain local unless later updated with verified identity, and a
later verified attribution can be uploaded initially. Note edits synchronize as
replacements on the original confirmed serial; an old blocked snapshot is never
uploaded after disabling automatic upload or after conflicting re-attribution.

New hosts can send one `shotsImported` event for a batch; older hosts may still
send individual `shotStored` events for imported shots. Both routes only wake the
existing bounded idle reconciliation instead of per-shot work or queues, and
periodic reconciliation covers restarts and missed events. Live shots keep
priority. List summaries known to be ineligible are skipped without per-ID full
reads. Automatic and manual import uploads fail closed until Decaid's existing
startup upload-history reads (`lastUploadedShot`, `uploadedMachines`, and
`uploadedRevisions`) have been restored; missing keys count as empty only after
their read returns. Restored last-upload evidence is retained independently of
later live uploads in the existing history maps, and genuine import edit events
received before restoration finishes are coalesced and re-evaluated once ready.
Ownership pauses follow the validated current serial rather than the import ID,
and summaries for serials already known paused under the
current account guard are skipped. Each pass submits at most five items,
including import attempts that reached the upload proxy. Repeated events,
retries, restarts, and overlapping routes do not produce duplicates for records
with a stored revision timestamp or other existing upload evidence; revisionless
edits rely on host-supplied updates and are not independently deduplicated.

Manual upload of the latest shot (`POST .../upload`) remains an explicit action
independent of **Upload shots automatically**, but imported shots must satisfy
the same persisted identity and ownership checks. If the latest imported shot is
ineligible, the manual endpoint returns an explicit skipped result rather than
falling back to the connected machine. Legacy and live manual fallback behavior
is unchanged.

## Upload pauses

Before uploading, the plugin checks the shot's original serial against
`support/api/sn?onlyespressomachines=1&withskus=1` through Decaid's authenticated
proxy. A missing serial or an upload HTTP 403 pauses that serial for the session;
other linked machines can keep uploading. Live, imported, backlog, replacement,
and manual uploads share this guard. The plugin preserves paused shots without
rewriting their machine identity or marking them permanently rejected.

HTTP 401 pauses the account's uploads and asks the user to sign in again.
Machine-list outages or unexpected responses hold uploads with a one-minute
backoff, without claiming the machine is unlinked. Existing transient upload
retries and permanent document rejections, including HTTP 400, are unchanged.
Machine-list rows accept bare numeric or `DE1-<digits>` serials, or serial/SKU
pairs, with LF, CRLF, or CR line endings. The `0` sentinel and malformed or unexpected
plain text are outages, not ownership determinations.

Restarting refreshes ownership. Decaid's `decentAccountChanged` event also
invalidates the cache; uploads resume only after the new lookup confirms the
serial is linked. Restart is a check trigger, not a recovery prerequisite.
Serial pauses and their notification deduplication are reset on each account
generation, so a new account never inherits the previous account's notices.
Returning from the native Support action invalidates the uploader cache; its
own authenticated lookup/backoff determines recovery. Account changes during
an active request discard stale failures and trigger immediate reconciliation.
The plugin needs `proxy.decent_api`, `proxy.decent_api.write`, and `notifications`.
This version requires a Decaid host supporting the generic notification contract;
older hosts that reject unknown permissions cannot load its manifest.

Pending replacements scan at most five entries per pass, independently of the
upload budget, and continue from their previous position. Known paused shots,
and import replacements whose confirmed original serial is paused, do not reload
their full records until ownership is refreshed. Authentication pauses
stop both replacement and backlog scans immediately.

The status endpoint includes `pausedSerials` and `authenticationPaused`.
`uploadPaused` carries `{reason, serialNumber, message, timestamp}`, with reason
`unlinked_serial` or `authentication` and a null serial for authentication.
The plugin supplies the native notice through `host.notify`: `ownership` opens
its HTTPS Support URL, while `authentication` opens native account settings.
An outstanding ownership notice stays current when more serials pause, so an
active Support action is not retired by backlog scanning. Reading a notice does
not remove it or resume uploads; there is no generic user-dismissal event.
Authentication replaces the ownership notice. Account changes clear only this
plugin's notices. A targeted
`notificationAction` with ID `ownership`, action
`support`, and phase `returned` triggers a fresh ownership check. Merely opening
the link, a failed launch, or an unrelated action cannot resume uploads.
Decaid renders these through its native notification center without interpreting
upload policy or clearing unrelated messages. The plugin's existing UI and
`uploadPaused` event also retain their pause information.

The plugin tracks pending, accepted and rejected notices separately from
upload pauses. It correlates `notificationResult` with the request ID returned by
`host.notify`. Capacity and storage rejection schedule a 60-second notice retry,
including authentication notices. These retries do not reconcile or upload shots.
Acceptance, resolution, account changes, supersession and unload cancel them.
Validation rejection does not retry. Older hosts without request IDs retain the
previous best-effort delivery behavior. Opening or closing Decaid's notification
list does not resolve the pause or resume uploads. Returning from Support keeps
the existing condition while ownership is checked again. An unchanged pause is
not republished as a new occurrence. A completed successful reconciliation with
no remaining pause withdraws the condition; it does not retain a resumed notice.

## Links to uploaded shots

After a shot uploads, the plugin records a link to view it in the user's Decent
account — `https://decentespresso.com/support/espressomachine?view=chart&sn=<serial>&id=<id>`
(built from the machine serial and the shot id the server returns). The most
recent 10 links are kept and exposed through the plugin's HTTP endpoints:

- `GET /api/v1/plugins/shot-upload.reaplugin/status` — includes `lastUrl` and `recentUploads`.
- `GET /api/v1/plugins/shot-upload.reaplugin/recent` — JSON `{ok, shots:[{id, sn, url, title, ts}]}`.
- `GET /api/v1/plugins/shot-upload.reaplugin/ui` — an HTML page listing the recent uploads as links.

The `shotUploaded` event also carries `{id, sn, url}` for the just-uploaded shot.

## Development

The distributable source is plain JavaScript and JSON under `shot-upload.reaplugin/`. It has no build step or package dependencies.

```bash
node --check shot-upload.reaplugin/plugin.js
node --test test/*.test.js
```

The tests exercise the public plugin lifecycle and HTTP interfaces with an in-memory Decaid host.

## Release

1. Update `version` in `shot-upload.reaplugin/manifest.json`.
2. Update `VERSION` in `shot-upload.reaplugin/plugin.js` to the same value.
3. Commit and push the change.
4. Tag that commit as `vX.Y.Z` and push the tag.

GitHub Actions validates the committed versions, tests the plugin, packages the top-level `shot-upload.reaplugin/` directory, and publishes one ZIP release asset.

The committed version must never be lower than the latest release because Decaid also supports installing directly from `main`.
