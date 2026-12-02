# Historical event-driven Worker plan — superseded

The current instrumented notification path is the Direct-to-Notify action in
`live-refresh/action.yml` and `live-refresh/index.js`. The checked-in
[`DIRECT_NOTIFY_ROLLOUT.md`](DIRECT_NOTIFY_ROLLOUT.md) records the 2026-10-07
migration away from Cloudflare and a continuous polling monitor. The deployment
workflow is explicitly marked deprecated. The root README describes the current
source path.

This document retains the earlier design context. It is not a current deployment
checklist, and following it is not required to use `live-refresh`.

## Earlier design and deployment proposal

The retained `worker/` implementation proposed a per-run Durable Object that
owned centralized GitHub/Notify credentials. Its source instrumentation action
would have sent only repository/run identifiers to `POST /v1/refresh`.

The historical deployment proposal required Cloudflare repository secrets,
forwarding the existing central service secrets through Wrangler, resolving a
stable Worker URL, checking `/health`, setting a Worker endpoint, and performing
an external-repository canary before source-repository rollout. These are
historical prerequisites, not tasks for the current Direct-to-Notify action.
The manual workflow remains in source for preservation and is marked deprecated.

## Retained Worker architecture

The Worker verifies a repository and run through GitHub, then uses a Durable
Object named `<repository>#<run_id>#<run_attempt>` to manage start/update/end state
and alarms. The endpoint accepts identifiers rather than caller-provided Notify
credentials, activity IDs or display payloads. These properties describe the
retained Worker code and must not be attributed to the active direct action.

The old plan kept the account polling monitor as a rollback path until Worker
deployment/canary acceptance. The later Direct Notify rollout superseded that
plan; it is the source for the historical rollout decision.

## Review qualification

The 2026-12-02 source review found an uncertain-start recovery issue in the
retained Worker's terminal transition. That finding is qualified as legacy
source behavior. No Worker deployment, live notification, or physical-device
failure is established by the finding, and the Worker was not changed by the
active-path acknowledgement repair.
