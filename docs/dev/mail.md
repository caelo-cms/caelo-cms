# Declared mails

How a plugin's mails are written, look like the site, and get sent (epic #1893 part C, #1896). A plugin declares its mails in its manifest (format 2, [plugin-tables.md](../plugin-tables.md) §5); the framework renders and sends them. It is the only way a plugin mails: the format-1 path (`mailTemplates` queued into a public mail outbox the admin drained, #1337) and the free-form `ctx.email.send` are gone (#1896).

## Who sends what

| Mail | Sent by | When | Key | Ledger |
|---|---|---|---|---|
| A mail a visitor's write triggers: a team notice of a form entry, a comment notice, a sign-up confirmation | the gateway of the environment (live or staging) | inside the visitor's request | the gateway's own send-only key | cms_public `gateway_mail_deliveries` |
| A team mail of an admin operation (a worker, the Owner panel, an approved tool call) or of a row the team inserted | the admin | after the operation succeeded, or once the inserted row is stored | the admin's transport (Settings → Email) | cms_admin `public_mail_deliveries` |
| A campaign mail (`to: { recipient: true }`, `ctx.email.send({ mail, … })`) | the admin | from a worker or an approved call | the admin's transport | cms_admin `public_mail_deliveries` |
| A test mail (`send_test_mail`) | the admin | on request | the admin's transport | cms_admin `public_mail_deliveries` |

Both sides use the same code: `plugin-host/src/mail/` renders (`render.ts`), plans the recipients (`declared.ts`), asks the ledger, sends and records (`send.ts`). Each side brings its ledger, its transport and its view of the site's design. The transports (Resend, SMTP) are in `plugin-host/src/mail/transports/`, shared by both sides and by the admin's own mail (`email_config`).

## The design is site content

A mail has three layers: the site's **frame** (logo, colours, footer, with the body at its one `{{content}}`), the **template** (the site's version of the plugin's mail, else the plugin's own) and the **placeholders**.

- The frame is the active theme's `mail_frame` (cms_admin 1056). `NULL` means the neutral frame. A write goes through `mail_design.set_frame`, which checks the mail HTML rules, takes the theme's entity lock in a chat and writes a theme snapshot, so it is undone like any theme change.
- The site's templates are rows of the plugin's host table `caelo_mail_templates`, branch-aware like the plugin's configuration (`plugin-host/src/mail/templates-store.ts`): a chat's change waits on its branch, and a reset writes `{}`, which means "the plugin's own".
- A Stage freezes both into the release (`migrations/src/release-extensions.ts`): the frame, site name and logo into `published_mail_frame`, the templates and every team mail's addresses into `published_plugin_rows` (`caelo_mail_templates`, `caelo_mail_team`). Staging gets them with its pointer, the live database with Publish live. Nothing a chat changes reaches a mail before that.
- The admin sends in the **live** release's design too (`mail_design.live`, system-only), never the draft, so a team mail from a worker looks like the one the gateway sends.

### What a placeholder may carry

A mail to an address a visitor typed (`field`, `request`) carries only template text and site values: otherwise a form relays whatever a stranger writes to whatever address they give. Only a team mail with `rowValues` may show the visitor's input (`{{visitor_input}}`, `{{row.<column>}}`), text-escaped under "From a visitor — unverified". The subject never carries visitor text. A template that no longer fits its declaration (an update dropped a column it names) is refused with the problems and recorded as failed, never sent half-rendered.

## The gateway sends inside the request

The gateway registers its sender as a visitor-write hook (`registerVisitorWriteHook`, `createGatewayMailHook` in `apps/api-gateway/src/mail/sender.ts`). After a visitor's write stored a row or ran an operation, it sends the mails declared `on` that insert or operation, and the mails a core block named. It is the gateway's only way to mail: no plugin code runs there (#1340), and no plugin gets a `ctx.email` there.

- **Bounded.** All sends of one request share 5 seconds. A send cut off is recorded as failed. A mail never changes the visitor's answer.
- **Read fresh.** Each send reads what the admin published for this environment (settings, design, the plugin's templates and team rows, `published.ts`) and parses it: the public database is attacker-writable, so a broken row is refused, never sent.
- **Its own key.** Each environment's gateway reads its own key file per send (`CAELO_GATEWAY_MAIL_KEY_FILE`, `key.ts`). The admin's transport is never used for visitor mail.
- **Caps in the ledger** (`ledger.ts`, cms_public 1066). Every mail counts against the site's hourly cap; a mail to a typed address against that address's daily cap (by SHA-256, no address stored). A team message counts against the team's hourly budget (30 by default). Past it the message is held, and the first held message after an hour without a summary sends one summary mail instead (#1848): a flood of form spam never spends the quota that confirmations and resets need. Reservations take one advisory lock, so two requests cannot both take the last slot.
- **Staging mails only the team.** The staging gateway sends only to the hashes the last Stage froze (`published_staging_mail_team`: the site's users and the plugins' team addresses). Everything else is recorded as skipped.
- **Signed links.** A mail with `link` points at the gateway's confirmation page with the operation's token signed for this plugin, operation and environment (`plugin-host/src/mail/link.ts`), so a staging link never opens on live and a token cannot be moved to another operation.
- **A block names its mails; the hook sends them.** A core block (sign-up, password reset, double opt-in) decides whether a mail goes out, to which address and with which token, and puts it into `VisitorWriteEvent.blockMails` (`BlockMail { mail, to, token? }`). The hook sends exactly those, under the same caps and ledger as a mail to a typed address (kind `request`), with the token signed for the plugin, the link's operation and the environment (`planBlockMail`). The names are the block's (`PUBLIC_BLOCK_TABLE_CONTRACTS`): `verify_email` and `signup_existing_account` for sign-up, `password_reset` for a reset, the `options.mail` of the double opt-in. The plugin declares each `on: { send: true }` and `to: { recipient: true }` (`checkBlock` refuses anything else at load); the hook refuses a name it does not declare that way before it sends anything. A block that names no mail (a confirmed subscriber signing up again, an unknown address asking for a reset) sends none, and its answer is the same either way. So is its timing: the hook holds the answer of an operation whose block may name a mail for 2 seconds from its start, mail or not (`BLOCK_MAIL_ANSWER_FLOOR_MS`, #763 M5; the blocks' own 300 ms floor covers only their database work). A send slower than that still shows; the 5-second bound caps it.

## The admin sends from decided calls only

`createAdminMailSender` (`admin-core/src/email/declared-send.ts`) is wired in `apps/admin/src/hooks.server.ts`: as the `mail` operation hook and as the sender behind `ctx.email.send({ mail, … })` (`plugin-host/src/email-handle.ts`). It sends nothing for a render, a feed, a batch job or a chat call (their work waits on a branch or before Publish live); a worker, the Owner panel, an approved tool call or a system call sends. A mail declared `on` an insert the team makes in the admin goes out by itself once `insert` or `insertMany` of a format-2 table stored the row (`plugin-host/src/mail/team-insert.ts`): the storage handle hands each row to the sender, `unless` is honoured, and a team lookup matches that row. The same origin rule holds, a data import's rows mail no one, and without the `email` grant nothing is sent. A mail that fails is in the ledger (or the log, when the sender refuses it); the insert keeps its result. Because the host sends every mail declared `on` an insert or an operation (without a link), `ctx.email.send` refuses those names: sent from code as well, they would arrive twice. Code sends only `on: { send: true }` mails and mails with a link whose token it holds. A campaign mail gets its own signed unsubscribe link and the `List-Unsubscribe` headers ("Unsubscribe links" below). Without a transport, each mail is recorded as `not-set-up`, so Settings → Email can say mails are missed.

## One send for every plugin (#1735)

A shipped and a runtime-installed plugin send the same declared mails under the same rules (CLAUDE.md §2, one plugin model). The installed one calls `ctx.email.send({ mail, to?, row?, values?, token?, unsubscribeRecipientId? })` from the Deno sandbox; the call crosses the broker as `email.send`, one strict object checked by Zod (`sandbox-runtime.ts`): a mail name, an address, a bounded row, string slots, a token and a recipient id. Nothing of a free-form mail crosses: no subject, no HTML, no sender, no header. The host handle then holds what it holds for a shipped plugin:

- **Its own mails only.** The mail must be one the plugin declares (an inherited name like `constructor` is not). The template is the reviewed one or the site's version of it, rendered under the mail HTML rules (`render.ts`); a mail that breaks them is recorded as failed and the plugin learns why in `notes`.
- **To whom the declaration says.** A team mail takes no `to`: it goes to the team the site set for it, never to an address the plugin adds. A recipient mail needs `to`. A `field` or `request` mail takes the address from `row` or `to`, capped per recipient like any other.
- **From a decided call.** The origin rule above, for both provenances (`NO_MAIL_ORIGINS`: render, feed, batch, chat).
- **The `email` grant.** Without the receipt the plugin has no `ctx.email` at all.
- **Three caps in one ledger** (`public_mail_deliveries.reserve_declared`, under the ledger's advisory lock, so parallel sends cannot overshoot): the address's daily cap, the site's hourly cap, and the plugin's own daily cap. A plugin that declares mails must declare `capabilityConstraints.email.maxDailySends` (1 to 100,000; `checkMails`). The Owner sees it on the approval card, and it binds the artifact: for a runtime-installed plugin from the `email` receipt of its running version, for a shipped plugin from its approved manifest (cms_admin 1059 indexes the count). Every mail but a test mail counts; one recorded as `not-set-up` does not. Past the cap the mail is skipped as `plugin-cap` with the next step in `notes`; a plugin whose approved version holds no cap sends nothing (`plugin-no-cap`). A higher cap is a new version the Owner approves.

The gateway's mails are declared too, but no plugin code runs there (#1340): a visitor's write sends them, and the gateway's ledger caps them per address, per hour for the site and per team. The plugin's daily cap counts the admin's sends, the only ones a plugin starts itself.

There is no other way to mail (#1896): the free-form `send({ to, subject, html })`, `queue` (format-1 `mailTemplates` into the public outbox) and `unsubscribeLink` are gone, for shipped and installed plugins alike. A list recipient's unsubscribe link is the host's: the plugin passes `unsubscribeRecipientId`, the sender signs the link and adds the RFC 8058 headers. The gateway gives no plugin a `ctx.email`.

## The confirmation page

A mail's link opens the gateway's confirmation page, `GET /api/_caelo/mail-link/<slug>/<operation>?token=…` (api-gateway `mail-link.ts`), on the environment's own host. Opening it changes nothing, because mail scanners open links. A click solves the operation's proof-of-work and calls `POST /api/plugin/<slug>/<operation>` with `{ token, …fields }`, an ordinary visitor call under every gateway rule (JSON only, the Origin rule, input schema, captcha, rate limits). A link may ask for password fields (the password reset); the manifest lint makes the operation require `token` and every field, and a field may not be named `token`. The auth plugin's verification link also asks for the password chosen at that sign-up, so the inbox owner cannot be tricked into completing someone else's earlier sign-up of their address.

## Unsubscribe links (#1432)

A mail to a list's recipients (a newsletter campaign, `to: { recipient: true }`) carries an unsubscribe link of its own.

- **Declared once.** The plugin declares `mailUnsubscribe: { operation, label, done }`. The operation must be a public write that requires `token` and nothing else (manifest lint), and no mail's `link` may name it. The field is part of the public-surface snapshot, so the Owner sees it at approval.
- **The host makes the link.** The plugin passes the recipient's row id as `unsubscribeRecipientId` to `ctx.email.send`; it never handles a link. The admin's sender signs the token, builds `<live origin>/api/_caelo/mail-link/<slug>/<operation>?token=…` (the origin is `site_defaults.site_base_url`; without it the send throws, naming the setting) and puts it into `{{mail.unsubscribe_url}}` and the `List-Unsubscribe` and `List-Unsubscribe-Post: List-Unsubscribe=One-Click` headers. A plugin never sets a mail header itself. The mail provider DKIM-signs what it sends (Resend always, an SMTP provider once DKIM is set up for the domain), and RFC 8058 requires the signature to cover both headers, so check them in a received mail once per sending domain.
- **The token is signed and scoped.** `<recipient UUID>_<base64url HMAC-SHA256>` over plugin, operation and recipient (plugin-host `mail-link-token.ts`). The admin creates and holds the key in cms_admin (`site_settings.mail_link_key` and `mail_link_staging_key`, migration 0635), signs with it, and publishes each environment's own into `published_gateway_settings.mail_link_key` (cms_public migration 0632), one way like every published column. The gateway checks with its copy; the admin never reads the key from the public side. It is not the gateway's cookie secret because that rotates, and a link in a sent mail must keep working: unsubscribe tokens do not expire. A compromised public side can read its copy and forge an unsubscribe of a row in its own database, which it can write anyway.
- **Dispatch checks the signature on every visitor route.** `runPluginOperation` refuses the declared operation without a token the host signed, before it runs, so the `mail.unsubscribe` block only reads the recipient out of it (`mailUnsubscribeRecipient`). No entry point can skip it.
- **Two ways in, one operation.**
  - The link in the footer opens the confirmation page. Opening changes nothing, however often a mail scanner does it; the button solves the proof-of-work and calls the JSON route, like every other mail link.
  - The mail client's own button sends RFC 8058's `POST` to the same URL with the form body `List-Unsubscribe=One-Click`: no cookie, no Origin, no JSON, no proof-of-work. The gateway serves it only for a declared `mailUnsubscribe` operation and with exactly that body, so a scanner following links gets nowhere. It sets no cookie.
- **CLAUDE.md §7 on that POST.** A public write needs a CAPTCHA or proof-of-work, rate limits and a honeypot. One-click is a server-to-server call that can solve nothing, so the host-signed token stands in for the proof: it is stronger, since only the recipient of the mail has one, and a manifest alone cannot open the path. The rate limit is the operation's own, per recipient rather than per client address: a mailbox provider posts for all its users from few addresses, and a token cannot be minted to get a fresh budget. A junk POST costs one key read behind the per-client memory limiter and writes nothing. A honeypot has no meaning without a form.
- **The token names the recipient's id in the approved run.** The public side can rewrite a subscriber's other columns, but a sent link keeps naming the row it was made for.
- **Unsubscribing is idempotent.** A compare-and-swap keeps the first date under concurrent POSTs. A second press, or a subscriber who is gone, is a success: the signature already proved the link is real, and RFC 8058 clients treat an error as "still subscribed".

## The admin's caps

The admin's ledger (`public_mail_deliveries`, cms_admin 0610; the SHA-256 of an address, never the address) is counted against the Owner's caps (`mail_delivery_caps`, migration 0611, seeded 5 per recipient per 24 hours and 200 per hour for the site; Settings → Email): `mail_caps.set` is human-only, the AI proposes through the owner-settings gate (`propose_set_mail_caps` → `owner_settings.execute_proposal`, approver needs `settings.write`). A missing row fails loudly; there is no default at read time. The gateways' mail has caps of its own (below).

## No transport, no half-working plugin

- `plugins.activate` and `plugins.approve_capabilities` refuse a plugin that `requires: ["email"]` while the transport is `none`, naming the setup step. So do `plugins.approve_installation` and `plugins.finalize_installation` for a runtime-installed plugin (#1729).
- `email_config.set` refuses to switch the transport to `none` while such a plugin is active, naming it.
- A transport is saved only with settings it can send with (#1836): `email_config.set` and `email_config.propose_set` refuse incomplete or contradictory SMTP settings (a login without its password, port 465 without `secure`, 587 with it, port 25 on Google Cloud) and SES, naming the field. `emailDeliveryProblem` applies the same check to the stored row, so a row saved before that reads as a named problem.
- If the transport breaks anyway (a revoked API key), each mail is recorded as failed in the ledger, and Settings → Email shows it.

## The sending domain

A provider delivers for a domain only once its DNS says so (SPF, DKIM, a return-path MX). `email_config.sender_domain` (Settings → Email "Sending domain", the AI's `check_email_domain`) lists the records Resend asks for with their status, and with `verify` asks Resend to check again; with SMTP the mail provider's own panel lists them.

Two transports are implemented (`packages/plugin-host/src/mail/transports/`):

- **Resend** (`index.ts`), one HTTPS call per mail. Its free plan sends 3,000 mails a month and 100 a day, its paid plans start at 50,000 a month (pricing checked 2026-11-04 at resend.com/pricing).
- **SMTP** (`smtp.ts`, #1836), any mail provider's submission port through nodemailer, one connection per mail and none kept open between requests. Settings: `{ host, port, secure, auth?: { user, pass } }` (`smtp-config.ts`). Mail leaves only encrypted: `secure: true` speaks TLS from the first byte (465), `secure: false` must upgrade with STARTTLS (587) or the send fails, because reset and confirmation links are credentials. The exception is a relay at a loopback address (a sidecar, a local Postfix), where nothing leaves the machine. Certificates are always verified. Port 25 is refused on Google Cloud, which blocks it; elsewhere a failed connection to it names the submission ports. A failed send names the next step (login refused, host unreachable or unresolvable, TLS) and starts with `smtp send failed (<code>)`; the password never appears in it. No address and no transport error text is logged (#763 M7): an SMTP send that got no reply logs nodemailer's error code, `ECONNECTION`.

SES is not implemented: every write path refuses it and points at SES's SMTP interface, which the SMTP transport speaks. The recommendation per provider (E12) is SES on aws and Communication Services on azure, which do not have transports of their own yet.

## The ledgers and the change journal

[state-and-changes.md](./state-and-changes.md) allows one mechanism for "what changed" in cms_admin. The admin's `public_mail_deliveries` is a ledger the caps count, exempt from the journal with that reason (`packages/shared/src/change-journal.ts`); the gateway's `gateway_mail_deliveries` lives in each public database, outside the journal, which covers cms_admin only.

## Settings → Email: the gateways' mail

- **Sender and caps** per environment are `gateway_mail_config` rows (cms_admin 1057), published with the `settings` section into `published_gateway_settings`. `gateway_mail.set` is human-only; the AI proposes with `propose_set_gateway_mail` behind the owner-settings gate (§11.A), and only someone with `settings.write` approves. An SMTP key needs its SMTP server, a published setting.
- **The key** is pasted by a human and sent once to the environment's secret (`admin-core/src/email/gateway-mail-key.ts`). Google Cloud: Secret Manager `gateway-mail-key` and `gateway-mail-staging-key`; the admin may add versions and reads neither, each gateway reads only its own. Self-hosted: `gateway-mail/<environment>/key.json`, mounted read-only into its gateway. AWS and Azure refuse with the reason (#749, #750). The database records only which kind is stored and when. The key is not tried first: a send-only key can only send, and a send would mail someone.
- **The advice on the page:** a send-only key, a sending subdomain of its own, and a daily limit at the provider. **The stated risk:** the gateway is the public part of the site; if it were broken into, an attacker could send with this key from this address, up to the provider's limit. The caps hold only while the gateway works as it should.
- **Health:** `gateway_mail.health` counts the live gateway's ledger over 24 hours with up to three recent errors. It is written by the public side, so the page and `get_gateway_mail` show it as unverified.

## AI tools

`get_mail_design` lists every mail with when it goes out, to whom, its templates and the placeholders it may use, so the AI can change a mail without asking which plugin it belongs to (CLAUDE.md §1A). `set_mail_frame` and `set_mail_templates_many` write draft state; `preview_mail` renders with sample data; `send_test_mail` mails the acting person only, marked `[Test]`. `get_gateway_mail` and `propose_set_gateway_mail` read and propose the gateway settings; no tool ever touches a key.

## Tests

- `plugin-host/src/mail/*.test.ts`: the renderer, the HTML rules, recipients, signed links, planning and the send steps.
- `apps/api-gateway/src/mail/mail.integration.test.ts`: sends from a visitor's write through the gateway (Reply-To, the site's template), the caps, the team budget and summary, staging's team rule, no key, the bound, a block's mail with its signed link and the per-address cap, a block naming a mail not declared as a block's.
- `apps/api-gateway/src/mail/block-mails.integration.test.ts`: sign-up, an existing account, password reset and double opt-in through `handleRequest` with the auth and newsletter plugins' own mail declarations; each link opens its operation, a bare token is refused.
- `admin-core/src/__tests__/mail-design.integration.test.ts`: the design ops (frame, templates on a chat's branch, preview, test mail).
- `plugin-host/src/mail/team-insert.test.ts` and `team-insert.integration.test.ts`: a team insert's mails (origins, imports, the grant, `unless`, `insertMany`) through the storage handle.
- `admin-core/src/__tests__/mail-release.integration.test.ts`: a Stage and Publish live carry the frame, templates, team rows and staging hashes; the admin's operation hook and campaign sends.
- `admin-core/src/__tests__/gateway-mail-settings.integration.test.ts`: the settings, the proposal gate, the key store, the health line.
- `admin-core/src/__tests__/external-plugin-declared-mail.integration.test.ts`: an installed plugin, approved and activated, sends its campaign through the sandbox in the live design; adversarial: a mail it did not declare, a recipient on its team mail, a free-form mail, a `<script>` in an HTML value, a render and a feed call, past its daily cap, parallel sends, a package without a cap (not staged), no cap approved.
- `plugin-host/src/sandbox-ai-email.test.ts`, `capabilities-brokered-calls.test.ts`, `external-capability-parity.test.ts`: the wire carries a declared mail only; the handle's rules for both provenances.
- `apps/admin/e2e/settings-email-gateway-mail.browser.ts`: Settings → Email.
- `apps/api-gateway/src/mail-unsubscribe.integration.test.ts`: a campaign mail from the admin through the gateway with its real identity: the link and the headers, a plugin naming only the recipient, opening changes nothing, one-click in both encodings, forged and transplanted tokens, the budget per recipient, the proof-of-work still required of a browser call, the key's one-way publication to both public databases.
- `apps/api-gateway/src/mail-link.test.ts`, `packages/plugin-sdk/src/mail-links.test.ts`: the confirmation page, the unsubscribe link's manifest checks, the refusal of `mailTemplates`.
- `apps/api-gateway/src/external-plugin-mail.integration.test.ts`: a runtime-installed plugin's double opt-in through the gateway.
- `packages/admin-core/src/__tests__/mail-settings.integration.test.ts`: the transport guard, the sending-domain records, the Owner's caps and their proposal gate.
- `packages/plugin-host/src/mail/transports/smtp.test.ts`, `smtp-config.test.ts` and `packages/admin-core/src/__tests__/email-config-smtp.integration.test.ts`: the SMTP transport against an in-process SMTP server (login, envelope, headers, refused login and sender, unreachable host, STARTTLS required off loopback), the settings checks, and the set, propose, approve and test-send ops with SMTP.
- `packages/plugins/{forms,comments,newsletter,auth}/src/mails.test.ts`: the plugins' declarations pass the manifest checks.
