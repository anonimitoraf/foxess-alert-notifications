/**
 * Email channel: wraps the existing SMTP/JSON transport and templates behind the
 * common channel interface used by `src/notify/index.js`.
 */

import { capAlerts } from '../policy.js';
import { buildEmail, buildErrorEmail, buildTestEmail } from '../email/template.js';
import { createMailer } from '../mailer.js';

export function createEmailChannel(config, logger) {
  const log = logger.child('email');
  const mailer = createMailer(config, log);

  return {
    name: 'email',

    buildAlerts({ alerts, sources, diagnostics }) {
      const { alerts: capped, truncated } = capAlerts(alerts, config.alerts.maxAlertsPerEmail);
      const message = buildEmail({
        alerts: capped,
        sources: sources.map((source) => ({ label: source.label, url: source.url })),
        checkTime: new Date().toISOString(),
        timezone: config.foxess.timezone,
        truncated,
        home: 'FoxESS Cloud',
      });
      return { ...message, truncated, alertCount: capped.length, diagnostics, recipients: config.mail.to };
    },

    buildFailure({ error, attempts }) {
      const message = buildErrorEmail({
        error,
        checkTime: new Date().toISOString(),
        timezone: config.foxess.timezone,
        attempts,
      });
      return { ...message, recipients: config.mail.to };
    },

    buildTest() {
      const message = buildTestEmail({ config, timezone: config.foxess.timezone });
      return { ...message, recipients: config.mail.to };
    },

    async deliver(payload) {
      await mailer.send({ subject: payload.subject, text: payload.text, html: payload.html });
      log.info('alert email sent', {
        subject: payload.subject,
        recipients: payload.recipients.length,
        truncated: payload.truncated,
        diagnostics: payload.diagnostics,
      });
      return { ok: true };
    },

    preview(payload) {
      log.info('dry-run: email not sent', {
        subject: payload.subject,
        recipients: payload.recipients,
        alerts: payload.alertCount,
      });
      log.info(`dry-run email body:\n${payload.text}`);
    },

    close: () => mailer.close(),
  };
}
