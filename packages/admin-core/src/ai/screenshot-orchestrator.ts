// SPDX-License-Identifier: MPL-2.0

/**
 * v0.3.1 — In-process orchestrator for browser-mediated screenshot
 * capture. The `screenshot_page` AI tool needs to coordinate two
 * concurrent things:
 *
 *   (1) yield an SSE event to the operator's ChatPanel asking it
 *       to capture the preview iframe via html2canvas; and
 *   (2) wait for the operator's browser to upload the captured
 *       PNG to a separate POST endpoint, then return the bytes
 *       as the tool's ToolResult.image.
 *
 * The two HTTP requests (the SSE chat stream + the upload POST)
 * may land on different Cloud Run instances if the deployment
 * scales out without session affinity. v0.3.1 ships the simple
 * single-instance version: an in-process Map<requestId,
 * {resolve, reject}> registers pending captures, the upload
 * endpoint resolves the matching entry. If the upload lands on a
 * different instance it 404s; the operator's tab retries once.
 *
 * v0.4.x can promote this to a DB-backed table for multi-instance
 * deployments (operator with adminMaxInstances > 1 + bursty chat
 * traffic). Most installs run 1-3 instances and Cloud Run prefers
 * to keep a long-lived SSE pinned to one — so this assumption
 * holds in practice.
 */

import type { ClippedTextResult } from "./tools/_clipped-text-report.js";

/**
 * Capture formats the browser-side ChatPanel may upload. JPEG became
 * the default in the run #9 CI fix (issue #262): a full-viewport PNG
 * of a real page runs 0.8-1.1 MB base64, which exceeds
 * the adapter's default BODY_SIZE_LIMIT (512K) and the upload
 * dies with 413 before SvelteKit ever sees it. JPEG at quality 0.85
 * is 5-10x smaller at no cost to the vision-model verdict.
 */
export type ScreenshotMediaType = "image/png" | "image/jpeg";

/**
 * Capture geometry reported by the browser (2026-07, run B4 forensics).
 * The images themselves are ephemeral — never persisted — so when the
 * model doubted a selector crop ("seems to be returning the full page")
 * nothing could confirm or refute it after the fact. The geometry makes
 * every capture auditable from the tool-result text alone: a crop whose
 * canvas equals the page dimensions IS a full-page shot, no vision
 * judgment needed.
 */
export interface ScreenshotCaptureMeta {
  canvasWidth: number;
  canvasHeight: number;
  pageWidth: number;
  pageHeight: number;
  /**
   * Viewport the page was laid out in, and where that size came from.
   * Optional for tabs still running an older client. Stated in the tool
   * result because a fixed 1280px capture once showed the AI a 3-line
   * headline the operator's wider preview wrapped onto 4 lines — the AI
   * must know whether it is looking at the operator's own view.
   */
  viewportWidth?: number;
  viewportHeight?: number;
  viewportSource?: ScreenshotViewportSource;
}

/**
 * - `operator-preview`: the operator's live preview pane size (what they see).
 * - `requested`: the `width` the AI asked for.
 * - `preset`: the fixed preset for the viewport name (no live preview open,
 *   or tablet/mobile).
 */
export type ScreenshotViewportSource = "operator-preview" | "requested" | "preset";

export interface ScreenshotImage {
  base64: string;
  mediaType: ScreenshotMediaType;
  meta?: ScreenshotCaptureMeta;
  /**
   * Text cut off in its box, measured by the operator's browser on the
   * capture frame (`measureClippedText`), or why it is missing. Absent for
   * a tab still running a client from before the measurement.
   */
  clippedText?: ClippedTextResult;
}

interface PendingCapture {
  resolve: (image: ScreenshotImage) => void;
  reject: (reason: string | ScreenshotRefused) => void;
  /** When the entry expires + auto-rejects so the Map doesn't leak. */
  timeoutHandle: ReturnType<typeof setTimeout>;
}

const pending = new Map<string, PendingCapture>();

/**
 * Register a pending screenshot. The caller (typically the
 * `screenshot_page` tool handler) generates the requestId, calls
 * this, then awaits the returned Promise. The promise resolves when
 * `deliverScreenshot(requestId, ...)` is called from the upload
 * endpoint.
 */
export function awaitScreenshot(
  requestId: string,
  timeoutMs: number = 30_000,
): Promise<ScreenshotImage> {
  return new Promise((resolve, reject) => {
    const timeoutHandle = setTimeout(() => {
      pending.delete(requestId);
      reject(
        `screenshot ${requestId.slice(0, 8)}… timed out after ${timeoutMs}ms — operator's browser didn't capture in time`,
      );
    }, timeoutMs);
    pending.set(requestId, { resolve, reject, timeoutHandle });
  });
}

/**
 * Resolve a pending screenshot with the captured image bytes.
 * Called from the upload endpoint. Returns true if a pending entry
 * was matched (so the endpoint can return 200), false if not (404 —
 * SSE landed on a different instance OR timed out already).
 */
export function deliverScreenshot(requestId: string, image: ScreenshotImage): boolean {
  const entry = pending.get(requestId);
  if (!entry) return false;
  clearTimeout(entry.timeoutHandle);
  pending.delete(requestId);
  entry.resolve(image);
  return true;
}

/**
 * #1484 — the browser captured nothing because the call asked for something
 * the page does not have (a selector that matches no element): an answer to
 * the call, not a capture failure.
 */
export class ScreenshotRefused extends Error {
  override readonly name = "ScreenshotRefused";
}

/**
 * Reject a pending screenshot (operator's browser reported an error
 * or aborted). Called from the upload endpoint's failure path.
 *
 * @param options.refused - the page does not have what the call asked for
 *   ({@link ScreenshotRefused}); every other failure stays a plain rejection.
 */
export function failScreenshot(
  requestId: string,
  reason: string,
  options: { readonly refused?: boolean } = {},
): boolean {
  const entry = pending.get(requestId);
  if (!entry) return false;
  clearTimeout(entry.timeoutHandle);
  pending.delete(requestId);
  entry.reject(options.refused ? new ScreenshotRefused(reason) : reason);
  return true;
}

/**
 * Test helper — drop all pending entries. Used by integration tests
 * that can't afford to wait for timeouts to fire.
 */
export function clearPendingScreenshots(): void {
  for (const entry of pending.values()) {
    clearTimeout(entry.timeoutHandle);
  }
  pending.clear();
}
