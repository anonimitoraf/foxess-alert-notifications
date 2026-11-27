/**
 * Pushover channel.
 *
 * One Pushover message per notification batch (not per alert) because the API is
 * rate limited to a few messages per second and a monthly quota; the batch is
 * summarised into <=1024 characters with a link to the dashboard.
 *
 * Priority mapping with `PUSHOVER_PRIORITY=auto` (the default):
 *   any error/critical alert -> PUSHOVER_CRITICAL_PRIORITY (2 = emergency)
 *   warnings, info, unknown  -> 0 (normal)
 * The tool's own check failures use PUSHOVER_ERROR_PRIORITY (0 by default) and
 * test messages are always 0, so emergency is reserved for real FoxESS faults.
 * Priority 2 always carries retry/expire because Pushover rejects emergency
 * messages without them.
 */

import { summarize, severityRank } from '../alerts.js';

const MESSAGE_LIMIT = 1024;
const TITLE_LIMIT = 250;

const SEVERITY_TAG = { critical: 'CRIT', warning: 'WARN', info: 'INFO', unknown: 'ALERT' };

export class PushoverError extends Error {
  constructor(message, { status, errors } = {}) {
    super(message);
    this.name = 'PushoverError';
    this.status = status;
    this.errors = errors ?? [];
  }
}

function shortWhen(iso, timeZone) {
  if (!iso) return '---- --/-- --:--';
  const date = new Date(iso);
  if (Number.isNaN(date.getTime())) return '---- --/-- --:--';
  try {
    const parts = new Intl.DateTimeFormat('en-GB', {
      timeZone: timeZone || 'UTC',
      month: '2-digit',
      day: '2-digit',
      hour: '2-digit',
      minute: '2-digit',
      hour12: false,
    }).formatToParts(date);
    const get = (type) => parts.find((part) => part.type === type)?.value ?? '--';
    return `${get('month')}/${get('day')} ${get('hour')}:${get('minute')}`;
  } catch {
    return date.toISOString().slice(5, 16).replace('T', ' ');
  }
}

function resolvePriority(config, alerts) {
  // An explicit PUSHOVER_PRIORITY wins over the severity mapping.
  if (config.pushover.priority !== 'auto') return Number(config.pushover.priority);
  const hasError = alerts.some((alert) => alert.severity === 'critical');
  return hasError ? Number(config.pushover.criticalPriority) : 0;
}

function trim(value, limit) {
  const text = String(value).replace(/\s+/g, ' ').trim();
  return text.length <= limit ? text : `${text.slice(0, limit - 1)}…`;
}

/**
 * @returns {{title: string, message: string, url?: string, urlTitle?: string, priority: number}}
 */
export function buildAlertNotification({ alerts, sources = [], truncated = 0, config }) {
  const summary = summarize(alerts);
  const parts = [];
  if (summary.bySeverity.critical) parts.push(`${summary.bySeverity.critical} critical`);
  if (summary.bySeverity.warning) parts.push(`${summary.bySeverity.warning} warning`);
  const title = trim(
    `${config.pushover.titlePrefix} ${summary.total} alert${summary.total === 1 ? '' : 's'}${
      parts.length ? ` · ${parts.join(', ')}` : ''
    }`,
    TITLE_LIMIT,
  );

  const shown = alerts.slice(0, config.pushover.maxAlerts);
  const lines = shown.map((alert) => {
    const tag = SEVERITY_TAG[alert.severity] ?? 'ALERT';
    const where = [alert.site, alert.device].filter(Boolean).join(' / ');
    return `[${tag}] ${shortWhen(alert.occurredAt, alert.timezone)} ${trim(alert.title, 70)}${
      where ? ` (${trim(where, 40)})` : ''
    }`;
  });

  const omitted = alerts.length - shown.length + truncated;
  let message = lines.join('\n');
  if (omitted > 0) message += `\n+${omitted} more`;
  if (message.length > MESSAGE_LIMIT) {
    message = `${message.slice(0, MESSAGE_LIMIT - 2)}…`;
  }

  return {
    title,
    message: message || 'No alerts.',
    url: sources.find((source) => source.url)?.url,
    urlTitle: config.pushover.urlTitle,
    priority: resolvePriority(config, alerts),
  };
}

export function buildFailureNotification({ error, attempts = 1, config }) {
  const message = trim(error?.message ?? String(error), 900);
  return {
    title: trim(`${config.pushover.titlePrefix} alert check failed`, TITLE_LIMIT),
    message: `The FoxESS alert check failed${attempts > 1 ? ` after ${attempts} attempts` : ''}.\n\n${message}`,
    // The monitor failing is not a FoxESS fault: normal priority unless asked.
    priority: Number(config.pushover.errorPriority),
  };
}

const PRIORITY_LABEL = {
  '-2': 'lowest, no notification sound',
  '-1': 'low, quiet hours respected',
  0: 'normal',
  1: 'high, bypasses quiet hours',
  2: 'emergency, repeats until acknowledged',
};

export function buildTestNotification({ config }) {
  const priority = Number(config.pushover.testPriority ?? 0);
  const label = PRIORITY_LABEL[String(priority)] ?? String(priority);

  return {
    title: trim(`${config.pushover.titlePrefix} test notification (priority ${priority})`, TITLE_LIMIT),
    message: [
      'Pushover is configured correctly.',
      '',
      `Priority: ${priority} — ${label}`,
      `Mode: ${config.foxess.mode}`,
      `Scope: ${config.foxess.mode === 'api' ? config.api.scope : config.foxess.routes.join(', ')}`,
      `Poll: every ${Math.round(config.schedule.intervalMs / 60_000)} min`,
      `Alerts above: ${config.alerts.minSeverity}`,
      '',
      'No alerts were checked and no state was modified by this test.',
    ].join('\n'),
    priority,
  };
}

export function createPushoverChannel(config, logger, { fetchImpl = globalThis.fetch } = {}) {
  const log = logger.child('pushover');

  function formFor(user, payload) {
    const form = new URLSearchParams();
    form.set('token', config.pushover.token);
    form.set('user', user);
    form.set('message', payload.message);
    if (payload.title) form.set('title', payload.title);
    if (payload.priority !== undefined) form.set('priority', String(payload.priority));
    if (payload.url) {
      form.set('url', payload.url);
      if (payload.urlTitle) form.set('url_title', payload.urlTitle);
    }
    if (config.pushover.sound) form.set('sound', config.pushover.sound);
    if (config.pushover.devices.length) form.set('device', config.pushover.devices.join(','));
    if (Number(payload.priority) === 2) {
      // Emergency priority is only accepted together with retry/expire.
      form.set('retry', String(config.pushover.retry));
      form.set('expire', String(config.pushover.expire));
    }
    return form;
  }

  async function sendToUser(user, payload) {
    const response = await fetchImpl(config.pushover.apiUrl, {
      method: 'POST',
      headers: {
        'content-type': 'application/x-www-form-urlencoded',
        accept: 'application/json',
      },
      body: formFor(user, payload),
      signal: AbortSignal.timeout(config.pushover.timeoutMs),
    });

    let body = null;
    try {
      body = await response.json();
    } catch {
      /* Pushover always answers JSON; a parse failure is reported below. */
    }

    if (!response.ok || body?.status !== 1) {
      const errors = Array.isArray(body?.errors) ? body.errors : [];
      throw new PushoverError(
        `Pushover rejected the notification${errors.length ? `: ${errors.join('; ')}` : ` (HTTP ${response.status})`}`,
        { status: response.status, errors },
      );
    }
    return body.request ?? null;
  }

  async function deliver(payload) {
    const failures = [];
    for (const user of config.pushover.users) {
      try {
        await sendToUser(user, payload);
      } catch (error) {
        failures.push({ user, error });
      }
    }

    if (failures.length === config.pushover.users.length) {
      throw failures[0].error;
    }
    if (failures.length) {
      log.warn('pushover delivery partially failed', { failed: failures.length, total: config.pushover.users.length });
    }

    log.info('pushover notification sent', {
      title: payload.title,
      priority: payload.priority,
      recipients: config.pushover.users.length - failures.length,
      ...(Number(payload.priority) === 2
        ? { retrySeconds: config.pushover.retry, expireSeconds: config.pushover.expire }
        : {}),
    });
    return { ok: true, failed: failures.length };
  }

  return {
    name: 'pushover',

    buildAlerts: (args) => buildAlertNotification({ ...args, config }),
    buildFailure: (args) => buildFailureNotification({ ...args, config }),
    buildTest: () => buildTestNotification({ config }),
    deliver,

    preview(payload) {
      log.info('dry-run: pushover not sent', {
        title: payload.title,
        priority: payload.priority,
        recipients: config.pushover.users.length,
      });
      log.info(`dry-run pushover body:\n${payload.message}`);
    },

    close() {},
  };
}

export { severityRank };
