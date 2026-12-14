import type { FastifyInstance, FastifyReply } from 'fastify';
import type { Config } from './config';
import type { Db } from './db';
import type { Mailer } from './mailer';
import { loginPage, totpPage } from './accountpages';
import { makeKit } from './accountkit';
import { registerSignIn } from './accountsignin';
import { registerSettings } from './accountsettings';
import { registerPasswordReset } from './accountreset';
import { registerMembers } from './accountmembers';
import { registerTwoFactor } from './accounttwofa';
import { registerAdministration } from './accountadmin';

export { loginPage, totpPage };

/** Sign-in, people, teams, tokens and secrets: the routes behind /login and /settings, in the files named account*.ts. */
export function registerAccount(
  ui: FastifyInstance,
  db: Db,
  cfg: Config,
  page: (reply: FastifyReply, body: string) => FastifyReply,
  mail?: Mailer,
): void {
  const kit = makeKit(ui, db, cfg, page, mail);
  registerSignIn(kit);
  registerSettings(kit);
  registerPasswordReset(kit);
  registerMembers(kit);
  registerTwoFactor(kit);
  registerAdministration(kit);
}
