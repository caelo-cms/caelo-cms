# Google sign-in

Who gets through Google IAP into the admin of a Google Cloud install (`gcp`, `gcp-firebase`), which OAuth client IAP signs people in with, and who may change it. The concept behind issues #914, #967 and #1827; the mechanics live in the code each section names.

## Two questions, two mechanisms

| Question | Answer | Kept by |
|---|---|---|
| **Who** may pass IAP? | Every Caelo user with a role, plus the install's Owner email | The operator-access sync job, from the user list (IAM bindings) |
| **With which sign-in** do they pass? | Google's built-in client, or the install's own Google sign-in client | The same job, from what is set up in Caelo (IAP OAuth settings) |

The second question is the one that locks people out. IAP's built-in (Google-managed) client admits only accounts of the project's own Google organisation. A Gmail address, an account of another company's Workspace, or any account at all when the project belongs to no organisation, is refused with "You don't have access", whatever the IAM binding says. In a project that belongs to no organisation there may be no built-in client at all, and IAP answers "Empty Google Account OAuth client ID(s)/secret(s)" instead (0.12.37, 2026-12-22). The install's own sign-in client lifts that: any Google account that is a user here gets in. The same client serves IAP's programmatic access and the remote-MCP broker (`docs/dev/mcp-access.md`).

Local MCP (`gcloud auth application-default login` plus a token) needs no sign-in client: it passes IAP with a JWT signed as the install's `caelo-mcp` service account, which IAP accepts whichever client it has (`packages/mcp-server/src/ingress-auth.ts`).

## Two ways to set the client up

Both run the same steps (`packages/admin-core/src/security/google-sign-in/configure.ts`): check the client against Google, add a version to the Secret Manager secret `caelo-<env>-operator-oauth-client`, record the client ID (`operator_oauth.set`), start the sync job, run the self-check. The client secret goes to Secret Manager and nowhere else.

- **Settings → Google sign-in**, for an Owner who is in the admin.
- **`cms-provision google-sign-in [--install <id|domain> | --project <gcp-project-id>]`**, for an Owner who is not (#1827). The settings page is behind the sign-in it sets up, so an Owner outside the organisation could never open it. The command asks the admin over `POST /api/internal/google-sign-in` (`packages/provisioning/src/google-sign-in.ts`), reached through IAP as `caelo-mcp` with the internal token for scope `security.google_sign_in`. Whoever can call it already controls the install: they read the internal secret from Secret Manager and may sign as the service account.

  Every request of the command carries that token, and two carry the client secret, so it checks where they go first (`adminHostProblem`). On `gcp` the admin's host is `admin.<domain>` with the domain from install.json, which a `--project` run reads from a bucket the update job can write to; the request goes out only when a managed certificate of the project's own load balancer is active for that host. On `gcp-firebase` the address is read from the admin's Cloud Run service. A record that names another project is refused before that (`readProjectInstall`).

The **installer** runs the same guided setup as its last step when the Owner's address cannot pass the built-in sign-in (`ownerSignInStep`): in the operator's terminal on a local run, in the launcher's terminal for the install job. A run that may not ask prints the command instead. `status --project` names it beside the setup link too, for an operator who closed the terminal while the job ran. An Owner whose address is in the organisation sees nothing of this.

Google has no API to create the OAuth client or publish the consent screen, so those two steps stay in Google's console; the command and the page name the exact pages and values.

## What the sync job does to IAP's OAuth settings

`packages/admin-core/src/security/operator-access/sync-job.ts`, hourly and after every user or role change.

| Caelo's state | The job |
|---|---|
| A client is set up | Makes the project's IAP OAuth settings hold exactly that client (browser client, its secret, programmatic clients) and clears a client on the admin's own IAP resource, which would override the project's. Another client set by hand is replaced and logged. |
| None is set up, a removal is on record | Takes exactly the removed client out of IAP, on the project and on the resource, then drops the record. |
| None is set up | Changes nothing. |

In the last two rows a client Caelo did not set stays where it is. It is how an Owner outside the organisation got in before the terminal path existed, and clearing it every hour locked them out of the page that would have set it up properly. The job reports the client people sign in with (`unmanagedSignInClientId` in its run report, migration 1235), and Settings → Google sign-in names it with one click to take its ID into the form. Until it is taken over, remote MCP cannot use it and Caelo cannot check it. A client left only among IAP's programmatic clients is named in the job's log.

**The removal record** (`operator_oauth_removed_client`, at most one row) is what makes "Remove" reach IAP without the job clearing everything:

- A trigger on `operator_oauth_client` writes it when the configured client's row is deleted and drops it when a client is set. The database does this, not the operation, so it also holds when the admin runs the release before this one: during an update the job already runs the new release while the admin may still run, or be rolled back to, the old one.
- The job drops it once IAP no longer holds the client on either level (`operator_oauth.removal_applied`). It deletes exactly the removal it read, by `removed_at`, so a second removal made while a run is at work stays for the next run. After that, the same client set in Google directly is one Caelo does not know, and the job leaves it alone.
- The job's database role reads `client_id` and `removed_at` and may delete the row. It can neither write nor change one. With the run report this is its second write; a compromised job could only forget a removal it was meant to apply.

A client the job cannot read (the database row or the secret), or one Google says lacks IAP's redirect URI, leaves IAP's settings unchanged and fails the run with the reason (#967).

## Releases

The sync job runs the admin image, but only a converge redeploys it (`cms-provision upgrade`, or an update that changes the cloud setup, `packages/provisioning/src/upgrade/converge.ts`). An app-roll moves the services and the jobs listed in `upgrade/admin-image-jobs.ts`, and this job is not among them. A change to the job's rules therefore reaches an install with its next converge; the admin and an older job stay compatible, because the job brings its own copy of the operations it calls.
