// SPDX-License-Identifier: MPL-2.0

/**
 * The consent-manager on the content feed (#1843): its embed verdicts kept
 * current from the draft feed, without one read of its own.
 *
 * The draft feed hands each batch of module and content-instance changes
 * with their content and this plugin's rows for them:
 *
 * - a changed content instance comes with its stored value hosts
 *   (`value_hosts` by `instance_id`): the hosts its values reach now
 *   replace them, row by row (value-hosts.ts explains the rows);
 * - a changed module comes with its verdict (`module_guards` by
 *   `module_id`) and the value hosts of all its instances (`value_hosts` by
 *   `module_id`): its verdict is judged again from its source and those
 *   hosts.
 *
 * A changed instance changes the verdict of its module. When that module
 * did not change itself, the handler names it in `needs`: Caelo reads it
 * for the whole batch, AFTER storing this answer's value hosts, and calls
 * again with it (`more`). So every verdict is judged from the hosts as they
 * are once the batch is stored, and a module's other instances are never
 * read. A full pass of the draft (activation, a new version) is the same
 * calls over every module and instance of main.
 *
 * Pure: the answer is computed from the call alone (no handle, no read).
 */

import type {
  ContentFeedAnswer,
  ContentFeedDraftArgs,
  ContentFeedDraftItem,
  ContentFeedModule,
  ContentFeedRow,
} from "@caelo-cms/plugin-sdk";
import { verdictFor } from "./guards.js";
import { moduleSourceHosts, valueHostsByKey } from "./scan.js";
import type { GuardRow } from "./storage.js";

/** One stored value host (value-hosts.ts). */
interface ValueHostRow {
  readonly id?: string;
  readonly module_id: string;
  readonly instance_id: string;
  readonly key: string;
  readonly host: string;
}

const hostKey = (r: Pick<ValueHostRow, "instance_id" | "key" | "host">) =>
  `${r.instance_id}|${r.key}|${r.host}`;

const asValueHosts = (rows: readonly ContentFeedRow[] | undefined) =>
  (rows ?? []) as unknown as readonly ValueHostRow[];

const asGuards = (rows: readonly ContentFeedRow[] | undefined) =>
  [...((rows ?? []) as unknown as readonly (GuardRow & { created_at?: string })[])].sort((a, b) =>
    String(a.created_at ?? "").localeCompare(String(b.created_at ?? "")),
  );

/** What a draft call of the consent-manager answers (see the header). */
export function judgeDraft(args: ContentFeedDraftArgs): ContentFeedAnswer {
  const hostUpserts: { key: Record<string, string>; values: Record<string, unknown> }[] = [];
  const hostDeletes: Record<string, string>[] = [];
  const guardUpserts: { key: Record<string, string>; values: Record<string, unknown> }[] = [];
  const guardDeletes: Record<string, string>[] = [];

  // The instances of this call: their hosts now, against what is stored.
  const changed = new Set<string>();
  const fresh = new Map<string, ValueHostRow[]>();
  const affected = new Set<string>();
  for (const item of args.sharedContent) {
    changed.add(item.id);
    const stored = asValueHosts(item.ownRows.value_hosts);
    const wanted: ValueHostRow[] = [];
    if (item.content) {
      for (const [key, hosts] of valueHostsByKey(item.content.values ?? {}))
        for (const host of hosts)
          wanted.push({ module_id: item.content.moduleId, instance_id: item.id, key, host });
      affected.add(item.content.moduleId);
      fresh.set(item.content.moduleId, [...(fresh.get(item.content.moduleId) ?? []), ...wanted]);
    }
    const storedBy = new Map(stored.map((r) => [hostKey(r), r] as const));
    const wantedKeys = new Set(wanted.map(hostKey));
    for (const r of stored) {
      affected.add(r.module_id);
      // A row it was given names itself by id: Caelo deletes it without a read.
      if (!wantedKeys.has(hostKey(r))) hostDeletes.push({ id: String(r.id) });
    }
    for (const r of wanted) {
      const was = storedBy.get(hostKey(r));
      // A duplicate stored row folds into one by the upsert's key.
      const dupes = stored.filter((s) => hostKey(s) === hostKey(r)).length > 1;
      if (!was || was.module_id !== r.module_id || dupes)
        hostUpserts.push({
          key: { instance_id: r.instance_id, key: r.key, host: r.host },
          values: { module_id: r.module_id },
        });
    }
  }

  const judged = new Set<string>();
  const judge = (
    item: ContentFeedDraftItem<ContentFeedModule>,
    replaced: ReadonlySet<string>,
    added: ReadonlyMap<string, readonly ValueHostRow[]>,
  ) => {
    judged.add(item.id);
    const guards = asGuards(item.ownRows.module_guards);
    const [guard] = guards;
    if (!item.content) {
      for (const g of guards) guardDeletes.push({ id: g.id });
      return;
    }
    const source = moduleSourceHosts(item.content);
    const keys = new Set(source.keys);
    // The value hosts as they are once this batch is stored: the stored
    // rows of the module's other instances, and this call's own.
    const values = [
      ...asValueHosts(item.ownRows.value_hosts).filter((r) => !replaced.has(r.instance_id)),
      ...(added.get(item.id) ?? []),
    ];
    const hosts = [
      ...new Set([...source.hosts, ...values.filter((r) => keys.has(r.key)).map((r) => r.host)]),
    ].sort();
    const verdict = verdictFor({
      moduleId: item.id,
      moduleSlug: item.content.slug,
      siteChrome: item.content.kind === "chrome",
      hosts,
      guard,
    });
    if (verdict === null) {
      for (const g of guards) guardDeletes.push({ id: g.id });
      return;
    }
    // Unchanged, and one row: nothing to write. Two rows fold into one.
    if (verdict === guard && guards.length === 1) return;
    guardUpserts.push({
      key: { module_id: item.id },
      values: {
        category_key: verdict.category_key,
        detected_hosts: verdict.detected_hosts,
        status: verdict.status,
        decided_by: verdict.decided_by,
      },
    });
  };
  for (const item of args.modules) judge(item, changed, fresh);
  // The modules this plugin asked for: read after the value hosts above
  // were stored, so their rows are current already.
  for (const item of args.more?.modules ?? []) judge(item, new Set(), new Map());

  const rows: NonNullable<ContentFeedAnswer["rows"]> = {};
  if (hostUpserts.length > 0 || hostDeletes.length > 0)
    rows.value_hosts = {
      ...(hostUpserts.length > 0 ? { upsert: hostUpserts } : {}),
      ...(hostDeletes.length > 0 ? { delete: hostDeletes } : {}),
    };
  if (guardUpserts.length > 0 || guardDeletes.length > 0)
    rows.module_guards = {
      ...(guardUpserts.length > 0 ? { upsert: guardUpserts } : {}),
      ...(guardDeletes.length > 0 ? { delete: guardDeletes } : {}),
    };
  const owed = [...affected].filter((id) => !judged.has(id));
  return {
    ...(Object.keys(rows).length > 0 ? { rows } : {}),
    ...(owed.length > 0 && args.more === null ? { needs: { modules: owed } } : {}),
  };
}
