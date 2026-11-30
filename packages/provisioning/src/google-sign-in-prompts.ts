// SPDX-License-Identifier: MPL-2.0

/**
 * google-sign-in.ts's prompts on a terminal (#1827), shared by the
 * `google-sign-in` command and the installer's last step.
 */

import { confirm, isCancel, password, text } from "@clack/prompts";
import type { SignInPrompts } from "./google-sign-in.js";

/** {@link SignInPrompts} on a terminal. The secret prompt never echoes what is typed. */
export function terminalSignInPrompts(): SignInPrompts {
  return {
    say: (lines) => {
      for (const line of lines) console.log(line);
    },
    ask: async (message, opts) => {
      const answer = await text({
        message,
        ...(opts.initial !== undefined ? { initialValue: opts.initial } : {}),
        validate: (value) => opts.validate(value ?? ""),
      });
      return isCancel(answer) ? null : answer;
    },
    askSecret: async (message, validate) => {
      const answer = await password({ message, validate: (value) => validate(value ?? "") });
      return isCancel(answer) ? null : answer;
    },
    confirm: async (message) => {
      const answer = await confirm({ message });
      return isCancel(answer) ? null : answer;
    },
  };
}

/** Whether both ends of the conversation are a terminal: the secret is typed, never piped. */
export function onTerminal(): boolean {
  return process.stdin.isTTY === true && process.stdout.isTTY === true;
}
