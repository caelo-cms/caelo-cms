// SPDX-License-Identifier: MPL-2.0

/**
 * #1843 — the consent-manager's draft-feed handler: verdicts and value
 * hosts from the call alone. The host side (one read per batch for every
 * subscriber, the needs round, rows stored on the branch) is pinned by
 * `admin-core/src/__tests__/content-feed-draft.integration.test.ts`.
 */

import { describe, expect, it } from "bun:test";
import type {
  ContentFeedDraftArgs,
  ContentFeedDraftItem,
  ContentFeedModule,
  ContentFeedSharedContent,
} from "@caelo-cms/plugin-sdk";
import { judgeDraft } from "./feed.js";

const M1 = "10000000-0000-4000-8000-000000000001";
const M2 = "10000000-0000-4000-8000-000000000002";
const I1 = "20000000-0000-4000-8000-000000000001";

function args(part: Partial<ContentFeedDraftArgs>): ContentFeedDraftArgs {
  return {
    feed: "draft",
    branchId: null,
    pass: null,
    final: false,
    run: { lists: {}, listsByRole: {}, ownTables: {} },
    more: null,
    modules: [],
    sharedContent: [],
    lists: [],
    pages: [],
    ...part,
  };
}

function mod(
  id: string,
  html: string | null,
  own: Record<string, unknown[]> = {},
): ContentFeedDraftItem<ContentFeedModule> {
  return {
    id,
    content:
      html === null
        ? null
        : { id, slug: `m-${id.slice(-1)}`, kind: "content", html, css: "", js: "" },
    ownRows: { module_guards: [], value_hosts: [], ...own } as never,
  };
}

function inst(
  id: string,
  content: { moduleId: string; values: unknown } | null,
  stored: unknown[] = [],
): ContentFeedDraftItem<ContentFeedSharedContent> {
  return {
    id,
    content: content ? { id, ...content } : null,
    ownRows: { value_hosts: stored } as never,
  };
}

const YOUTUBE = '<iframe src="https://www.youtube.com/embed/x"></iframe>';
const BY_KEY = '<iframe src="{{video_url}}"></iframe>';

describe("the consent-manager's draft feed (#1843)", () => {
  it("gates a new embed of a known vendor, and drops the verdict of one that stopped reaching out", () => {
    const answer = judgeDraft(
      args({
        modules: [
          mod(M1, YOUTUBE),
          mod(M2, "<p>plain</p>", {
            module_guards: [
              {
                id: "g2",
                module_id: M2,
                status: "gated",
                category_key: "marketing",
                detected_hosts: ["www.youtube.com"],
                decided_by: "vendor-table",
              },
            ],
          }),
        ],
      }),
    );
    expect(answer.rows?.module_guards?.upsert).toEqual([
      {
        key: { module_id: M1 },
        values: {
          category_key: "marketing",
          detected_hosts: ["www.youtube.com"],
          status: "gated",
          decided_by: "vendor-table",
        },
      },
    ]);
    expect(answer.rows?.module_guards?.delete).toEqual([{ module_id: M2 }]);
    expect(answer.needs).toBeUndefined();
  });

  it("keeps a verdict whose hosts did not change: nothing to write", () => {
    const guard = {
      id: "g1",
      module_id: M1,
      status: "allowed",
      category_key: "marketing",
      detected_hosts: ["www.youtube.com"],
      decided_by: "operator",
    };
    expect(judgeDraft(args({ modules: [mod(M1, YOUTUBE, { module_guards: [guard] })] }))).toEqual(
      {},
    );
  });

  it("stores an instance's hosts and asks for its module, which it judges from the stored hosts", () => {
    const first = judgeDraft(
      args({
        sharedContent: [
          inst(I1, { moduleId: M1, values: { video_url: "https://widgets.unknown.example/v" } }),
        ],
      }),
    );
    expect(first.rows?.value_hosts?.upsert).toEqual([
      {
        key: { instance_id: I1, key: "video_url", host: "widgets.unknown.example" },
        values: { module_id: M1 },
      },
    ]);
    expect(first.needs).toEqual({ modules: [M1] });
    // Caelo reads the module after storing those rows: they come with it.
    const more = judgeDraft(
      args({
        more: {
          modules: [
            mod(M1, BY_KEY, {
              value_hosts: [
                {
                  module_id: M1,
                  instance_id: I1,
                  key: "video_url",
                  host: "widgets.unknown.example",
                },
              ],
            }),
          ],
          sharedContent: [],
          lists: [],
          pages: [],
          ownRows: {},
        },
      }),
    );
    expect(more.rows?.module_guards?.upsert?.[0]?.values).toMatchObject({
      status: "pending",
      detected_hosts: ["widgets.unknown.example"],
    });
    expect(more.needs).toBeUndefined();
  });

  it("judges a module changed with its instance from the instance's new hosts, without asking", () => {
    const answer = judgeDraft(
      args({
        modules: [
          mod(M1, BY_KEY, {
            // Stored before this batch: the instance pointed elsewhere.
            value_hosts: [
              { module_id: M1, instance_id: I1, key: "video_url", host: "old.example" },
            ],
          }),
        ],
        sharedContent: [
          inst(I1, { moduleId: M1, values: { video_url: "https://www.youtube.com/embed/y" } }, [
            { module_id: M1, instance_id: I1, key: "video_url", host: "old.example" },
          ]),
        ],
      }),
    );
    expect(answer.rows?.value_hosts?.delete).toEqual([
      { instance_id: I1, key: "video_url", host: "old.example" },
    ]);
    expect(answer.rows?.module_guards?.upsert?.[0]?.values).toMatchObject({
      status: "gated",
      detected_hosts: ["www.youtube.com"],
    });
    expect(answer.needs).toBeUndefined();
  });

  it("drops a deleted instance's hosts and a deleted module's verdict", () => {
    const answer = judgeDraft(
      args({
        modules: [
          mod(M2, null, {
            module_guards: [
              {
                id: "g",
                module_id: M2,
                status: "pending",
                category_key: "marketing",
                detected_hosts: ["x.example"],
                decided_by: "",
              },
            ],
          }),
        ],
        sharedContent: [
          inst(I1, null, [{ module_id: M1, instance_id: I1, key: "src", host: "cdn.example" }]),
        ],
      }),
    );
    expect(answer.rows?.value_hosts?.delete).toEqual([
      { instance_id: I1, key: "src", host: "cdn.example" },
    ]);
    expect(answer.rows?.module_guards?.delete).toEqual([{ module_id: M2 }]);
    // The deleted instance's module is judged again without its hosts.
    expect(answer.needs).toEqual({ modules: [M1] });
  });
});
