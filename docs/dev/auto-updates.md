# Automatic updates: what the scheduler installs, and when

The Owner's update policy (Settings → Updates) can install Caelo releases
by itself: security fixes, patch and minor releases, and, with a second
switch, releases that change the cloud setup (epic #696, #819). The admin
decides when to ask; the upgrader job (or the converge job) verifies the
signed release manifest and does the install.

## Who decides, how often

- `core:update-scheduler`, a task on the scheduler tick
  (`admin-core scheduler/core-tasks.ts`, [scheduler-tick.md](./scheduler-tick.md)),
  every 15 minutes (`AUTO_UPDATE_TICK_MS`).
- Its body is `runAutoUpdateTick` (`admin-core platform-updates/scheduler.ts`):
  it reads the releases the release check cached, reads their manifests
  (network, outside any transaction), and runs
  `platform_updates.scheduler_tick`, which decides inside one transaction,
  queues the install and writes the Owner's emails.
- The op's lease (`platform_update_scheduler.last_run_at`) keeps two
  instances from deciding twice in one interval. It asks for
  `AUTO_UPDATE_LEASE_SECONDS`, the interval minus the due-table's slack
  (`TASK_DUE_SLACK_SECONDS`), because the task may start up to a minute
  early and the op stamps its run only after the manifests are read. A
  lease of the full interval refused every run that came out a few seconds
  short, so the scheduler decided every 30 minutes instead of 15 (#1911).

## Which release (#1910)

The release check reads GitHub's list of releases
(`release-check.ts`, `GITHUB_RELEASES_URL`) and keeps the newest stable
release (what Settings → Updates offers) and the recent stable releases
with their publish dates (`release_check_cache.recent_releases`).

**Two sources name the releases (#2021).** The request to GitHub is
unauthenticated, and GitHub allows 60 of those an hour per address; on
Google Cloud the admin leaves through addresses it shares with other
customers (`egress: PRIVATE_RANGES_ONLY`), so a check is refused now and
then without this install having asked more than once. GitHub's raw and
download hosts limit unauthenticated requests per address too, so a file
there would be refused the same way. The registry the release manifests
come from has no limit per address. So when GitHub does not answer
(refused, unreachable, an error, an unreadable answer), the check reads
the **release list** there: the artifact `release-list:stable` next to the
manifests (shared `release-list.ts`, `fetchReleaseList`).

| | GitHub's API | The release list |
|---|---|---|
| Asked | first, by every check | only when GitHub did not answer |
| Names | the stable releases, their dates, the newest one's notes | the same: `release-list.yml` writes it from GitHub's list, through `releaseListFromGitHub`, the function the check reads GitHub's answer with |
| Written | by the GitHub Release | by `release.yml`'s `release-list` job after the GitHub Release, and by hand after a release was changed on GitHub (RELEASING.md, "Release list") |
| Trust | none beyond TLS | none beyond TLS and the layer's content digest |
| Checked on reading | a publish date that is no ISO date and a page address that is not `https:` become null | the same two are refused with the whole list, as is a list over 1 MiB (read in pieces, stopped at the bound) |

Neither is signed, and neither needs to be: a release they name installs
only through its signed manifest, which the update job verifies. A source
that lies can hide a release or misdate one (the soak period counts from
that date); it cannot add one that verifies. A check the list answered is
an answered check like any other: the page offers the release, the
scheduler weighs it, and the check's audit entry names the source
(`source: "registry"`). A check pointed at other releases (`url`, a fork)
never reads the list, whatever reader it was given, so it is never offered
Caelo's.

**The list never takes a known release away.** It is GitHub's list as it
was when the workflow last wrote it, so it can lag: for the minutes between
a GitHub Release and the job that writes the list, or for as long as that
job has failed. A check GitHub answered may already have stored a newer
release. So `writeReleaseCheck` compares on the locked cache row
(`olderThanKnown`): a list whose newest release is older than the one the
cache holds is no answer. The check is stored as failed, for GitHub's
reason plus a sentence naming both versions, and the cache keeps what it
knows. A list that names the same or a newer release is an answer.

**A check that fails keeps the list (#2021).** A check neither source
answered stores only that it failed (`failed_at`, `failed_problem`,
`failed_message`, migration 1232; the message is GitHub's reason plus why
the release list could not be read); the release and the list stay as the
last answered check found them (`listed_at`). Until #2021 it cleared
them, and one refused request took the update away from Settings →
Updates and from `platform_updates.request`.

| Reader | With a list a failed check left behind |
|---|---|
| Settings → Updates, `platform_updates.request` | The known release stays on offer and installable. The page adds when and why the last check failed and how old the list is. With nothing newer known it says "Last check failed", never "Up to date". |
| The scheduler (`scheduler_tick`, `readCandidates`) | Weighs nothing and says why, and does not start a pending automatic install again. The newest release names the withdrawn ones, and a release this install has not heard of may have withdrawn the one it knows; an automatic install waits for a check that gets an answer. The page then promises no time ("installs automatically on …") either. |
| `get_caelo_version`, the bell | Report the known release; the tool adds that the last check failed. |

A failure counts while `failed_at >= fetched_at`: this release clears it
with the next answer, and an answered check of an older release (during a
roll, after a rollback) stamps `fetched_at` alone.

The scheduler weighs every stable release newer than the running one, at
most `AUTO_UPDATE_MAX_CANDIDATES`, newest first (`autoUpdateCandidates`,
shared `auto-update.ts`). Each gets the same rules (policy, kind, cloud
setup, destructive migrations, pause, plugin approvals, soak, maintenance
window). Then `decideAutoUpdate` picks:

1. an automatic install already under way;
2. the newest release the rules install now;
3. the wait that ends first (a tie goes to the newer release);
4. the newest wait without an end (paused, waiting for a plugin approval);
5. otherwise the newest release's decision.

So a new release no longer pushes back an update that is due: with
v0.12.22 out for 30 hours and v0.12.24 for 10, v0.12.22 installs now and
v0.12.24 follows after its own soak.

Left out before the pick:

- releases the newest release's manifest withdraws (`withdrawn`,
  [release-manifest.md](./release-manifest.md#withdrawn-releases-withdrawn-1910));
- the release the Owner skipped ("Skip this time", #868) and every older
  one. A newer release installs automatically again;
- a release older than the newest one whose shipped-plugin changes wait
  for the Owner's approval: Settings → Updates offers the newest release's
  approvals only (#1894);
- a release with no way from the running one: below its direct floor and
  no stepping stone among the listed releases (#1993, `readUpdatePath` in
  `release-facts.ts`; its facts read as unavailable, with the reason), or
  no known way: a manifest that could not be read, a list that does not
  reach back to the install, or no stored list at all.

When the newest release's manifest cannot be read, nothing older is chosen
either, because its withdrawals are unknown.

One automatic attempt per release: a failed, refused or cancelled attempt
is not repeated, and the scheduler moves on to the next candidate.

## What the upgrader re-checks

The admin reads manifests without checking their signature, so its
decision is only when to ask. The upgrader job verifies the signed
manifest and refuses an automatic request that the policy, the
infrastructure contract or destructive migrations forbid
(`provisioning upgrader-assess.ts`). It accepts any signed release newer
than the installed one; soak and withdrawals are the scheduler's. When it
installs a stepping stone on the way (#1993), it judges each step against
the policy like a request of its own (kind, security, destructive
migrations, window): a stone the policy would not install by itself stops
the automatic run, and the Owner installs from Settings → Updates. When the
target changes shipped plugins the stone also ships, the run installs the
stone and stops there (`refused`, `plugin-approval`, automatic installs not
paused): the Owner approves the plugin changes, then installs the target.
