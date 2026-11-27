/**
 * Notification fan-out.
 *
 * Channels are built from `NOTIFY_CHANNELS` and share one interface
 * (`buildAlerts` / `buildFailure` / `buildTest`, `deliver`, `preview`), so adding
 * another transport does not touch the check pipeline.
 *
 * Delivery semantics:
 *  - at least one channel succeeded  -> the run is considered delivered
 *  - every channel failed            -> throw, so the run is retried on the next
 *                                       poll and state is not marked as notified
 *  - dry run                         -> log a preview, send nothing
 */

import { createEmailChannel } from './email.js';
import { createPushoverChannel } from './pushover.js';

export class NotificationError extends Error {
  constructor(message, results = []) {
    super(message);
    this.name = 'NotificationError';
    this.results = results;
  }
}

export function createNotifier(config, logger, options = {}) {
  const log = logger.child('notify');
  const channels = [];

  for (const name of config.notify.channels) {
    if (name === 'email') channels.push(createEmailChannel(config, log, options));
    else if (name === 'pushover') channels.push(createPushoverChannel(config, log, options));
  }

  async function dispatch(kind, args, { only } = {}) {
    const selected = only ? channels.filter((channel) => only.includes(channel.name)) : channels;
    if (!selected.length) {
      throw new NotificationError(
        `No notification channel is enabled for this message (configured: ${config.notify.channels.join(', ')}; wanted: ${
          only ? only.join(', ') : config.notify.channels.join(', ')
        }).`,
      );
    }

    const payloads = selected.map((channel) => ({ channel, payload: channel[kind](args) }));

    if (config.runtime.dryRun) {
      for (const { channel, payload } of payloads) channel.preview(payload);
      return { delivered: false, dryRun: true, results: payloads.map(({ channel }) => ({ channel: channel.name, ok: true, preview: true })) };
    }

    const settled = await Promise.allSettled(payloads.map(({ channel, payload }) => channel.deliver(payload)));
    const results = settled.map((outcome, index) => ({
      channel: payloads[index].channel.name,
      ok: outcome.status === 'fulfilled',
      error: outcome.status === 'rejected' ? outcome.reason?.message ?? String(outcome.reason) : undefined,
    }));

    const delivered = results.some((result) => result.ok);
    for (const result of results.filter((entry) => !entry.ok)) {
      log.error('notification channel failed', { channel: result.channel, error: result.error });
    }

    if (!delivered) {
      throw new NotificationError(
        `Every notification channel failed: ${results.map((result) => `${result.channel}: ${result.error}`).join(' | ')}`,
        results,
      );
    }

    return { delivered, results };
  }

  return {
    channelNames: channels.map((channel) => channel.name),

    notifyAlerts: ({ alerts, sources = [], diagnostics }) => dispatch('buildAlerts', { alerts, sources, diagnostics }),
    notifyFailure: ({ error, attempts }) => dispatch('buildFailure', { error, attempts }),
    notifyTest: ({ only } = {}) => dispatch('buildTest', {}, { only }),

    close() {
      for (const channel of channels) channel.close();
    },
  };
}
