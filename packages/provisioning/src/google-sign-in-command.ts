// SPDX-License-Identifier: MPL-2.0

/**
 * The `cms-provision google-sign-in` command (#1827): google-sign-in.ts on a
 * terminal, for the install `--project` or `--install` names.
 */

import { log } from "@clack/prompts";
import { red } from "kleur/colors";
import type { AdminInternalTarget } from "./admin-internal.js";
import { checkGcloudAuth } from "./gcloud.js";
import { googleSignInTarget, runGoogleSignInSetup, setupOutcomeLines } from "./google-sign-in.js";
import { onTerminal, terminalSignInPrompts } from "./google-sign-in-prompts.js";
import { isGcpProjectId } from "./install-job.js";
import { installFlag, listInstalls, selectInstall } from "./install-state.js";
import { readProjectAdmin } from "./project-status.js";

const USAGE =
  "Usage: cms-provision google-sign-in [--install <id|domain> | --project <gcp-project-id>]";

/** The install the flags name: `--project` from any signed-in terminal, else this machine's record. */
function commandTarget(argv: readonly string[]): AdminInternalTarget {
  const at = argv.indexOf("--project");
  if (at >= 0) {
    const projectId = argv[at + 1] ?? "";
    if (!isGcpProjectId(projectId) || argv.includes("--install")) {
      console.error(USAGE);
      process.exit(2);
    }
    return readProjectAdmin(projectId).target;
  }
  const selected = selectInstall(listInstalls(), installFlag(argv));
  if (!selected.ok) throw new Error(selected.message);
  const target = googleSignInTarget(selected.meta);
  if (!target.ok) throw new Error(target.error);
  return target.value;
}

/**
 * `google-sign-in [--install <id|domain> | --project <gcp-project-id>]`: set
 * up the install's Google sign-in client without opening the admin. Exit 1
 * when the client was not stored, 2 on a wrong call.
 */
export async function googleSignInCommand(argv: readonly string[]): Promise<void> {
  if (!onTerminal()) {
    console.error(
      "google-sign-in asks for the client secret and takes it from a terminal only. Run it in an interactive shell.",
    );
    process.exit(2);
  }
  try {
    const auth = await checkGcloudAuth();
    if (!auth.ok) throw new Error(auth.error);
    const outcome = await runGoogleSignInSetup(commandTarget(argv), terminalSignInPrompts());
    for (const line of setupOutcomeLines(outcome)) {
      if (outcome.kind === "failed") log.error(red(line));
      else console.log(line);
    }
    if (outcome.kind === "failed" || (outcome.kind === "done" && !outcome.allOk)) {
      process.exitCode = 1;
    }
  } catch (e) {
    log.error(red(e instanceof Error ? e.message : String(e)));
    process.exit(1);
  }
}
