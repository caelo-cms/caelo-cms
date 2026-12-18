# Firebase Hosting versions: what a Stage and a Publish live make

Epic #1872, issue #2013. On a `gcp-firebase` install every Stage and every Publish live creates a Firebase Hosting version. This page says what each one names, why, and what was measured on a real Hosting site to decide it.

## What each step makes

| Step | Its Hosting version | Code |
|---|---|---|
| Stage | Names only what this Stage changed against the build staging served: the files it wrote, the files it kept from a stopped Stage, the media and fonts that build did not have with these bytes, and the three site files the config is made from (`_redirects`, the static files' manifest, the security headers). Finalized, never released. It parks new bytes in Hosting, nothing more. Staging is served from the staging slot, never from Hosting. A Stage of another target (a dev build) names every file it was given. | `FirebaseBuildUpload` in `static-publisher-firebase.ts` |
| The next Stage, beside its build | The Hosting versions of the five Stages before the one staging serves are deleted, unless one is what the live channel serves. A failed delete is logged and tried again by the next Stages. It starts when the next Stage holds its staging leases and runs beside the build, and the Stage's request waits for it before it answers (no CPU after the answer). Before #1872's cloud test it ran after each Stage was recorded, 3 to 4.6 s at the end of every one-page Stage; a version waiting one Stage longer costs nothing (served nowhere, its hashes reusable once deleted), and a scheduler task would list versions on every tick while nobody stages. | `retireStagedBuilds`, `deploy.superseded_staged_locations` (`keep`: the Stage staging serves) |
| Publish live | The full version, made from the one the live channel serves: cloned unfinalized and without a filter, the delta to the staged build populated (`""` for a path the build no longer has), listed and compared path by path with the build, finalized with the live config, released. Its files and config come from the staged build's slot, which the Publish live pins while it reads (`promoteReadsStagingSlot`). A hash Hosting no longer holds is uploaded from the slot. Nothing live yet, or a copy that is not the build: a new version that names every file instead. | `firebase-live-version.ts`, `promoteToProduction` |
| Rollback | A new version that names every file of the production run's version, released with the production robots and config. Only production: a Stage's version is not a whole build. | `releaseAsTarget` |
| Plugin data, redirect sync | A new version that names every file of the live version, with the files or the redirects replaced. | `releasePluginDataVersion`, `firebase-redirect-sync.ts` |

Every file listing asks for pages of 10,000 files, Hosting's largest, and leaves out Hosting's reserved namespace `/__/` (`listVersionFileMap`): Hosting lists `/__/firebase/init.js` and `/__/firebase/init.json` in every version, also on a project without a web app and in a version that never named them. The 0.12.38-rc.1 cloud test's Publish live counted them and failed every time ("it lists 2033 files and the build has 2031"). Caelo never names a `/__/` path in a version (`assertNotHostingReserved`; no page slug or static file can start with `_`).

A Stage's other Hosting work runs beside its build, not after it: the upload's version is opened while the site is read and the Stage planned (`deferred-upload.ts`, 2 to 3.6 s on the cloud test), and the preview channels of older releases (#1331) are deleted beside the version's finish (its last files, assets, config and staging slot), the Stage waiting for them only before it counts.

## Never `versions.clone` with a filter

`versions.clone` takes an `include` or `exclude` filter. Caelo never sends one. Above about 10,000 files the filter drops files silently:

| Source | Filter | Files in the clone |
|---|---|---|
| 50,000 files | `exclude` of 1 path | 30,001 |
| 50,000 files | `exclude` of 100 paths | 9,982 |
| 50,000 files | `exclude` of 1,000 paths | 9,794 |
| 25,000 files | `exclude` of 1 path | 20,001 |
| 5,000 and 10,000 files | `exclude` of 1 path | correct |
| 50,000 files | none | 50,002 of 50,002, in 5 of 5 checks |

The clone answered success every time. So the delta goes in with `populateFiles` instead, where an empty hash takes a path out of the version, and the result is listed and compared with the build before it is finalized. The test fakes refuse a clone with a filter.

## Measurements

Measured on 2026-12-16 in a throwaway Firebase project on the free plan, deleted afterwards. A site of 50,000 files of about 820 bytes each, gzipped. The scripts and raw data are kept outside the repository.

**One-page Stage and Publish live at 50,000 files, the Hosting side:**

| Way | Time |
|---|---|
| C: the version names every file (before this change) | 24 to 26 s |
| B: `versions.clone` of the staged version, then the delta | 12 to 16 s |
| A: the Stage's version names only the changed files (chosen) | 4 to 6.5 s |
| Publish live of A: clone the live version, populate the delta, finalize with the live config, release | 15.7 s |

**The steps:**

- A clone of 50,000 files without a filter: 10 to 16 s (an operation, polled), complete in 5 of 5 checks, the source's config carried over. With `finalize: false` the clone takes `populateFiles` afterwards: a replaced hash and an added path were there after finalizing.
- `populateFiles` with `""` for a path: accepted (200), and the path is gone from the version.
- Listing 50,000 files: 18 to 23 s at the default page size (1,000, 51 calls), 3 to 5.5 s at 10,000.
- `populateFiles` naming 50,000 files, 10 calls at once: about 15 s (50 calls of 1,000).

**Unreleased and deleted versions (#2013):**

- A finalized version that is never released stays `FINALIZED`, with all its files `ACTIVE`, for the 30 minutes observed (10 small versions and five of 50,000 files).
- A version naming hashes that only unreleased versions had uploaded needs no upload. That holds for finalized, unfinalized and deleted versions alike: a deleted version's hashes stay reusable.
- `DELETE` of a version answers, and a later GET still answers 200 with status `DELETED`.
- 58 versions on one site raised no quota or limit; the only per-site limit is 50 channels.
- `versionBytes` does not deduplicate: every 50,000-file version reports 40,990,134 bytes.
- Lowering the live channel's retained release count to 2 deleted no version within about 3 minutes.

**Not measured:** whether Hosting ever removes unreleased versions or frees the bytes it holds only for unreleased or deleted versions, over days, and whether the storage meter adds up `versionBytes` of every kept version. That is why a Publish live uploads any hash Hosting asks for from the staging slot, and why superseded Stage versions are deleted.
