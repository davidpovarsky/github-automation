'use strict';

const test = require('node:test');
const assert = require('node:assert/strict');
const fs = require('node:fs');
const path = require('node:path');

// Every exercised boundary must use the explicit synthetic fixture below.
globalThis.fetch = async () => { throw new Error('Live network is forbidden in Direct Notify unit tests'); };

const {
  executeDirectNotify,
  normalizeConfig,
  resolveScopeEnabled,
  short,
  runUrl,
  runButton,
  visibleStep,
  activityView,
  statusFor,
  matchingActivities,
  sortActivities,
  resetConfigCacheForTests,
} = require('../live-refresh/index.js');

const {
  instrument,
  renderRefresh,
  shouldSkipWorkflow,
} = require('../scripts/instrument-workflows.js');

function createHarness({
  run = {},
  jobs = [],
  config = { enabled: true, repositories: { '*': true }, branches: { '*': { '*': true } }, endExistingWhenDisabled: true },
  configFailure = false,
  githubFailure = false,
  notifyFailure = false,
  endFailures = {},
  throttleStart = false,
  activities = [],
  onStart = null,
} = {}) {
  resetConfigCacheForTests();
  const calls = [];
  const baseRun = {
    id: 42,
    run_attempt: 1,
    status: 'in_progress',
    conclusion: null,
    name: 'CI Workflow',
    head_branch: 'main',
    repository: { full_name: 'davidpovarsky/demo', owner: { login: 'davidpovarsky' } },
    run_number: 12,
    html_url: 'https://github.com/davidpovarsky/demo/actions/runs/42',
    ...run,
  };
  const baseJobs = jobs.length
    ? jobs
    : [
        {
          id: 101,
          name: 'Build Job',
          status: 'in_progress',
          conclusion: null,
          steps: [
            { number: 1, name: 'Setup', status: 'completed' },
            { number: 2, name: 'Live Activity · refresh', status: 'in_progress' },
            { number: 3, name: 'Compile App', status: 'queued' },
          ],
        },
      ];

  const currentActivities = [...activities];

  const mockFetch = async (url, init = {}) => {
    const urlStr = String(url);
    const method = init.method || 'GET';
    const body = init.body ? JSON.parse(init.body) : null;
    calls.push({ url: urlStr, method, body, headers: init.headers });

    if (urlStr.includes('raw.githubusercontent.com')) {
      if (configFailure) throw new Error('Simulated config network error');
      return {
        ok: true,
        status: 200,
        json: async () => config,
      };
    }

    if (urlStr.includes('api.github.com')) {
      if (githubFailure) {
        return {
          ok: false,
          status: 500,
          text: async () => 'Simulated GitHub 500 error',
        };
      }
      if (urlStr.includes('/jobs')) {
        return {
          ok: true,
          status: 200,
          json: async () => ({ jobs: baseJobs }),
        };
      }
      return {
        ok: true,
        status: 200,
        json: async () => baseRun,
      };
    }

    if (urlStr.includes('push.getnotifyapp.com')) {
      if (notifyFailure) {
        return {
          ok: false,
          status: 503,
          text: async () => 'Simulated Notify 503',
        };
      }

      if (method === 'GET') {
        return {
          ok: true,
          status: 200,
          json: async () => ({ activities: currentActivities }),
        };
      }

      if (method === 'POST') {
        const isStart = !urlStr.includes('/LA');
        if (isStart && throttleStart) {
          return {
            ok: false,
            status: 429,
            headers: { get: (hdr) => hdr.toLowerCase() === 'retry-after' ? '6780' : null },
            json: async () => ({
              error: 'Too Many Requests',
              message: 'Apple is silently ignoring Live Activity starts for this device right now: 5 in a row were accepted but no tile ever appeared.',
              unansweredStarts: 5,
              retryAfterSeconds: 6780,
              openingTheAppMayHelp: false,
            }),
          };
        }
        const actId = isStart ? `LA_${Date.now()}_${Math.random().toString(36).slice(2, 6)}` : 'LA_UPDATED';
        if (isStart) {
          const newAct = {
            activityId: actId,
            state: 'starting',
            content: body,
            createdAt: new Date().toISOString(),
          };
          currentActivities.push(newAct);
          if (onStart) onStart(currentActivities);
        }
        return {
          ok: true,
          status: 200,
          json: async () => ({ ok: true, activityId: actId }),
        };
      }

      if (method === 'DELETE') {
        const idMatch = urlStr.match(/live-activity\/([^?]+)/);
        const delId = idMatch ? decodeURIComponent(idMatch[1]) : '';
        if (endFailures[delId] === 'network') throw new Error('Synthetic Notify end connection failure');
        if (endFailures[delId] === 'http') {
          return { ok: false, status: 503, text: async () => 'Synthetic Notify end 503' };
        }
        const idx = currentActivities.findIndex(a => a.activityId === delId);
        if (idx >= 0) currentActivities.splice(idx, 1);
        return {
          ok: true,
          status: 200,
          json: async () => ({ ok: true, state: 'ended' }),
        };
      }
    }

    throw new Error(`Unexpected mock URL: ${urlStr}`);
  };

  const defaultInputs = {
    event: 'refresh',
    deviceId: 'DEV_123',
    token: 'TOK_SECRET',
    githubToken: 'gh_token',
    sourceRepository: 'davidpovarsky/demo',
    sourceRunId: '42',
    sourceRunAttempt: '1',
    sourceBranch: 'main',
  };

  return { mockFetch, defaultInputs, calls, currentActivities };
}

function terminalFixtures() {
  return ['LA_END_OLDER', 'LA_END_NEWER'].map((activityId, index) => ({
    activityId, state: 'active',
    content: { button: { url: 'https://github.com/davidpovarsky/demo/actions/runs/42' } },
    createdAt: `2026-10-07T${10 + index}:00:00Z`,
  }));
}

test('terminal acknowledgement: partial HTTP failure reports only the successful end', async () => {
  const h = createHarness({ activities: terminalFixtures(), run: { status: 'completed', conclusion: 'success' },
    endFailures: { LA_END_NEWER: 'http' } });
  const result = await executeDirectNotify({ ...h.defaultInputs, event: 'final' }, h.mockFetch);
  assert.equal(result.ok, false); assert.equal(result.status, 'error');
  assert.equal(result.reason, 'notify_end_error'); assert.equal(result.count, 1); assert.equal(result.failedCount, 1);
  assert.equal(result.conclusion, 'Success');
  assert.deepEqual(h.currentActivities.map(a => a.activityId), ['LA_END_NEWER']);
  assert.equal(h.calls.filter(c => c.method === 'DELETE').length, 2, 'A failed first end must not skip the next match');
  assert.equal(h.calls.filter(c => c.method === 'POST').length, 0);
});

test('terminal acknowledgement: all HTTP failures are reported without throwing', async () => {
  const h = createHarness({ activities: terminalFixtures(), run: { status: 'completed', conclusion: 'cancelled' },
    endFailures: { LA_END_NEWER: 'http', LA_END_OLDER: 'http' } });
  const result = await executeDirectNotify({ ...h.defaultInputs, event: 'final' }, h.mockFetch);
  assert.equal(result.ok, false); assert.equal(result.status, 'error');
  assert.equal(result.reason, 'notify_end_error'); assert.equal(result.count, 0); assert.equal(result.failedCount, 2);
  assert.equal(result.conclusion, 'Cancelled'); assert.equal(h.currentActivities.length, 2);
  assert.equal(h.calls.filter(c => c.method === 'DELETE').length, 2);
});

test('terminal acknowledgement: a network failure remains fail-open and is not counted as an end', async () => {
  const h = createHarness({ activities: terminalFixtures(), run: { status: 'completed', conclusion: 'failure' },
    endFailures: { LA_END_NEWER: 'network' } });
  const result = await executeDirectNotify({ ...h.defaultInputs, event: 'final' }, h.mockFetch);
  assert.equal(result.ok, false); assert.equal(result.reason, 'notify_end_error');
  assert.equal(result.count, 1); assert.equal(result.failedCount, 1); assert.equal(result.conclusion, 'Failed');
  assert.equal(h.calls.filter(c => c.method === 'DELETE').length, 2);
});

test('terminal acknowledgement: disabled cleanup reports partial failure accurately', async () => {
  const h = createHarness({ activities: terminalFixtures(), endFailures: { LA_END_NEWER: 'http' },
    config: { enabled: false, repositories: { '*': true }, branches: {}, endExistingWhenDisabled: true } });
  const result = await executeDirectNotify({ ...h.defaultInputs, event: 'refresh' }, h.mockFetch);
  assert.equal(result.ok, false); assert.equal(result.reason, 'notify_end_error');
  assert.equal(result.count, 1); assert.equal(result.failedCount, 1); assert.equal(result.conclusion, 'Disabled');
  assert.equal(h.calls.filter(c => c.method === 'POST').length, 0);
});

test('terminal acknowledgement: full success keeps the established result shape', async () => {
  const h = createHarness({ activities: terminalFixtures(), run: { status: 'completed', conclusion: 'success' } });
  const result = await executeDirectNotify({ ...h.defaultInputs, event: 'final' }, h.mockFetch);
  assert.deepEqual(result, { ok: true, status: 'ended', count: 2, conclusion: 'Success' });
  assert.equal(h.currentActivities.length, 0);
});

test('terminal acknowledgement: endExistingWhenDisabled false policy is unchanged', async () => {
  const h = createHarness({ activities: terminalFixtures(), run: { status: 'completed', conclusion: 'success' },
    config: { enabled: false, repositories: { '*': true }, branches: {}, endExistingWhenDisabled: false } });
  const result = await executeDirectNotify({ ...h.defaultInputs, event: 'final' }, h.mockFetch);
  assert.deepEqual(result, { ok: true, status: 'skipped', reason: 'disabled_by_config' });
  assert.equal(h.calls.filter(c => c.method === 'DELETE').length, 0);
});

// 1. start with no existing activity
test('start with no existing activity creates a new activity without new=1', async () => {
  const h = createHarness();
  const res = await executeDirectNotify({ ...h.defaultInputs, event: 'start' }, h.mockFetch);
  assert.equal(res.ok, true);
  assert.match(res.status, /^started/);
  const startCall = h.calls.find(c => c.method === 'POST' && c.url.includes('/live-activity/DEV_123'));
  assert.ok(startCall);
  assert.equal(startCall.url.includes('new=1'), false, 'Should not use new=1 when device has 0 activities');
  assert.equal(startCall.body.title, 'demo');
  assert.equal(startCall.body.symbol, 'hammer.fill');
  assert.equal(startCall.body.tint, '#0A84FF');
  assert.equal(startCall.body.button.url, 'https://github.com/davidpovarsky/demo/actions/runs/42');
});

// 2. start with existing matching activity
test('start with existing matching activity ensures/updates and does not create second activity', async () => {
  const existing = {
    activityId: 'LA_EXISTING',
    state: 'active',
    content: { button: { url: 'https://github.com/davidpovarsky/demo/actions/runs/42' } },
    createdAt: '2026-10-07T12:00:00Z',
  };
  const h = createHarness({ activities: [existing] });
  const res = await executeDirectNotify({ ...h.defaultInputs, event: 'start' }, h.mockFetch);
  assert.equal(res.ok, true);
  assert.equal(res.status, 'updated');
  assert.equal(res.activityId, 'LA_EXISTING');
  const startCalls = h.calls.filter(c => c.method === 'POST' && !c.url.includes('/LA'));
  assert.equal(startCalls.length, 0);
  const updateCall = h.calls.find(c => c.method === 'POST' && c.url.includes('LA_EXISTING'));
  assert.ok(updateCall);
});

// 3. refresh existing activity
test('refresh existing activity updates canonical activity', async () => {
  const existing = {
    activityId: 'LA_CANONICAL',
    state: 'active',
    content: { button: { url: 'https://github.com/davidpovarsky/demo/actions/runs/42' } },
    createdAt: '2026-10-07T12:00:00Z',
  };
  const h = createHarness({ activities: [existing] });
  const res = await executeDirectNotify({ ...h.defaultInputs, event: 'refresh' }, h.mockFetch);
  assert.equal(res.ok, true);
  assert.equal(res.status, 'updated');
  assert.equal(res.activityId, 'LA_CANONICAL');
  const updateCall = h.calls.find(c => c.method === 'POST' && c.url.includes('LA_CANONICAL'));
  assert.equal(updateCall.body.status, 'Running');
  assert.equal(updateCall.body.tint, '#0A84FF');
});

// 4. final success
test('final success ends matching activity with Success status', async () => {
  const existing = {
    activityId: 'LA_CANONICAL',
    state: 'active',
    content: { button: { url: 'https://github.com/davidpovarsky/demo/actions/runs/42' } },
    createdAt: '2026-10-07T12:00:00Z',
  };
  const h = createHarness({
    activities: [existing],
    run: { status: 'completed', conclusion: 'success' },
  });
  const res = await executeDirectNotify({ ...h.defaultInputs, event: 'final' }, h.mockFetch);
  assert.equal(res.ok, true);
  assert.equal(res.status, 'ended');
  assert.equal(res.conclusion, 'Success');
  const delCall = h.calls.find(c => c.method === 'DELETE' && c.url.includes('LA_CANONICAL'));
  assert.ok(delCall);
  assert.equal(delCall.body.status, 'Success');
  assert.equal(delCall.body.tint, '#30D158');
  assert.equal(delCall.body.progress, 100);
  assert.equal(delCall.body.keepFor, 60);
  assert.equal(h.calls.filter(c => c.method === 'POST' && !c.url.includes('/LA')).length, 0);
});

// 5. final failure
test('final failure ends matching activity with Failed status and red tint', async () => {
  const existing = {
    activityId: 'LA_FAIL',
    state: 'active',
    content: { button: { url: 'https://github.com/davidpovarsky/demo/actions/runs/42' } },
    createdAt: '2026-10-07T12:00:00Z',
  };
  const h = createHarness({
    activities: [existing],
    run: { status: 'completed', conclusion: 'failure' },
  });
  const res = await executeDirectNotify({ ...h.defaultInputs, event: 'final' }, h.mockFetch);
  assert.equal(res.ok, true);
  assert.equal(res.conclusion, 'Failed');
  const delCall = h.calls.find(c => c.method === 'DELETE' && c.url.includes('LA_FAIL'));
  assert.equal(delCall.body.status, 'Failed');
  assert.equal(delCall.body.tint, '#FF453A');
  assert.equal(delCall.body.progress, 100);
  assert.equal(delCall.body.keepFor, 60);
});

// 6. final cancellation
test('final cancellation ends matching activity with Cancelled status', async () => {
  const existing = {
    activityId: 'LA_CANCEL',
    state: 'active',
    content: { button: { url: 'https://github.com/davidpovarsky/demo/actions/runs/42' } },
    createdAt: '2026-10-07T12:00:00Z',
  };
  const h = createHarness({
    activities: [existing],
    run: { status: 'completed', conclusion: 'cancelled' },
  });
  const res = await executeDirectNotify({ ...h.defaultInputs, event: 'final' }, h.mockFetch);
  assert.equal(res.ok, true);
  assert.equal(res.conclusion, 'Cancelled');
  const delCall = h.calls.find(c => c.method === 'DELETE' && c.url.includes('LA_CANCEL'));
  assert.equal(delCall.body.status, 'Cancelled');
  assert.equal(delCall.body.tint, '#FF9F0A');
  assert.equal(delCall.body.progress, 100);
  assert.equal(delCall.body.keepFor, 60);
});

// 6b. final timeout
test('final timed_out uses failed red treatment', async () => {
  const existing = {
    activityId: 'LA_TIMEOUT',
    state: 'active',
    content: { button: { url: 'https://github.com/davidpovarsky/demo/actions/runs/42' } },
  };
  const h = createHarness({ activities: [existing], run: { status: 'completed', conclusion: 'timed_out' } });
  await executeDirectNotify({ ...h.defaultInputs, event: 'final' }, h.mockFetch);
  const delCall = h.calls.find(c => c.method === 'DELETE' && c.url.includes('LA_TIMEOUT'));
  assert.deepEqual(delCall.body, { progress: 100, status: 'Timed Out', tint: '#FF453A', keepFor: 60 });
});

// 7. final ends every duplicate matching activity
test('final ends every duplicate matching activity', async () => {
  const acts = [
    { activityId: 'LA_D1', state: 'active', content: { button: { url: 'https://github.com/davidpovarsky/demo/actions/runs/42' } }, createdAt: '2026-10-07T10:00:00Z' },
    { activityId: 'LA_D2', state: 'active', content: { button: { url: 'https://github.com/davidpovarsky/demo/actions/runs/42' } }, createdAt: '2026-10-07T11:00:00Z' },
    { activityId: 'LA_D3', state: 'active', content: { button: { url: 'https://github.com/davidpovarsky/demo/actions/runs/42' } }, createdAt: '2026-10-07T12:00:00Z' },
  ];
  const h = createHarness({
    activities: acts,
    run: { status: 'completed', conclusion: 'success' },
  });
  const res = await executeDirectNotify({ ...h.defaultInputs, event: 'final' }, h.mockFetch);
  assert.equal(res.ok, true);
  assert.equal(res.count, 3);
  const deleteCalls = h.calls.filter(c => c.method === 'DELETE');
  assert.equal(deleteCalls.length, 3);
});

// 8. simultaneous refreshes
test('simultaneous refreshes safely update canonical without creating duplicates', async () => {
  const existing = {
    activityId: 'LA_MAIN',
    state: 'active',
    content: { button: { url: 'https://github.com/davidpovarsky/demo/actions/runs/42' } },
    createdAt: '2026-10-07T12:00:00Z',
  };
  const h = createHarness({ activities: [existing] });
  const tasks = Array.from({ length: 25 }, () => executeDirectNotify(h.defaultInputs, h.mockFetch));
  const results = await Promise.all(tasks);
  assert.equal(results.every(r => r.ok && r.status === 'updated'), true);
  const startCalls = h.calls.filter(c => c.method === 'POST' && !c.url.includes('/LA'));
  assert.equal(startCalls.length, 0);
});

// 9. simultaneous starts and duplicate reconciliation
test('simultaneous starts reconcile and delete duplicates immediately', async () => {
  // Simulate race condition where during start a concurrent worker created LA_RACER
  const h = createHarness({
    onStart: (activities) => {
      activities.push({
        activityId: 'LA_RACER',
        state: 'active',
        content: { button: { url: 'https://github.com/davidpovarsky/demo/actions/runs/42' } },
        createdAt: new Date(Date.now() - 500).toISOString(),
      });
    },
  });

  const res = await executeDirectNotify({ ...h.defaultInputs, event: 'start' }, h.mockFetch);
  assert.equal(res.ok, true);
  assert.equal(res.status, 'started_reconciled');
  const deleteCalls = h.calls.filter(c => c.method === 'DELETE');
  assert.ok(deleteCalls.length >= 1);
});

// 10. duplicate reconciliation during refresh
test('duplicate reconciliation during refresh deletes older duplicates', async () => {
  const acts = [
    { activityId: 'LA_OLD', state: 'active', content: { button: { url: 'https://github.com/davidpovarsky/demo/actions/runs/42' } }, createdAt: '2026-10-07T10:00:00Z' },
    { activityId: 'LA_NEW', state: 'active', content: { button: { url: 'https://github.com/davidpovarsky/demo/actions/runs/42' } }, createdAt: '2026-10-07T11:00:00Z' },
  ];
  const h = createHarness({ activities: acts });
  const res = await executeDirectNotify(h.defaultInputs, h.mockFetch);
  assert.equal(res.ok, true);
  assert.equal(res.status, 'updated');
  assert.equal(res.activityId, 'LA_NEW');
  const delCall = h.calls.find(c => c.method === 'DELETE' && c.url.includes('LA_OLD'));
  assert.ok(delCall);
});

// 11. exact URL matching
test('exact URL matching isolates runs by full Actions URL', () => {
  const target = 'https://github.com/davidpovarsky/demo/actions/runs/42';
  const list = {
    activities: [
      { activityId: 'LA_MATCH', state: 'active', content: { button: { url: target } } },
      { activityId: 'LA_OTHER', state: 'active', content: { button: { url: 'https://github.com/davidpovarsky/demo/actions/runs/43' } } },
    ],
  };
  const matches = matchingActivities(list, target);
  assert.equal(matches.length, 1);
  assert.equal(matches[0].activityId, 'LA_MATCH');
});

// 12. unrelated activities untouched
test('unrelated activities on same device are untouched', async () => {
  const unrelated = {
    activityId: 'LA_UNRELATED',
    state: 'active',
    content: { button: { url: 'https://github.com/davidpovarsky/other/actions/runs/999' } },
    createdAt: '2026-10-07T12:00:00Z',
  };
  const matching = {
    activityId: 'LA_MATCHING',
    state: 'active',
    content: { button: { url: 'https://github.com/davidpovarsky/demo/actions/runs/42' } },
    createdAt: '2026-10-07T12:00:00Z',
  };
  const h = createHarness({
    activities: [unrelated, matching],
    run: { status: 'completed', conclusion: 'success' },
  });
  await executeDirectNotify({ ...h.defaultInputs, event: 'final' }, h.mockFetch);
  const deleteCalls = h.calls.filter(c => c.method === 'DELETE');
  assert.equal(deleteCalls.length, 1);
  assert.ok(deleteCalls[0].url.includes('LA_MATCHING'));
  assert.ok(!deleteCalls.some(c => c.url.includes('LA_UNRELATED')));
});

// 13. missing secrets -> fail open
test('missing secrets fails open without throwing', async () => {
  const h = createHarness();
  const res = await executeDirectNotify({ ...h.defaultInputs, deviceId: '', token: '' }, h.mockFetch);
  assert.equal(res.ok, true);
  assert.equal(res.status, 'skipped');
  assert.equal(res.reason, 'missing_credentials');
  assert.equal(h.calls.length, 0);
});

// 14. Notify error -> fail open
test('Notify error fails open without throwing', async () => {
  const h = createHarness({ notifyFailure: true });
  const res = await executeDirectNotify(h.defaultInputs, h.mockFetch);
  assert.equal(res.ok, false);
  assert.equal(res.status, 'error');
  assert.equal(res.reason, 'notify_list_error');
});

// 15. GitHub API error -> fail open
test('GitHub API error fails open without throwing', async () => {
  const h = createHarness({ githubFailure: true });
  const res = await executeDirectNotify(h.defaultInputs, h.mockFetch);
  assert.equal(res.ok, false);
  assert.equal(res.status, 'error');
  assert.equal(res.reason, 'github_api_error');
});

// 16. config globally disabled
test('config globally disabled skips creation and ends existing if configured', async () => {
  const existing = {
    activityId: 'LA_DIS',
    state: 'active',
    content: { button: { url: 'https://github.com/davidpovarsky/demo/actions/runs/42' } },
  };
  const h = createHarness({
    activities: [existing],
    config: { enabled: false, repositories: { '*': true }, branches: {}, endExistingWhenDisabled: true },
  });
  const res = await executeDirectNotify(h.defaultInputs, h.mockFetch);
  assert.equal(res.ok, true);
  assert.equal(res.status, 'ended');
  assert.equal(res.conclusion, 'Disabled');
  const delCall = h.calls.find(c => c.method === 'DELETE');
  assert.ok(delCall);
});

// 17. repository disabled
test('config repository disabled skips notification', async () => {
  const h = createHarness({
    config: { enabled: true, repositories: { 'davidpovarsky/demo': false }, branches: {}, endExistingWhenDisabled: false },
  });
  const res = await executeDirectNotify(h.defaultInputs, h.mockFetch);
  assert.equal(res.ok, true);
  assert.equal(res.status, 'skipped');
  assert.equal(res.reason, 'disabled_by_config');
});

// 18. branch disabled
test('config branch disabled skips notification', async () => {
  const h = createHarness({
    config: { enabled: true, repositories: { '*': true }, branches: { 'davidpovarsky/demo': { feature: false } }, endExistingWhenDisabled: false },
  });
  const res = await executeDirectNotify({ ...h.defaultInputs, sourceBranch: 'feature' }, h.mockFetch);
  assert.equal(res.ok, true);
  assert.equal(res.status, 'skipped');
  assert.equal(res.reason, 'disabled_by_config');
});

// 19. config unavailable fails closed for start/refresh but allows cleanup on completion
test('config unavailable fails closed for refresh but cleans up on completed run', async () => {
  const hRefresh = createHarness({ configFailure: true });
  const resRefresh = await executeDirectNotify(hRefresh.defaultInputs, hRefresh.mockFetch);
  assert.equal(resRefresh.ok, true);
  assert.equal(resRefresh.status, 'skipped');
  assert.equal(resRefresh.reason, 'config_unavailable');

  const existing = {
    activityId: 'LA_CLEAN',
    state: 'active',
    content: { button: { url: 'https://github.com/davidpovarsky/demo/actions/runs/42' } },
  };
  const hEnd = createHarness({
    configFailure: true,
    activities: [existing],
    run: { status: 'completed', conclusion: 'success' },
  });
  const resEnd = await executeDirectNotify({ ...hEnd.defaultInputs, event: 'final' }, hEnd.mockFetch);
  assert.equal(resEnd.ok, true);
  assert.equal(resEnd.status, 'ended');
});

// 20. metric truncation
test('metric values are safely truncated to 16 characters max', () => {
  assert.equal(short('short'), 'short');
  assert.equal(short('1234567890123456'), '1234567890123456');
  assert.equal(short('12345678901234567'), '123456789012345…');
  assert.equal(short('12345678901234567').length, 16);
});

// 21. instrumentation steps hidden
test('instrumentation steps are hidden from visible steps', () => {
  const job = {
    steps: [
      { name: 'Live Activity · refresh', status: 'in_progress' },
      { name: 'Real build step', status: 'queued' },
    ],
  };
  const step = visibleStep(job);
  assert.equal(step.name, 'Real build step');
});

// 22. next real step selection
test('next real step is selected when refresh is in progress', () => {
  const job = {
    steps: [
      { name: 'Checkout', status: 'completed' },
      { name: 'Live Activity · refresh', status: 'in_progress' },
      { name: 'Compile IPA', status: 'queued' },
      { name: 'Upload', status: 'queued' },
    ],
  };
  const step = visibleStep(job);
  assert.equal(step.name, 'Compile IPA');
});

// 23. matrix jobs
test('matrix jobs contribute accurately to progress and done count', () => {
  const run = { name: 'Matrix Test', status: 'in_progress' };
  const jobs = [
    { id: 1, name: 'test (node 18)', status: 'completed' },
    { id: 2, name: 'test (node 20)', status: 'completed' },
    { id: 3, name: 'test (node 22)', status: 'in_progress', steps: [{ name: 'Test', status: 'in_progress' }] },
    { id: 4, name: 'test (node 24)', status: 'queued' },
  ];
  const view = activityView(run, jobs);
  assert.equal(view.completed, 2);
  assert.equal(view.total, 4);
  assert.equal(view.progress, 50);
});

// 24. parallel jobs
test('parallel jobs contribute to overall total count', () => {
  const run = { name: 'Parallel Test', status: 'in_progress' };
  const jobs = [
    { id: 1, name: 'Lint', status: 'completed' },
    { id: 2, name: 'Unit Tests', status: 'in_progress', steps: [{ name: 'Jest', status: 'in_progress' }] },
    { id: 3, name: 'E2E Tests', status: 'in_progress', steps: [{ name: 'Playwright', status: 'in_progress' }] },
  ];
  const view = activityView(run, jobs);
  assert.equal(view.completed, 1);
  assert.equal(view.total, 3);
  assert.equal(view.progress, 33);
});

// 25. rerun / run_attempt handling
test('mismatched run attempt is skipped cleanly', async () => {
  const h = createHarness({ run: { run_attempt: 2 } });
  const res = await executeDirectNotify({ ...h.defaultInputs, sourceRunAttempt: '1' }, h.mockFetch);
  assert.equal(res.ok, true);
  assert.equal(res.status, 'skipped');
  assert.equal(res.reason, 'run_attempt_mismatch');
});

// 26. lifecycle types
test('lifecycle: bridge template does not listen to requested, listens to in_progress and completed', () => {
  const bridgeYaml = fs.readFileSync(path.join(__dirname, '../templates/live-activity-bridge.yml'), 'utf8');
  assert.doesNotMatch(bridgeYaml, /-\s*requested/);
  assert.match(bridgeYaml, /-\s*in_progress/);
  assert.match(bridgeYaml, /-\s*completed/);
  assert.match(bridgeYaml, /event:\s*\${{\s*github\.event\.action == 'completed' && 'final' \|\| 'start'\s*}}/);
});

// 26b. start with existing starting activity
test('start: existing starting activity treats start as in flight without creating another', async () => {
  const existing = {
    activityId: 'LA_STARTING',
    state: 'starting',
    content: { button: { url: 'https://github.com/davidpovarsky/demo/actions/runs/42' } },
    createdAt: '2026-10-07T12:00:00Z',
  };
  const h = createHarness({ activities: [existing] });
  const res = await executeDirectNotify({ ...h.defaultInputs, event: 'start' }, h.mockFetch);
  assert.equal(res.ok, true);
  assert.equal(res.status, 'existing_starting_activity');
  assert.equal(res.activityId, 'LA_STARTING');
  const startCalls = h.calls.filter(c => c.method === 'POST' && !c.url.includes('/LA'));
  assert.equal(startCalls.length, 0);
});

// 26c. refresh with no matching activity
test('refresh: refresh with no matching activity skips cleanly without creating activity', async () => {
  const h = createHarness({ activities: [] });
  const res = await executeDirectNotify({ ...h.defaultInputs, event: 'refresh' }, h.mockFetch);
  assert.equal(res.ok, true);
  assert.equal(res.status, 'no_existing_activity');
  const postCalls = h.calls.filter(c => c.method === 'POST');
  assert.equal(postCalls.length, 0);
});

// 26d. refresh with starting activity
test('refresh: refresh with starting activity does not issue start or update', async () => {
  const existing = {
    activityId: 'LA_STARTING',
    state: 'starting',
    content: { button: { url: 'https://github.com/davidpovarsky/demo/actions/runs/42' } },
    createdAt: '2026-10-07T12:00:00Z',
  };
  const h = createHarness({ activities: [existing] });
  const res = await executeDirectNotify({ ...h.defaultInputs, event: 'refresh' }, h.mockFetch);
  assert.equal(res.ok, true);
  assert.equal(res.status, 'existing_starting_activity');
  const postCalls = h.calls.filter(c => c.method === 'POST');
  assert.equal(postCalls.length, 0);
});

// 26e. 100 simultaneous refreshes with no activity
test('refresh: 100 simultaneous refreshes with no activity produce ZERO starts', async () => {
  const h = createHarness({ activities: [] });
  const tasks = Array.from({ length: 100 }, () =>
    executeDirectNotify({ ...h.defaultInputs, event: 'refresh' }, h.mockFetch)
  );
  const results = await Promise.all(tasks);
  assert.equal(results.every(r => r.ok && r.status === 'no_existing_activity'), true);
  const postCalls = h.calls.filter(c => c.method === 'POST');
  assert.equal(postCalls.length, 0);
});

// 26f. 100 sequential refreshes with no activity
test('refresh: 100 sequential refreshes with no activity produce ZERO starts', async () => {
  const h = createHarness({ activities: [] });
  for (let i = 0; i < 100; i++) {
    const res = await executeDirectNotify({ ...h.defaultInputs, event: 'refresh' }, h.mockFetch);
    assert.equal(res.ok, true);
    assert.equal(res.status, 'no_existing_activity');
  }
  const postCalls = h.calls.filter(c => c.method === 'POST');
  assert.equal(postCalls.length, 0);
});

// 26g. throttling handling
test('throttling: 429 response on start is parsed correctly and fails open', async () => {
  const h = createHarness({ throttleStart: true });
  const res = await executeDirectNotify({ ...h.defaultInputs, event: 'start' }, h.mockFetch);
  assert.equal(res.ok, true);
  assert.equal(res.status, 'notify_start_throttled');
  assert.equal(res.retryAfterSeconds, 6780);
  assert.equal(res.unansweredStarts, 5);
  assert.equal(res.openingTheAppMayHelp, false);
  const postCalls = h.calls.filter(c => c.method === 'POST' && !c.url.includes('/LA'));
  assert.equal(postCalls.length, 1, 'Should not retry immediately');
});

// 26h. subsequent refresh calls do not trigger start after 429
test('throttling: subsequent refresh calls do not trigger start after throttled start', async () => {
  const h = createHarness({ throttleStart: true });
  await executeDirectNotify({ ...h.defaultInputs, event: 'start' }, h.mockFetch);
  const resRefresh = await executeDirectNotify({ ...h.defaultInputs, event: 'refresh' }, h.mockFetch);
  assert.equal(resRefresh.ok, true);
  assert.equal(resRefresh.status, 'no_existing_activity');
  const postCalls = h.calls.filter(c => c.method === 'POST' && !c.url.includes('/LA'));
  assert.equal(postCalls.length, 1, 'Only original start attempted, refresh did not start');
});

// 26i. concurrency
test('concurrency: one start followed by many refreshes while starting produces exactly ONE start call', async () => {
  const h = createHarness({ activities: [] });
  const startRes = await executeDirectNotify({ ...h.defaultInputs, event: 'start' }, h.mockFetch);
  assert.equal(startRes.ok, true);
  assert.equal(startRes.status, 'started');

  const refreshTasks = Array.from({ length: 25 }, () =>
    executeDirectNotify({ ...h.defaultInputs, event: 'refresh' }, h.mockFetch)
  );
  const refreshResults = await Promise.all(refreshTasks);
  assert.equal(refreshResults.every(r => r.ok && r.status === 'existing_starting_activity'), true);

  const startCalls = h.calls.filter(c => c.method === 'POST' && !c.url.includes('/LA'));
  assert.equal(startCalls.length, 1);
});

// 26j. new=1 policy
test('new=1 policy: start uses new=1 only when another unrelated activity exists', async () => {
  const unrelated = {
    activityId: 'LA_UNRELATED',
    state: 'active',
    content: { button: { url: 'https://github.com/davidpovarsky/other-repo/actions/runs/999' } },
  };
  const h = createHarness({ activities: [unrelated] });
  const res = await executeDirectNotify({ ...h.defaultInputs, event: 'start' }, h.mockFetch);
  assert.equal(res.ok, true);
  assert.equal(res.useNew, true);
  const startCall = h.calls.find(c => c.method === 'POST' && !c.url.includes('/LA'));
  assert.ok(startCall);
  assert.equal(startCall.url.includes('new=1'), true);
});

test('new=1 policy: refresh never uses new=1', async () => {
  const existing = {
    activityId: 'LA_MINE',
    state: 'active',
    content: { button: { url: 'https://github.com/davidpovarsky/demo/actions/runs/42' } },
  };
  const h = createHarness({ activities: [existing] });
  await executeDirectNotify({ ...h.defaultInputs, event: 'refresh' }, h.mockFetch);
  const new1Calls = h.calls.filter(c => c.url.includes('new=1'));
  assert.equal(new1Calls.length, 0);
});

// 26k. final never creates
test('final: final never creates an activity when none exists', async () => {
  const h = createHarness({ activities: [] });
  const res = await executeDirectNotify({ ...h.defaultInputs, event: 'final' }, h.mockFetch);
  assert.equal(res.ok, true);
  assert.equal(res.status, 'ended');
  assert.equal(res.count, 0);
  const postCalls = h.calls.filter(c => c.method === 'POST');
  assert.equal(postCalls.length, 0);
});

// 27. in_progress -> start/ensure
test('in_progress event ensures single activity', async () => {
  const existing = {
    activityId: 'LA_RUNNING',
    state: 'active',
    content: { button: { url: 'https://github.com/davidpovarsky/demo/actions/runs/42' } },
  };
  const h = createHarness({ activities: [existing], run: { status: 'in_progress' } });
  const res = await executeDirectNotify({ ...h.defaultInputs, event: 'start' }, h.mockFetch);
  assert.equal(res.ok, true);
  assert.equal(res.status, 'updated');
});

// 28. completed -> final
test('completed event triggers final cleanup', async () => {
  const existing = {
    activityId: 'LA_DONE',
    state: 'active',
    content: { button: { url: 'https://github.com/davidpovarsky/demo/actions/runs/42' } },
  };
  const h = createHarness({ activities: [existing], run: { status: 'completed', conclusion: 'success' } });
  const res = await executeDirectNotify({ ...h.defaultInputs, event: 'final' }, h.mockFetch);
  assert.equal(res.ok, true);
  assert.equal(res.status, 'ended');
});

// 29. bridge does not trigger itself
test('bridge does not trigger itself and workflow template excludes recursion', () => {
  const bridgeYaml = fs.readFileSync(path.join(__dirname, '../templates/live-activity-bridge.yml'), 'utf8');
  assert.match(bridgeYaml, /!Live Activity Bridge/);
  assert.match(bridgeYaml, /github\.event\.workflow_run\.name != 'Live Activity Bridge'/);
  assert.equal(shouldSkipWorkflow('live-activity-bridge.yml', bridgeYaml), true);
});

// 30. instrumentation idempotency
test('instrumentation is strictly idempotent', () => {
  const yaml = `name: Build\non: [push]\njobs:\n  test:\n    runs-on: ubuntu-latest\n    steps:\n      - uses: actions/checkout@v4\n      - run: npm test\n`;
  const first = instrument(yaml);
  assert.equal(first.modified, true);
  assert.equal(first.refreshes, 2);
  const second = instrument(first.text);
  assert.equal(second.modified, false);
  assert.equal(second.refreshes, 0);
  assert.equal(first.text, second.text);
});

// 31. partial instrumentation
test('partial instrumentation adds refreshes only before uninstrumented steps', () => {
  const yaml = `name: Build\njobs:\n  test:\n    steps:\n      - name: Live Activity · refresh\n        uses: davidpovarsky/github-automation/live-refresh@main\n        continue-on-error: true\n        with:\n          event: refresh\n          device_id: \${{ secrets.NOTIFY_DEVICE_ID }}\n          token: \${{ secrets.NOTIFY_DEVICE_TOKEN }}\n          github_token: \${{ github.token }}\n      - uses: actions/checkout@v4\n      - run: npm test\n`;
  const res = instrument(yaml);
  assert.equal(res.modified, true);
  assert.equal(res.refreshes, 1);
});

// 32. multiline conditions
test('multiline conditions are preserved accurately', () => {
  const yaml = `jobs:\n  build:\n    steps:\n      - name: Deploy\n        if: >\n          github.ref == 'refs/heads/main' &&\n          success()\n        run: ./deploy.sh\n`;
  const res = instrument(yaml);
  assert.match(res.text, /if: >\n\s+github\.ref == 'refs\/heads\/main' &&/);
  assert.equal((res.text.match(/if: >/g) || []).length, 2);
});

// 33. unnamed run/uses steps
test('unnamed run and uses steps are handled seamlessly', () => {
  const yaml = `jobs:\n  build:\n    steps:\n      - uses: actions/setup-node@v4\n      - run: node --version\n`;
  const res = instrument(yaml);
  assert.equal(res.refreshes, 2);
  assert.match(res.text, /uses: actions\/setup-node@v4/);
  assert.match(res.text, /run: node --version/);
});

// 34. permissions preservation
test('workflow permissions are preserved and actions: read is added when needed', () => {
  const yaml = `name: CI\npermissions:\n  contents: read\n  packages: write\njobs:\n  build:\n    steps:\n      - run: echo ok\n`;
  const res = instrument(yaml);
  assert.match(res.text, /actions: read/);
  assert.match(res.text, /contents: read/);
  assert.match(res.text, /packages: write/);
});
