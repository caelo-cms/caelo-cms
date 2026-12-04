// SPDX-License-Identifier: MPL-2.0

/**
 * Page functions run in an isolated world of the page's main frame (CDP
 * `Page.createIsolatedWorld`). The world shares the page's DOM but none of
 * the globals the page's own scripts set up. A measurement run in the main
 * world (`page.evaluate`) reads `getComputedStyle`,
 * `Range.prototype.getClientRects` and `Element.prototype.checkVisibility`
 * as the page left them: module JS or a plugin component could replace
 * them to hide what the measurement reports, or make it throw and fail the
 * audit. Chromium only, the bundled browser (`launchBundledChromium`).
 */

/** A DevTools session (Playwright's `CDPSession`). */
export interface CdpSession {
  send(method: string, params?: Record<string, unknown>): Promise<unknown>;
  detach(): Promise<void>;
}

/** The Playwright page surface this uses (Playwright is a dynamic import, without types). */
export interface IsolatedWorldPage {
  context(): { newCDPSession(page: unknown): Promise<CdpSession> };
}

/** An isolated world of one page's main frame. */
export interface IsolatedWorld {
  /**
   * Run `fn(arg)` in the world and return its JSON result. `fn`'s source is
   * evaluated, so it must reference nothing outside its own body.
   *
   * @throws when `fn` throws or rejects, with its message.
   */
  evaluate<A, R>(fn: (arg: A) => R | Promise<R>, arg?: A): Promise<R>;
  close(): Promise<void>;
}

interface EvaluateResult {
  readonly result?: { readonly value?: unknown };
  readonly exceptionDetails?: {
    readonly text?: string;
    readonly exception?: { readonly description?: string };
  };
}

/**
 * Open an isolated world in `page`'s main frame. Close it when done; a
 * navigation of the page ends it too.
 *
 * @example
 * const world = await openIsolatedWorld(page);
 * try {
 *   const measured = await world.evaluate(measureClippedText, {});
 * } finally {
 *   await world.close();
 * }
 */
export async function openIsolatedWorld(
  page: IsolatedWorldPage,
  worldName = "caelo-measure",
): Promise<IsolatedWorld> {
  const cdp = await page.context().newCDPSession(page);
  try {
    const tree = (await cdp.send("Page.getFrameTree")) as {
      frameTree: { frame: { id: string } };
    };
    const world = (await cdp.send("Page.createIsolatedWorld", {
      frameId: tree.frameTree.frame.id,
      worldName,
      // Same-origin access only, like the page itself.
      grantUniveralAccess: false,
    })) as { executionContextId: number };
    return {
      async evaluate<A, R>(fn: (arg: A) => R | Promise<R>, arg?: A): Promise<R> {
        const call = `(${fn.toString()})(${arg === undefined ? "" : JSON.stringify(arg)})`;
        const r = (await cdp.send("Runtime.evaluate", {
          expression: call,
          contextId: world.executionContextId,
          returnByValue: true,
          awaitPromise: true,
        })) as EvaluateResult;
        if (r.exceptionDetails) {
          const why = r.exceptionDetails.exception?.description ?? r.exceptionDetails.text;
          throw new Error(`the page function threw: ${(why ?? "no message").slice(0, 500)}`);
        }
        return r.result?.value as R;
      },
      close: () => cdp.detach(),
    };
  } catch (e) {
    await cdp.detach().catch(() => undefined);
    throw e;
  }
}
