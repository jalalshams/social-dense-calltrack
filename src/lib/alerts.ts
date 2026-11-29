import nodemailer, { type Transporter } from 'nodemailer';
import { fetch, type Dispatcher } from 'undici';

/**
 * One alert shape, three transports, chosen by the target URL scheme:
 *   https://...         -> JSON POST (Zapier, Make, n8n, Slack-compatible relays, your own endpoint)
 *   telegram:<chat_id>  -> Telegram Bot API (needs TELEGRAM_BOT_TOKEN)
 *   mailto:<address>    -> SMTP via SMTP_URL
 */
export type AlertKind =
  | 'missed_call'
  | 'inbound_reply'
  | 'weekly_digest'
  | 'operator_dlq'
  | 'operator_stuck_calls'
  | 'failover';

export interface Alert {
  kind: AlertKind;
  title: string;
  lines: string[];
  tenantId?: string | undefined;
  data?: Record<string, unknown>;
}

export interface AlertSenderOptions {
  telegramBotToken?: string | undefined;
  smtpUrl?: string | undefined;
  emailFrom: string;
  dispatcher?: Dispatcher | undefined;
}

export class AlertSender {
  private mailer: Transporter | undefined;

  constructor(private readonly opts: AlertSenderOptions) {}

  async send(target: string, alert: Alert): Promise<void> {
    const url = new URL(target);
    switch (url.protocol) {
      case 'https:':
      case 'http:':
        return this.sendWebhook(url, alert);
      case 'telegram:':
        return this.sendTelegram(url.pathname, alert);
      case 'mailto:':
        return this.sendEmail(decodeURIComponent(url.pathname), alert);
      default:
        throw new Error(`Unsupported alert target scheme: ${url.protocol}`);
    }
  }

  private async sendWebhook(url: URL, alert: Alert): Promise<void> {
    const res = await fetch(url, {
      method: 'POST',
      headers: { 'content-type': 'application/json', 'user-agent': 'social-dense-calltrack/1.0' },
      body: JSON.stringify({ ...alert, text: `${alert.title}\n${alert.lines.join('\n')}`, sentAt: new Date().toISOString() }),
      signal: AbortSignal.timeout(8_000),
      ...(this.opts.dispatcher ? { dispatcher: this.opts.dispatcher } : {}),
    });
    await res.body?.cancel().catch(() => undefined);
    if (!res.ok) throw new Error(`Alert webhook responded ${res.status}`);
  }

  private async sendTelegram(chatId: string, alert: Alert): Promise<void> {
    if (!this.opts.telegramBotToken) throw new Error('telegram: target configured but TELEGRAM_BOT_TOKEN is not set');
    const res = await fetch(`https://api.telegram.org/bot${this.opts.telegramBotToken}/sendMessage`, {
      method: 'POST',
      headers: { 'content-type': 'application/json' },
      body: JSON.stringify({ chat_id: chatId, text: `${alert.title}\n\n${alert.lines.join('\n')}`, disable_web_page_preview: true }),
      signal: AbortSignal.timeout(8_000),
      ...(this.opts.dispatcher ? { dispatcher: this.opts.dispatcher } : {}),
    });
    await res.body?.cancel().catch(() => undefined);
    if (!res.ok) throw new Error(`Telegram responded ${res.status}`);
  }

  private async sendEmail(to: string, alert: Alert): Promise<void> {
    if (!this.opts.smtpUrl) throw new Error('mailto: target configured but SMTP_URL is not set');
    this.mailer ??= nodemailer.createTransport(this.opts.smtpUrl);
    await this.mailer.sendMail({ from: this.opts.emailFrom, to, subject: alert.title, text: alert.lines.join('\n') });
  }
}
