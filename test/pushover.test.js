import assert from 'node:assert/strict';
import test from 'node:test';

import { loadConfig } from '../src/config.js';
import { createLogger } from '../src/logger.js';
import {
  buildAlertNotification,
  buildFailureNotification,
  buildTestNotification,
  createPushoverChannel,
  PushoverError,
} from '../src/notify/pushover.js';
import { startPushoverServer } from './fixtures/pushoverServer.js';

const silent = createLogger({ level: 'silent' });

function configFor(apiUrl, extra = {}) {
  return loadConfig({
    FOXESS_USERNAME: 'owner@example.com',
    FOXESS_PASSWORD: 'secret',
    NOTIFY_CHANNELS: 'pushover',
    PUSHOVER_TOKEN: 'app-token',
    PUSHOVER_USER: 'user-key',
    PUSHOVER_API_URL: apiUrl,
    STATE_FILE: '/tmp/pushover-test/state.json',
    LOG_LEVEL: 'silent',
    ...extra,
  });
}

const alert = (overrides = {}) => ({
  id: 'a1',
  title: 'Grid Voltage Fault',
  severity: 'critical',
  occurredAt: '2026-07-08T03:30:37.000Z',
  timezone: 'Australia/Melbourne',
  site: 'Home Roof',
  device: 'SN-0001',
  ...overrides,
});

test('alert notifications summarise the batch', () => {
  const config = configFor('http://127.0.0.1:1/x');
  const built = buildAlertNotification({
    alerts: [
      alert(),
      alert({ id: 'a2', title: 'Battery Low Temperature', severity: 'warning', occurredAt: '2026-07-08T01:00:00.000Z' }),
    ],
    sources: [{ label: 'Home Roof · active', url: 'https://www.foxesscloud.com/v2/plants/alarm?GROUPID=1' }],
    config,
  });

  assert.equal(built.title, '[FoxESS] 2 alerts · 1 critical, 1 warning');
  assert.equal(built.priority, 2, 'an error-level alert escalates to emergency');
  assert.equal(built.url, 'https://www.foxesscloud.com/v2/plants/alarm?GROUPID=1');
  assert.equal(built.urlTitle, 'Open FoxESS Cloud');
  // 13:30 local (AEST), not 03:30 UTC
  assert.match(built.message, /^\[CRIT\] 07\/08 13:30 Grid Voltage Fault \(Home Roof \/ SN-0001\)$/m);
  assert.match(built.message, /\[WARN\] 07\/08 11:00 Battery Low Temperature/);
});

test('warnings and lower severities stay at normal priority', () => {
  for (const severity of ['warning', 'info', 'unknown']) {
    const built = buildAlertNotification({ alerts: [alert({ severity })], config: configFor('http://x/y') });
    assert.equal(built.priority, 0, `${severity} must not be emergency`);
  }
});

test('the severity mapping can be overridden globally', () => {
  const quiet = buildAlertNotification({
    alerts: [alert()],
    config: configFor('http://x/y', { PUSHOVER_PRIORITY: '-1' }),
  });
  assert.equal(quiet.priority, -1, 'an explicit PUSHOVER_PRIORITY wins over the mapping');
});

test('the error-level priority is configurable', () => {
  const high = buildAlertNotification({
    alerts: [alert()],
    config: configFor('http://x/y', { PUSHOVER_CRITICAL_PRIORITY: '1' }),
  });
  assert.equal(high.priority, 1, 'high instead of emergency');

  const quiet = buildAlertNotification({
    alerts: [alert()],
    config: configFor('http://x/y', { PUSHOVER_CRITICAL_PRIORITY: '0' }),
  });
  assert.equal(quiet.priority, 0);
});

test('check failures are normal priority by default and never emergency', () => {
  const config = configFor('http://x/y');
  assert.equal(buildFailureNotification({ error: new Error('boom'), config }).priority, 0);

  // Opt-in escalation for the monitor itself.
  const escalated = buildFailureNotification({
    error: new Error('boom'),
    config: configFor('http://x/y', { PUSHOVER_ERROR_PRIORITY: '2' }),
  });
  assert.equal(escalated.priority, 2);
});

test('long batches are truncated and mention how many were omitted', () => {
  const alerts = Array.from({ length: 9 }, (_, index) =>
    alert({ id: `a${index}`, title: `Fault ${index}`, severity: 'info' }),
  );
  const built = buildAlertNotification({ alerts, config: configFor('http://x/y', { PUSHOVER_MAX_ALERTS: '3' }) });

  assert.equal(built.message.split('\n').length, 4);
  assert.match(built.message, /\+6 more/);
  assert.ok(built.message.length <= 1024);
});

test('a huge message stays inside the Pushover limit', () => {
  const alerts = Array.from({ length: 5 }, (_, index) =>
    alert({ id: `a${index}`, title: 'X'.repeat(80), site: 'Y'.repeat(40), device: 'Z'.repeat(30) }),
  );
  const built = buildAlertNotification({ alerts, config: configFor('http://x/y', { PUSHOVER_MAX_ALERTS: '5' }) });
  assert.ok(built.message.length <= 1024, `message was ${built.message.length} chars`);
  assert.ok(built.title.length <= 250);
});

test('test notifications carry their priority in the title and body', () => {
  const normal = buildTestNotification({ config: configFor('http://x/y') });
  assert.equal(normal.priority, 0);
  assert.match(normal.title, /priority 0/);
  assert.match(normal.message, /Priority: 0 — normal/);

  const emergency = buildTestNotification({ config: configFor('http://x/y', { PUSHOVER_TEST_PRIORITY: '2' }) });
  assert.equal(emergency.priority, 2);
  assert.match(emergency.message, /emergency, repeats until acknowledged/);

  const high = buildTestNotification({ config: configFor('http://x/y', { PUSHOVER_TEST_PRIORITY: '1' }) });
  assert.equal(high.priority, 1);
  assert.match(high.message, /bypasses quiet hours/);
});

test('failure and test notifications are built', () => {
  const config = configFor('http://x/y');
  const failure = buildFailureNotification({ error: new Error('401 Invalid username or password'), attempts: 1, config });
  assert.match(failure.title, /alert check failed/);
  assert.match(failure.message, /401 Invalid username or password/);
  assert.equal(failure.priority, 0);

  const testMessage = buildTestNotification({ config });
  assert.match(testMessage.title, /test notification/);
  assert.match(testMessage.message, /Pushover is configured correctly/);
});

test('delivers a form post with the expected fields', async () => {
  const server = await startPushoverServer();
  try {
    const channel = createPushoverChannel(configFor(server.url), silent);
    // A warning has no retry/expire, which keeps this assertion simple.
    const payload = channel.buildAlerts({ alerts: [alert({ severity: 'warning' })], sources: [] });
    await channel.deliver(payload);

    assert.equal(server.requests.length, 1);
    const { params, headers } = server.requests[0];
    assert.equal(params.token, 'app-token');
    assert.equal(params.user, 'user-key');
    assert.equal(params.title, payload.title);
    assert.equal(params.message, payload.message);
    assert.equal(params.priority, '0');
    assert.match(headers['content-type'], /application\/x-www-form-urlencoded/);
    assert.ok(!Object.keys(params).includes('retry'), 'retry is only for emergency priority');
  } finally {
    await server.close();
  }
});

test('one request per configured user key', async () => {
  const server = await startPushoverServer();
  try {
    const channel = createPushoverChannel(configFor(server.url, { PUSHOVER_USER: 'u1,u2,u3' }), silent);
    await channel.deliver(channel.buildTest());
    assert.deepEqual(
      server.requests.map((request) => request.params.user),
      ['u1', 'u2', 'u3'],
    );
  } finally {
    await server.close();
  }
});

test('device and sound are forwarded when configured', async () => {
  const server = await startPushoverServer();
  try {
    const channel = createPushoverChannel(
      configFor(server.url, { PUSHOVER_DEVICE: 'phone,tablet', PUSHOVER_SOUND: 'siren' }),
      silent,
    );
    await channel.deliver(channel.buildTest());
    assert.equal(server.requests[0].params.device, 'phone,tablet');
    assert.equal(server.requests[0].params.sound, 'siren');
  } finally {
    await server.close();
  }
});

test('error-level alerts send an emergency with retry and expire by default', async () => {
  const server = await startPushoverServer();
  try {
    const channel = createPushoverChannel(configFor(server.url), silent);
    await channel.deliver(channel.buildAlerts({ alerts: [alert()], sources: [] }));
    const { params } = server.requests[0];
    assert.equal(params.priority, '2', 'critical alerts page until acknowledged');
    assert.equal(params.retry, '300');
    assert.equal(params.expire, '3600');
  } finally {
    await server.close();
  }
});

test('emergency retry and expire are configurable', async () => {
  const server = await startPushoverServer();
  try {
    const channel = createPushoverChannel(
      configFor(server.url, { PUSHOVER_RETRY: '90', PUSHOVER_EXPIRE: '7200' }),
      silent,
    );
    await channel.deliver(channel.buildAlerts({ alerts: [alert()], sources: [] }));
    assert.equal(server.requests[0].params.retry, '90');
    assert.equal(server.requests[0].params.expire, '7200');
  } finally {
    await server.close();
  }
});

test('an API rejection becomes a PushoverError with the service message', async () => {
  const server = await startPushoverServer({ failUsers: new Set(['user-key']) });
  try {
    const channel = createPushoverChannel(configFor(server.url), silent);
    await assert.rejects(
      () => channel.deliver(channel.buildTest()),
      (error) => {
        assert.ok(error instanceof PushoverError);
        assert.match(error.message, /user key is invalid/);
        assert.deepEqual(error.errors, ['user key is invalid']);
        return true;
      },
    );
  } finally {
    await server.close();
  }
});

test('a partial multi-user failure still counts as delivered', async () => {
  const server = await startPushoverServer({ failUsers: new Set(['u2']) });
  try {
    const channel = createPushoverChannel(configFor(server.url, { PUSHOVER_USER: 'u1,u2' }), silent);
    const result = await channel.deliver(channel.buildTest());
    assert.equal(result.ok, true);
    assert.equal(result.failed, 1);
  } finally {
    await server.close();
  }
});
