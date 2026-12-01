# Claim queries: pick the rows once

A claim takes up to `n` waiting rows for one worker and leaves the rest to the next: the mail drain, the bug-report forwarder, the update emails, the journal's clean-up. The rule for writing one (#1830):

**Pick the rows in a `MATERIALIZED` CTE and join it to the write. Never write `WHERE id IN (SELECT … LIMIT n FOR UPDATE …)`.**

```sql
WITH picked AS MATERIALIZED (
  SELECT id FROM mail_outbox
   WHERE claimed_until IS NULL OR claimed_until < now()
   ORDER BY id LIMIT 200 FOR UPDATE SKIP LOCKED
)
UPDATE mail_outbox m SET claimed_until = now() + interval '10 minutes'
  FROM picked WHERE m.id = picked.id
RETURNING m.id
```

## Why the `IN` form breaks

`UPDATE t … WHERE id IN (SELECT id FROM t … LIMIT n FOR UPDATE SKIP LOCKED)` holds its limit only while Postgres runs the subquery once. The planner may instead make it the inner side of a nested-loop semi join and run it again for every row of `t`:

```
Update on mail_outbox
  ->  Nested Loop Semi Join
        Join Filter: (mail_outbox.id = "ANY_subquery".id)
        ->  Seq Scan on mail_outbox
        ->  Subquery Scan on "ANY_subquery"
              ->  Limit
                    ->  LockRows
                          ->  Index Scan using mail_outbox_pkey on mail_outbox mail_outbox_1
```

Each run's lock step skips the rows this statement has already changed, so the `LIMIT n` window moves on with every loop and in the end every waiting row matches. Measured on Postgres 17: 205 rows leased with a limit of 200, 1,005 deleted with a limit of 1,000. A `DELETE` behaves the same way, and so does a plain `FOR UPDATE` without `SKIP LOCKED`.

The plan depends on table size, statistics and server settings, so the statement works for a long time and then does not. It first failed in CI's index gate, which plans with `enable_seqscan=off`: `mail_outbox.claim` leased 205 mails and the drain stopped at the 200 that `public_mail_deliveries.reserve_many` accepts. On a live site under that plan, a backlog of more than 200 mails would never have been sent: every drain leased all of it and failed, until the rows expired.

## Which forms are safe

| Form | Safe | Why |
|---|---|---|
| `WITH picked AS MATERIALIZED (SELECT … LIMIT n FOR UPDATE …) UPDATE … FROM picked` | yes | A CTE is computed once; every reader gets the stored rows. Postgres does not fold a row-locking CTE into the query even without the keyword, but write it: it states what the claim depends on. |
| `WHERE id = (SELECT … LIMIT 1 FOR UPDATE …)` | yes | A scalar subquery without outer references is an InitPlan, run once under every plan (`job_pieces.claim`, `platform_updates.job_claim`). |
| `SELECT … LIMIT n FOR UPDATE …` as the statement itself, the rows written by later statements | yes | Nothing can run it twice (`search_notify.claim`). |
| `WHERE id IN (SELECT … FOR UPDATE SKIP LOCKED)` without a limit | yes | There is no window to move: a row matches when it can be locked (`plugin_pending_actions` in `release_approval.ts`). |
| `WHERE id IN (SELECT … LIMIT n FOR UPDATE …)` | **no** | See above. |
| `WHERE id IN (SELECT … LIMIT n)` without a row lock | yes | Without the lock step every run returns the same rows. |

In the join form a column of the CTE can clash with an unqualified column in `RETURNING`; qualify the columns or give the CTE's column its own name (`bug_forwarding.claim_due`).

## Testing a claim

`packages/admin-core/src/__tests__/claim-limits.integration.test.ts` runs every claim with a limit through the Query API under the plan above and asserts the limit, on the result and on the rows. `underRescanPlan` (`_rescan-plan.ts`) forces that plan for the operations run inside it: it turns off hashing, sorting, merge joins and materialising for one transaction, which the operations join. A new claim gets a case there; the test fails on the `IN` form.
