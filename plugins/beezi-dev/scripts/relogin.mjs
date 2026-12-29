import { parseAccountFlag } from '../lib/accounts.mjs';
import { rememberSkip } from '../lib/relogin-reminder.mjs';
import { UserError, friendlyMessage } from '../lib/friendly-error.mjs';
import { checkEnvironmentLocal, verdictProceeds, noticeFor } from '../lib/env-guard.mjs';
import { orDefault } from '../lib/compat.mjs';

// The re-login reminder's "Skip, don't remind me" answer (lib/workspace-prompt.mjs buildReloginPrompt):
// `relogin.mjs skip --account <key>` saves the current break so SessionStart does not raise it again.
const USAGE = 'Usage: relogin.mjs skip --account <key>';

async function main() {
  // The credential-free guard, not cliMayProceed: this runs from the SessionStart ask and writes one
  // small file in an account directory. It answers ok only for a root already bound to this
  // environment, so it refuses every root the full guard would have to migrate first.
  const guard = checkEnvironmentLocal();
  if (!verdictProceeds(guard)) {
    console.error(orDefault(noticeFor(guard), '✗ Beezi is not ready on this machine yet. Try again in a moment.'));
    process.exitCode = 1;
    return;
  }
  const { account, rest } = await parseAccountFlag(process.argv.slice(2));
  if (account == null || rest.length !== 1 || rest[0] !== 'skip') throw new UserError(USAGE);
  rememberSkip(account, Date.now());
  console.log(`skipped account=${account}`);
}

main().catch((error) => {
  console.error(`\n✗ ${friendlyMessage(error)}`);
  process.exit(1);
});
