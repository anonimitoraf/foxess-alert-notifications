import assert from 'node:assert/strict';
import { mkdtemp, readdir, rm } from 'node:fs/promises';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import test from 'node:test';

import { loadConfig } from '../src/config.js';
import { createLogger } from '../src/logger.js';
import { createNotifier, NotificationError } from '../src/notify/index.js';
import { startPushoverServer } from './fixtures/pushoverServer.js';

const silent = createLogger({ level: 'silent' });

const alert = {
  id: 'a1',
  title: 'Grid Voltage Fault',
  severity: 'critical',
  occurredAt: '2026-07-08T03:30:37.000Z',
  timezone: 'Australia/Melbourne',
  site: 'Home Roof',
  device: 'SN-0001',
};

async function withSetup(fn, { pushover = {}, extra = {} } = {}) {
  const dir = await mkdtemp(join(tmpdir(), 'foxess-notify-'));
  const server = await startPushoverServer(pushover);
  const config = loadConfig({
    FOXESS_USERNAME: 'owner@example.com',
    FOXESS_PASSWORD: 'secret',
    NOTIFY_CHANNELS: 'email,pushover',
    MAIL_TRANSPORT: 'json',
    MAIL_JSON_DIR: join(dir, 'outbox'),
    MAIL_TO: 'me@example.com',
    PUSHOVER_TOKEN: 'app-token',
    PUSHOVER_USER: 'user-key',
    PUSHOVER_API_URL: server.url,
    STATE_FILE: join(dir, 'state.json'),
    LOG_LEVEL: 'silent',
    ...extra,
  });
  const notifier = createNotifier(config, silent);
  try {
    return await fn({ config, notifier, server, dir });
  } finally {
    notifier.close();
    await server.close();
    await rm(dir, { recursive: true, force: true });
  }
}

const jsonMessages = async (dir) => {
  const files = await readdir(join(dir, 'outbox')).catch(() => []);
  return files.filter((file) => file.endsWith('.json'));
};

test('an alert is delivered to every enabled channel', async () => {
  await withSetup(async ({ notifier, server, dir }) => {
    const result = await notifier.notifyAlerts({
      alerts: [alert],
      sources: [{ label: 'active', url: 'https://www.foxesscloud.com/v2/plants/alarm' }],
    });

    assert.equal(result.delivered, true);
    assert.deepEqual(
      result.results.map((entry) => entry.channel),
      ['email', 'pushover'],
    );
    assert.ok(result.results.every((entry) => entry.ok));
    assert.equal((await jsonMessages(dir)).length, 1);
    assert.equal(server.requests.length, 1);
    assert.match(server.requests[0].params.title, /1 alert/);
  });
});

test('one failing channel still delivers through the other', async () => {
  await withSetup(
    async ({ notifier }) => {
      const result = await notifier.notifyAlerts({ alerts: [alert], sources: [] });
      assert.equal(result.delivered, true, 'email went out, so the run counts as delivered');
      const pushover = result.results.find((entry) => entry.channel === 'pushover');
      assert.equal(pushover.ok, false);
      assert.match(pushover.error, /application token is invalid/i);
    },
    { pushover: { status: 0, errors: ['application token is invalid'] } },
  );
});

test('failures are reported as a NotificationError when nothing got through', async () => {
  await withSetup(
    async ({ notifier }) => {
      await assert.rejects(
        () => notifier.notifyAlerts({ alerts: [alert], sources: [] }),
        (error) => {
          assert.ok(error instanceof NotificationError);
          assert.match(error.message, /Every notification channel failed/);
          assert.equal(error.results.length, 2);
          return true;
        },
      );
    },
    {
      pushover: { status: 0, errors: ['application token is invalid'] },
      // a path below a regular file makes mkdir fail instantly (ENOTDIR)
      extra: { MAIL_JSON_DIR: '/dev/null/foxess-notify-test' },
    },
  );
});

test('dry runs preview every channel and send nothing', async () => {
  await withSetup(
    async ({ notifier, server, dir }) => {
      const result = await notifier.notifyAlerts({ alerts: [alert], sources: [] });
      assert.equal(result.delivered, false);
      assert.equal(result.dryRun, true);
      assert.equal(server.requests.length, 0, 'no Pushover call in dry-run');
      assert.equal((await jsonMessages(dir)).length, 0, 'no email written in dry-run');
    },
    { extra: { DRY_RUN: 'true' } },
  );
});

test('notifications can target a single channel (--test-email)', async () => {
  await withSetup(async ({ notifier, server, dir }) => {
    await notifier.notifyTest({ only: ['email'] });
    assert.equal(server.requests.length, 0, 'pushover stays untouched');
    assert.equal((await jsonMessages(dir)).length, 1);
  });
});

test('asking for a channel that is not enabled is a clear error', async () => {
  const dir = await mkdtemp(join(tmpdir(), 'foxess-notify-one-'));
  const config = loadConfig({
    FOXESS_USERNAME: 'u',
    FOXESS_PASSWORD: 'p',
    NOTIFY_CHANNELS: 'pushover',
    PUSHOVER_TOKEN: 't',
    PUSHOVER_USER: 'u',
    PUSHOVER_API_URL: 'http://127.0.0.1:1/x',
    STATE_FILE: join(dir, 'state.json'),
  });
  const notifier = createNotifier(config, silent);
  try {
    await assert.rejects(() => notifier.notifyTest({ only: ['email'] }), /No notification channel is enabled/);
  } finally {
    notifier.close();
    await rm(dir, { recursive: true, force: true });
  }
});
