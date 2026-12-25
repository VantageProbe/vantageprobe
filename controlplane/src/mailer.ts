import nodemailer from 'nodemailer';
import type { Config } from './config';

export interface MailMessage {
  to: string;
  subject: string;
  text: string;
  html?: string;
}
export type Mailer = (m: MailMessage) => Promise<void>;

/** Email goes through your own SMTP relay (SMTP_URL). Without it, no mail is ever sent and links are shown to admins instead. */
export function makeMailer(cfg: Config): Mailer | undefined {
  if (!cfg.smtpUrl) return undefined;
  // the library waits up to ten minutes for a mail server that stopped answering; the URL can set its own limits (?socketTimeout=…)
  const transport = nodemailer.createTransport({
    url: cfg.smtpUrl,
    connectionTimeout: 15_000,
    greetingTimeout: 15_000,
    socketTimeout: 45_000,
  });
  return async (m) => {
    await transport.sendMail({
      from: cfg.smtpFrom,
      to: m.to,
      subject: m.subject,
      text: m.text,
      ...(m.html ? { html: m.html } : {}),
    });
  };
}

/** Links in emails come from PUBLIC_URL only, never from the request's Host header (which an attacker can set). */
export const emailReady = (cfg: Config, mail: Mailer | undefined): boolean =>
  !!mail && cfg.publicUrl.startsWith('http');
