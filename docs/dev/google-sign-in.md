# Google sign-in

Who gets through Google IAP into the admin of a Google Cloud install (`gcp`, `gcp-firebase`), which OAuth client IAP signs people in with, and who may change it. The concept behind issues #914, #967 and #1827; the mechanics live in the code each section names.

## Two questions, two mechanisms

| Question | Answer | Kept by |
|---|---|---|
| **Who** may pass IAP? | Every Caelo user with a role, plus the install's Owner email | The operator-access sync job, from the user list (IAM bindings) |
| **With which sign-in** do they pass? | Google's built-in client, or the install's own Google sign-in client | The same job, from what is set up in Caelo (IAP OAuth settings) |

The second question is the one that locks people out. IAP's built-in (Google-managed) client admits only accounts of the project's own Google organisation. A Gmail address, an account of another company's Workspace, or any account at all when the project belongs to no organisation, is refused with "You don't have access", whatever the IAM binding says. The install's own sign-in client lifts that: any Google account that is a user here gets in. The same client serves IAP's programmatic access and the remote-MCP broker (`docs/dev/mcp-access.md`).

Local MCP (`gcloud auth application-default login` plus a token) needs no sign-in client: it passes IAP with a JWT signed as the install's `caelo-mcp` service account, which IAP accepts whichever client it has (`packages/mcp-server/src/ingress-auth.ts`).

## Two ways to set the client up

Both run the same steps (`packages/admin-core/src/security/google-sign-in/configure.ts`): check the client against Google, add a version to the Secret Manager secret `caelo-<env>-operator-oauth-client`, record the client ID (`operator_oauth.set`), start the sync job, run the self-check. The client secret goes to Secret Manager and nowhere else.

- **Settings → Google sign-in**, for an Owner who is in the admin.
- **`cms-provision google-sign-in [--install <id|domain> | --project <gcp-project-id>]`**, for an Owner who is not (#1827). The settings page is behind the sign-in it sets up, so an Owner outside the organisation could never open it. The command asks the admin over `POST /api/internal/google-sign-in` (`packages/provisioning/src/google-sign-in.ts`), reached through IAP as `caelo-mcp` with the internal token for scope `security.google_sign_in`. Whoever can call it already controls the install: they read the internal secret from Secret Manager and may sign as the service account.

The **installer** runs the same guided setup as its last step when the Owner's address cannot pass the built-in sign-in (`ownerSignInStep`): in the operator's terminal on a local run, in the launcher's terminal for the install job. A run that may not ask prints the command instead. An Owner whose address is in the organisation sees nothing of this.

Google has no API to create the OAuth client or publish the consent screen, so those two steps stay in Google's console; the command and the page name the exact pages and values.

## What the sync job does to IAP's OAuth settings

`packages/admin-core/src/security/operator-access/sync-job.ts`, hourly and after every user or role change.

| Caelo's state | The job |
|---|---|
| A client is set up | Makes the project's IAP OAuth settings hold exactly that client (browser client, its secret, programmatic clients) and clears a client on the admin's own IAP resource, which would override the project's. Another client set by hand is replaced and logged. |
| None is set up, one was removed | Takes exactly the removed client out of IAP, on the project and on the resource. |
| None is set up | Changes nothing. |

In the last two rows a client Caelo did not set stays where it is. It is how an Owner outside the organisation got in before the terminal path existed, and clearing it every hour locked them out of the page that would have set it up properly. The job reports that client instead (`unmanagedSignInClientId` in its run report, migration 0960), and Settings → Google sign-in names it with one click to take its ID into the form. Until it is taken over, remote MCP cannot use it and Caelo cannot check it.

The removed client is recorded by `operator_oauth.clear` in `operator_oauth_removed_client` and forgotten by `operator_oauth.set`. The job's database role reads its `client_id` and nothing else.

A client the job cannot read (the database row or the secret), or one Google says lacks IAP's redirect URI, leaves IAP's settings unchanged and fails the run with the reason (#967).

## Releases

The sync job runs the admin image, but only a converge redeploys it (`cms-provision upgrade`, or an update that changes the cloud setup, `packages/provisioning/src/upgrade/converge.ts`). An app-roll moves the services and the jobs listed in `upgrade/admin-image-jobs.ts`, and this job is not among them. A change to the job's rules therefore reaches an install with its next converge; the admin and an older job stay compatible, because the job brings its own copy of the operations it calls.
