# GitHub Actions Live Activity automation

## Current checked-in notification path

Instrumented source workflows and the Live Activity Bridge use
`davidpovarsky/github-automation/live-refresh@main`. Its action manifest runs
`live-refresh/index.js` on Node 24 and sends requests directly to Notify.
It reads GitHub run/job state, applies the central `config.json`, and matches
existing device activities by the exact GitHub Actions run URL.

- `start` adopts an existing matching activity or starts one and performs best-effort duplicate reconciliation.
- `refresh` updates an existing activity; it does not create an activity when none exists.
- `final` ends matching activities. An unavailable central configuration still permits completion cleanup; existing disabled-scope policy is unchanged.

The action receives Notify device/token and GitHub token inputs or their documented
environment fallbacks. It masks token values in Actions output. The historical
account-wide rollout is recorded in
[`migration/DIRECT_NOTIFY_ROLLOUT.md`](migration/DIRECT_NOTIFY_ROLLOUT.md); that
dated report is not a new deployment or device-acceptance claim.

## Results and build behavior

Notification errors remain fail-open for the source build. `main()` does not mark
the build failed when `executeDirectNotify()` reports a notification error.
The returned result still needs to describe what was acknowledged correctly:

- Successful completion retains `{ ok: true, status: 'ended', count, conclusion }`.
- Partial or total end failure returns `ok: false`, `status: 'error'`,
  `reason: 'notify_end_error'`, the number of acknowledged ends in `count`, and
  the number of unsuccessful attempts in `failedCount`.

An acknowledgement count describes API calls; it does not establish what was
rendered or dismissed on a physical device. The action continues attempting the
remaining matching activities after an individual end failure.

## Retained historical implementation

`worker/`, `wrangler.toml`, and the manually dispatchable workflow marked
`Deploy Live Activity Worker (Deprecated)` are retained historical source. They
are not used by the current instrumented `live-refresh` action. The older Worker
plan is documented, with its superseded status, in
[`migration/LIVE_ACTIVITY_MIGRATION.md`](migration/LIVE_ACTIVITY_MIGRATION.md).
This repository review does not deploy that Worker or change notification credentials.

## Focused offline checks

The result-contract regression cases reuse the existing synthetic Direct Notify
fixture. They reject live network calls and can be run without dependencies:

```sh
node --test --test-name-pattern='terminal acknowledgement|^final |^final: final|^completed event|^config globally disabled|^Notify error' test/direct-notify.test.js
```

The bounded review and open policy questions are recorded in
[`migration/SOURCE_INTEGRITY_REVIEW_20261202.md`](migration/SOURCE_INTEGRITY_REVIEW_20261202.md).
