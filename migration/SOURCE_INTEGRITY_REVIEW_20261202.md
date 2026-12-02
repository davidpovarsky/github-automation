# SOURCE-04 bounded source-integrity review

## Scope and baseline

The review started from `main` commit
`61b34ae6d31e94afb6ceb8a836742275c495b0e2`, tree
`ca51c30931357b8da622f4b9d4535725c21e7dfa`. All 39 source files were restored in
an isolated checkout and their Git object hashes matched the authenticated
baseline. The baseline was archived before source changes. This is a complete
source snapshot with a shallow history boundary, not a complete-history backup.

The current instrumented action is Direct Notify: `live-refresh/action.yml`
runs `live-refresh/index.js`, and the instrumentation script names the
`live-refresh@main` subpath. The Worker deployment workflow and the rollout report
identify the Cloudflare design as deprecated. The older root README and Worker
migration guide were corrected accordingly.

## ARCH-AUTOMATION-002 — end results reported success after failures

The active Direct Notify final/disabled cleanup path caught every unsuccessful
DELETE, warned, and returned `ok: true` with the number of attempted matches as
`count`. A partial failure could therefore be represented as a fully successful
end operation.

The repair counts only resolved end acknowledgements. Partial/all failures use
the existing error-result convention, include a successful `count` and a
`failedCount`, and keep attempting the remaining matches. The successful result
shape, final status/tint/keepFor payloads, no-start completion behavior and
fail-open `main()` behavior remain intact. No extra service calls or automatic
retry loop were added.

## Focused verification

On Node v24.22.3, 15 selected checks reuse the existing Direct Notify fixture:

- Unmodified source: 11 pass and 4 expected regression assertions fail.
- Repaired source: 15 pass, 0 fail, 0 skip among the selected checks.
- Failure cases cover partial HTTP failure, total HTTP failure, a thrown
  connection failure and partial failure during configured disabled cleanup.
- Compatibility cases cover successful result shape, success/failure/cancelled/
  timed-out completion payloads, duplicate cleanup, no-start completion,
  existing fail-open errors, and unchanged disabled-scope policy.

Every service boundary is synthetic, and accidental global network calls fail
the tests. The broader repository suite was not repeated. No live Notify request,
credentials change, deployment or physical-device acceptance was performed.
Successful synthetic DELETE acknowledgements do not establish real-device dismissal.

## Qualified open observations

**ARCH-AUTOMATION-001, retained Worker only:** an uncertain successful start can
remain without a persisted activity ID; if the run completes before recovery,
the Worker marks the run finalized before searching for the existing activity.
The active Direct Notify implementation is a different path. This review did
not patch or execute the retained Worker.

**Disabled-scope completion policy:** with a disabled scope and
`endExistingWhenDisabled: false`, the active action skips cleanup even when the
run is complete. Whether completion should override that option requires an
owner contract decision. The repair preserves the current policy.
