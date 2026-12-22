// SPDX-License-Identifier: MPL-2.0

/**
 * #914 — with a Google sign-in client configured, the operator-access sync
 * job keeps the PROJECT's IAP `oauthSettings` (browser client + secret +
 * programmatic clients) at exactly that client and keeps the admin's IAP
 * resource free of a client of its own. With none configured it takes out
 * only the client the Owner removed in Caelo; a client set in Google
 * directly stays and is reported.
 */

import { describe, expect, it } from "bun:test";
import { iapRedirectUri } from "@caelo-cms/shared";
import { recordedGoogleOAuthFetch } from "../google-sign-in/recorded-google-oauth.js";
import type { GoogleDeps } from "./google-iam.js";
import {
  compareOAuthSettings,
  iapProjectResourceUrl,
  type LiveOAuthSettings,
  OAUTH_SETTINGS_MASK,
  reconcileOAuthSettings,
  removeOAuthClient,
  sameClients,
  secretHashMatches,
} from "./iap-settings.js";
import { type LogEntry, runSync, type SyncJobConfig } from "./sync-job.js";

/** #967 — Google's OAuth endpoints (recorded answers): every client complete. */
const OAUTH_OK = {
  fetch: recordedGoogleOAuthFetch({
    exists: () => true,
    registered: () => true,
    secretValid: () => true,
  }),
};

const PROJECT = "https://iap.googleapis.com/v1/projects/123";
const SERVICE =
  "https://iap.googleapis.com/v1/projects/123/iap_web/cloud_run-europe-west1/services/adm";
const CLIENT = "123456789012-abc123.apps.googleusercontent.com";
const OTHER = "999-zzz.apps.googleusercontent.com";
const SECRET = "GOCSPX-the-current-secret";
const OLD_SECRET = "GOCSPX-an-older-secret";
/**
 * SHA-256 of each test secret as IAP's `clientSecretSha256` would report it
 * (precomputed: the fake IAP looks the digest up instead of hashing, so the
 * test holds no hashing code of its own).
 */
const DIGESTS: Readonly<Record<string, { hex: string; base64: string }>> = {
  [SECRET]: {
    hex: "7ef686ce9ff01e45119793d457eafbc0ba45510ba4a34f366c6654e9e5208375",
    base64: "fvaGzp/wHkURl5PUV+r7wLpFUQuko082bGZU6eUgg3U=",
  },
  [OLD_SECRET]: {
    hex: "ee1477a53c644cb87fb9b9b38d9135c262d8a113b2daa564307fab6e81522bfd",
    base64: "7hR3pTxkTLh/ubmzjZE1wmLYoROy2qVkMH+rboFSK/0=",
  },
  x: {
    hex: "2d711642b726b04401627ca9fbac32f5c8530fb1903cc4db02258717921a4881",
    base64: "LXEWQrcmsEQBYnyp+6wy9chTD7GQPMTbAiWHF5IaSIE=",
  },
};
const sha = (s: string, enc: "hex" | "base64" = "hex"): string => {
  const d = DIGESTS[s];
  if (!d) throw new Error(`no precomputed digest for test secret "${s}"`);
  return d[enc];
};

interface Call {
  readonly method: string;
  readonly url: string;
  readonly body?: unknown;
}

/**
 * A fake IAP settings endpoint with real state per settings resource
 * (project and the admin's Cloud Run service). It honours the update mask
 * the way the live API does (probed on viu-one-web, 2026-10-21): a mask on
 * the whole `oauthSettings` message is refused with HTTP 400
 * INVALID_ARGUMENT whatever the body; each masked leaf is set from the body,
 * or cleared when the body leaves it out; unmasked fields (`loginHint`)
 * stay. The secret is input only and comes back as `clientSecretSha256`.
 * IAM policies are empty.
 */
function fakeIap(
  initial: LiveOAuthSettings | undefined,
  opts: {
    failPatch?: boolean;
    hashEncoding?: "hex" | "base64" | "none";
    /** `oauthSettings` already on the admin's service resource. */
    service?: LiveOAuthSettings;
  } = {},
) {
  const state = new Map<string, LiveOAuthSettings | undefined>([
    [PROJECT, initial],
    [SERVICE, opts.service],
  ]);
  const calls: Call[] = [];
  const deps: GoogleDeps = {
    fetch: (async (input: string | URL | Request, init?: RequestInit) => {
      const url = String(input);
      const method = init?.method ?? "GET";
      const body = init?.body ? JSON.parse(String(init.body)) : undefined;
      calls.push({ method, url, body });
      if (url.includes(":iapSettings")) {
        const resource = url.slice(0, url.indexOf(":iapSettings"));
        if (!state.has(resource)) return new Response("not found", { status: 404 });
        const settings = state.get(resource);
        const name = resource.replace("https://iap.googleapis.com/v1/", "");
        if (method === "GET") {
          return new Response(
            JSON.stringify(
              settings === undefined
                ? { name }
                : { name, accessSettings: { oauthSettings: settings } },
            ),
            { status: 200 },
          );
        }
        if (opts.failPatch) return new Response("denied", { status: 403 });
        const mask = (new URL(url).searchParams.get("updateMask") ?? "").split(",");
        if (mask.includes("iapSettings.accessSettings.oauthSettings")) {
          return new Response(
            JSON.stringify({
              error: {
                code: 400,
                message: "Request contains an invalid argument.",
                status: "INVALID_ARGUMENT",
              },
            }),
            { status: 400 },
          );
        }
        const sent = (
          body as {
            accessSettings: { oauthSettings: LiveOAuthSettings & { clientSecret?: string } };
          }
        ).accessSettings.oauthSettings;
        const leaf = (f: string) => mask.includes(`iapSettings.accessSettings.oauthSettings.${f}`);
        const next: Record<string, unknown> = { ...(settings ?? {}) };
        if (leaf("clientId")) {
          if (sent.clientId) next.clientId = sent.clientId;
          else delete next.clientId;
        }
        if (leaf("clientSecret")) {
          const encoding = opts.hashEncoding ?? "hex";
          if (sent.clientSecret && encoding !== "none") {
            next.clientSecretSha256 = sha(sent.clientSecret, encoding);
          } else delete next.clientSecretSha256;
        }
        if (leaf("programmaticClients")) {
          if ((sent.programmaticClients ?? []).length > 0) {
            next.programmaticClients = sent.programmaticClients;
          } else delete next.programmaticClients;
        }
        state.set(resource, next as LiveOAuthSettings);
        return new Response(JSON.stringify(body), { status: 200 });
      }
      if (url.includes(":getIamPolicy")) return new Response("{}", { status: 200 });
      return new Response(JSON.stringify((body as { policy: unknown }).policy), { status: 200 });
    }) as typeof fetch,
    accessToken: async () => "tok",
    metadata: async (path) => (path === "project/numeric-project-id" ? "123" : ""),
  };
  return {
    deps,
    calls,
    current: () => state.get(PROJECT),
    currentService: () => state.get(SERVICE),
  };
}

const configured = (secret = SECRET): LiveOAuthSettings => ({
  clientId: CLIENT,
  clientSecretSha256: sha(secret),
  programmaticClients: [CLIENT],
});

/** A client somebody set in Google directly; Caelo never heard of it. */
const byHand = (): LiveOAuthSettings => ({
  clientId: OTHER,
  clientSecretSha256: sha(OLD_SECRET),
  programmaticClients: [OTHER],
});

/** What `operator_oauth.client_for_sync` answers. */
const REMOVAL = { clientId: CLIENT, removedAt: "2026-11-30 10:17:04.123456+00" };
const CONFIGURED = async () => ({ clientId: CLIENT, removed: null });
const NO_CLIENT = async () => ({ clientId: null, removed: null });
const REMOVED = async () => ({ clientId: null, removed: REMOVAL });
/** With no removal on record there is none to report as applied. */
const NO_REMOVAL = async () => {
  throw new Error("no removal was on record");
};

describe("oauthSettings comparison", () => {
  it("compares client lists as sets", () => {
    expect(sameClients([CLIENT, OTHER], [OTHER, CLIENT])).toBe(true);
    expect(sameClients([CLIENT], [CLIENT, CLIENT])).toBe(false);
  });

  it("recognises the secret's SHA-256 in hex (any case) and base64", () => {
    expect(secretHashMatches(sha(SECRET), SECRET)).toBe(true);
    expect(secretHashMatches(sha(SECRET).toUpperCase(), SECRET)).toBe(true);
    expect(secretHashMatches(sha(SECRET, "base64"), SECRET)).toBe(true);
    expect(secretHashMatches(sha(OLD_SECRET), SECRET)).toBe(false);
  });

  it("is in sync only when client, secret and programmatic clients all match", () => {
    const desired = { clientId: CLIENT, clientSecret: SECRET };
    expect(compareOAuthSettings(configured(), desired)).toEqual({ inSync: true });
    expect(compareOAuthSettings(configured(OLD_SECRET), desired)).toEqual({
      inSync: false,
      secretReason: "differs",
    });
    expect(
      compareOAuthSettings({ clientId: CLIENT, programmaticClients: [CLIENT] }, desired),
    ).toEqual({ inSync: false, secretReason: "unverifiable" });
    expect(
      compareOAuthSettings({ ...configured(), programmaticClients: [CLIENT, OTHER] }, desired),
    ).toEqual({ inSync: false });
    expect(compareOAuthSettings({}, null)).toEqual({ inSync: true });
    expect(compareOAuthSettings({ loginHint: "x.com" }, null)).toEqual({ inSync: true });
    expect(compareOAuthSettings({ programmaticClients: [OTHER] }, null)).toEqual({
      inSync: false,
    });
  });
});

describe("iapProjectResourceUrl", () => {
  it("names the project-level IAP settings resource by project number", () => {
    expect(iapProjectResourceUrl("123")).toBe(PROJECT);
  });
});

describe("reconcileOAuthSettings", () => {
  it("sets client, secret and programmatic clients in one PATCH masked leaf by leaf", async () => {
    const { deps, calls, current } = fakeIap(undefined);
    const r = await reconcileOAuthSettings(deps, PROJECT, {
      clientId: CLIENT,
      clientSecret: SECRET,
    });
    expect(r).toEqual({
      before: { clientId: null, programmaticClients: [] },
      after: { clientId: CLIENT, programmaticClients: [CLIENT] },
      changed: true,
    });
    expect(current()).toEqual(configured());
    const patches = calls.filter((c) => c.method === "PATCH");
    expect(patches).toHaveLength(1);
    // Live 400 on viu-one-web (2026-10-21): IAP refuses a mask on the whole
    // oauthSettings message, so the job names the three leaves it owns.
    expect(OAUTH_SETTINGS_MASK.split(",")).toEqual([
      "iapSettings.accessSettings.oauthSettings.clientId",
      "iapSettings.accessSettings.oauthSettings.clientSecret",
      "iapSettings.accessSettings.oauthSettings.programmaticClients",
    ]);
    expect(patches[0]?.url).toBe(
      `${PROJECT}:iapSettings?updateMask=${encodeURIComponent(OAUTH_SETTINGS_MASK)}`,
    );
    expect(patches[0]?.body).toEqual({
      name: "projects/123",
      accessSettings: {
        oauthSettings: { clientId: CLIENT, clientSecret: SECRET, programmaticClients: [CLIENT] },
      },
    });
  });

  it("is a no-op on a second run (idempotent)", async () => {
    const { deps, calls } = fakeIap(undefined);
    const desired = { clientId: CLIENT, clientSecret: SECRET };
    await reconcileOAuthSettings(deps, PROJECT, desired);
    const again = await reconcileOAuthSettings(deps, PROJECT, desired);
    expect(again.changed).toBe(false);
    expect(calls.filter((c) => c.method === "PATCH")).toHaveLength(1);
  });

  it("matches a base64-encoded hash as well", async () => {
    const { deps, calls } = fakeIap(undefined, { hashEncoding: "base64" });
    const desired = { clientId: CLIENT, clientSecret: SECRET };
    await reconcileOAuthSettings(deps, PROJECT, desired);
    expect((await reconcileOAuthSettings(deps, PROJECT, desired)).changed).toBe(false);
    expect(calls.filter((c) => c.method === "PATCH")).toHaveLength(1);
  });

  it("re-applies a rotated secret for the same client", async () => {
    const { deps, current } = fakeIap(configured(OLD_SECRET));
    const r = await reconcileOAuthSettings(deps, PROJECT, {
      clientId: CLIENT,
      clientSecret: SECRET,
    });
    expect(r.changed).toBe(true);
    expect(r.secretReason).toBe("differs");
    expect(current()?.clientSecretSha256).toBe(sha(SECRET));
  });

  it("replaces a client set by hand and drops extra programmatic clients", async () => {
    const { deps, current } = fakeIap({
      clientId: OTHER,
      clientSecretSha256: sha("x"),
      programmaticClients: [OTHER, CLIENT],
    });
    const r = await reconcileOAuthSettings(deps, PROJECT, {
      clientId: CLIENT,
      clientSecret: SECRET,
    });
    expect(r.before).toEqual({ clientId: OTHER, programmaticClients: [OTHER, CLIENT] });
    expect(current()).toEqual(configured());
  });

  it("clears all three when no client is configured, leaving loginHint out of the mask", async () => {
    const { deps, calls, current } = fakeIap({ ...configured(), loginHint: "example.com" });
    const r = await reconcileOAuthSettings(deps, PROJECT, null);
    expect(r.after).toEqual({ clientId: null, programmaticClients: [] });
    expect(current()).toEqual({ loginHint: "example.com" });
    expect(calls.find((c) => c.method === "PATCH")?.body).toEqual({
      name: "projects/123",
      accessSettings: { oauthSettings: {} },
    });
  });

  it("sends no PATCH when nothing is configured anywhere", async () => {
    const { deps, calls } = fakeIap(undefined);
    expect((await reconcileOAuthSettings(deps, PROJECT, null)).changed).toBe(false);
    expect(calls.some((c) => c.method === "PATCH")).toBe(false);
  });
});

describe("removeOAuthClient", () => {
  it("takes the removed client out of all three fields and keeps loginHint", async () => {
    const { deps, calls, current } = fakeIap({ ...configured(), loginHint: "example.com" });
    const r = await removeOAuthClient(deps, PROJECT, CLIENT);
    expect(r).toEqual({
      before: { clientId: CLIENT, programmaticClients: [CLIENT] },
      after: { clientId: null, programmaticClients: [] },
      changed: true,
    });
    expect(current()).toEqual({ loginHint: "example.com" });
    const patch = calls.find((c) => c.method === "PATCH");
    expect(patch?.url).toBe(
      `${PROJECT}:iapSettings?updateMask=${encodeURIComponent(OAUTH_SETTINGS_MASK)}`,
    );
    expect(patch?.body).toEqual({ name: "projects/123", accessSettings: { oauthSettings: {} } });
  });

  it("leaves a client it was not told to remove, secret included", async () => {
    const { deps, calls, current } = fakeIap(byHand());
    const r = await removeOAuthClient(deps, PROJECT, CLIENT);
    expect(r.changed).toBe(false);
    expect(r.after).toEqual({ clientId: OTHER, programmaticClients: [OTHER] });
    expect(current()).toEqual(byHand());
    expect(calls.some((c) => c.method === "PATCH")).toBe(false);
  });

  it("only reads when nothing was removed in Caelo", async () => {
    const { deps, calls, current } = fakeIap(configured());
    const r = await removeOAuthClient(deps, PROJECT, null);
    expect(r.changed).toBe(false);
    expect(current()).toEqual(configured());
    expect(calls.map((c) => c.method)).toEqual(["GET"]);
  });

  it("drops the removed client from the programmatic clients beside another browser client", async () => {
    const { deps, calls, current } = fakeIap({ ...byHand(), programmaticClients: [OTHER, CLIENT] });
    const r = await removeOAuthClient(deps, PROJECT, CLIENT);
    expect(r.after).toEqual({ clientId: OTHER, programmaticClients: [OTHER] });
    // The other browser client keeps its secret: its leaves are not in the mask.
    expect(current()).toEqual(byHand());
    const patch = calls.find((c) => c.method === "PATCH");
    expect(patch?.url).toBe(
      `${PROJECT}:iapSettings?updateMask=${encodeURIComponent("iapSettings.accessSettings.oauthSettings.programmaticClients")}`,
    );
    expect(patch?.body).toEqual({
      name: "projects/123",
      accessSettings: { oauthSettings: { programmaticClients: [OTHER] } },
    });
  });

  it("removes the browser client and keeps another programmatic client", async () => {
    const { deps, current } = fakeIap({ ...configured(), programmaticClients: [CLIENT, OTHER] });
    const r = await removeOAuthClient(deps, PROJECT, CLIENT);
    expect(r.after).toEqual({ clientId: null, programmaticClients: [OTHER] });
    expect(current()).toEqual({ programmaticClients: [OTHER] });
  });
});

describe("runSync — oauthSettings step", () => {
  const config: SyncJobConfig = {
    iapWebPath: "cloud_run-europe-west1/services/adm",
    mcpServiceAccount: "caelo-mcp@p.iam.gserviceaccount.com",
    staticMembers: "user:owner@x.com",
    databaseHost: "10.0.0.3",
    mcpSigners: "",
    iapServiceAccounts: "",
    oauthClientSecret: "projects/p/secrets/caelo-production-operator-oauth-client",
  };
  const file = async () => ({ client_id: CLIENT, client_secret: SECRET });

  it("sets the client on the PROJECT's IAP settings, as Google documents for Cloud Run IAP", async () => {
    const { deps, calls, current, currentService } = fakeIap(undefined);
    const logs: LogEntry[] = [];
    const r = await runSync(config, {
      google: deps,
      oauthProbe: OAUTH_OK,
      readEmails: async () => [],
      readOAuthClient: CONFIGURED,
      removalApplied: NO_REMOVAL,
      readOAuthClientFile: file,
      log: (e) => logs.push(e),
    });
    expect(logs.filter((l) => l.severity === "ERROR")).toEqual([]);
    expect(r.ok).toBe(true);
    expect(current()).toEqual(configured());
    expect(currentService()).toBeUndefined();
    const patches = calls.filter((c) => c.method === "PATCH");
    expect(patches.map((c) => c.url)).toEqual([
      `${PROJECT}:iapSettings?updateMask=${encodeURIComponent(OAUTH_SETTINGS_MASK)}`,
    ]);
    // The service resource is only read, to find a client of its own.
    expect(calls.filter((c) => c.url.startsWith(`${SERVICE}:iapSettings`))).toEqual([
      { method: "GET", url: `${SERVICE}:iapSettings`, body: undefined },
    ]);
  });

  it("clears a client set on the admin's resource itself, which would override the project's", async () => {
    const { deps, current, currentService } = fakeIap(undefined, {
      service: { ...byHand(), loginHint: "example.com" },
    });
    const logs: LogEntry[] = [];
    const r = await runSync(config, {
      google: deps,
      oauthProbe: OAUTH_OK,
      readEmails: async () => [],
      readOAuthClient: CONFIGURED,
      removalApplied: NO_REMOVAL,
      readOAuthClientFile: file,
      log: (e) => logs.push(e),
    });
    expect(r.ok).toBe(true);
    expect(current()).toEqual(configured());
    expect(currentService()).toEqual({ loginHint: "example.com" });
    expect(r.resourceOAuthOverride?.before.clientId).toBe(OTHER);
    expect(r.unmanagedSignInClientId).toBeNull();
    expect(logs).toContainEqual(
      expect.objectContaining({
        severity: "WARNING",
        clientId: OTHER,
        message: expect.stringContaining("would override it"),
      }),
    );
  });

  it("replaces an old client with the configured one and logs the removal", async () => {
    const { deps, current } = fakeIap({ clientId: OTHER, programmaticClients: [OTHER] });
    const logs: LogEntry[] = [];
    const r = await runSync(config, {
      google: deps,
      oauthProbe: OAUTH_OK,
      readEmails: async () => [],
      readOAuthClient: CONFIGURED,
      removalApplied: NO_REMOVAL,
      readOAuthClientFile: file,
      log: (e) => logs.push(e),
    });
    expect(r.ok).toBe(true);
    expect(current()).toEqual(configured());
    expect(r.oauthSettings?.after).toEqual({ clientId: CLIENT, programmaticClients: [CLIENT] });
    expect(logs).toContainEqual(expect.objectContaining({ severity: "WARNING", clientId: OTHER }));
    // The secret never reaches the log.
    expect(JSON.stringify(logs)).not.toContain(SECRET);
  });

  it("takes out the client removed in Caelo, on the project and the resource, without reading the secret", async () => {
    const { deps, current, currentService } = fakeIap(configured(), { service: configured() });
    let fileReads = 0;
    const logs: LogEntry[] = [];
    const applied: unknown[] = [];
    const r = await runSync(config, {
      google: deps,
      oauthProbe: OAUTH_OK,
      readEmails: async () => [],
      readOAuthClient: REMOVED,
      removalApplied: async (removed) => {
        // Only once IAP is free of the client on both levels.
        expect(current()).toEqual({});
        expect(currentService()).toEqual({});
        applied.push(removed);
      },
      readOAuthClientFile: async () => {
        fileReads += 1;
        return {};
      },
      log: (e) => logs.push(e),
    });
    expect(r.ok).toBe(true);
    expect(current()).toEqual({});
    expect(currentService()).toEqual({});
    expect(fileReads).toBe(0);
    expect(r.unmanagedSignInClientId).toBeNull();
    // The record of this removal goes, so the same client set in Google
    // later is one Caelo does not know.
    expect(applied).toEqual([REMOVAL]);
    expect(logs).toContainEqual(
      expect.objectContaining({
        severity: "WARNING",
        clientId: CLIENT,
        message: expect.stringContaining("removed under Settings → Google sign-in"),
      }),
    );
  });

  it("leaves a client set in Google directly alone when none is configured, and reports it", async () => {
    // The lockout this guards against: an Owner outside the organisation set
    // the client by hand to get in at all, and the hourly run cleared it.
    const { deps, calls, current } = fakeIap(byHand());
    const logs: LogEntry[] = [];
    const r = await runSync(config, {
      google: deps,
      oauthProbe: OAUTH_OK,
      readEmails: async () => [],
      readOAuthClient: NO_CLIENT,
      removalApplied: NO_REMOVAL,
      readOAuthClientFile: file,
      log: (e) => logs.push(e),
    });
    expect(current()).toEqual(byHand());
    expect(calls.some((c) => c.method === "PATCH")).toBe(false);
    expect(r.outcome).toBe("succeeded");
    expect(r.unmanagedSignInClientId).toBe(OTHER);
    expect(logs.filter((l) => l.severity === "ERROR")).toEqual([]);
    expect(logs).toContainEqual(
      expect.objectContaining({
        severity: "WARNING",
        clientId: OTHER,
        message: expect.stringContaining("Settings → Google sign-in"),
      }),
    );
  });

  it("leaves it alone too when another client was removed in Caelo, whose removal is done", async () => {
    const { deps, calls, current } = fakeIap(byHand());
    const applied: unknown[] = [];
    const r = await runSync(config, {
      google: deps,
      oauthProbe: OAUTH_OK,
      readEmails: async () => [],
      readOAuthClient: REMOVED,
      removalApplied: async (removed) => {
        applied.push(removed);
      },
      readOAuthClientFile: file,
      log: () => {},
    });
    expect(current()).toEqual(byHand());
    expect(calls.some((c) => c.method === "PATCH")).toBe(false);
    expect(r.unmanagedSignInClientId).toBe(OTHER);
    expect(applied).toEqual([REMOVAL]);
  });

  it("keeps the record of a removal while IAP could not be updated, and fails the run", async () => {
    const { deps, current } = fakeIap(configured(), { failPatch: true });
    const applied: unknown[] = [];
    const r = await runSync(config, {
      google: deps,
      oauthProbe: OAUTH_OK,
      readEmails: async () => [],
      readOAuthClient: REMOVED,
      removalApplied: async (removed) => {
        applied.push(removed);
      },
      readOAuthClientFile: file,
      log: () => {},
    });
    expect(r.ok).toBe(false);
    expect(current()).toEqual(configured());
    expect(applied).toEqual([]);
  });

  it("fails the run when the applied removal cannot be recorded, after IAP was updated", async () => {
    const { deps, current } = fakeIap(configured());
    const logs: LogEntry[] = [];
    const r = await runSync(config, {
      google: deps,
      oauthProbe: OAUTH_OK,
      readEmails: async () => [],
      readOAuthClient: REMOVED,
      removalApplied: async () => {
        throw new Error("permission denied for table operator_oauth_removed_client");
      },
      readOAuthClientFile: file,
      log: (e) => logs.push(e),
    });
    expect(current()).toEqual({});
    expect(r.ok).toBe(false);
    expect(
      logs.some((l) => l.severity === "ERROR" && l.message.includes("record of its removal")),
    ).toBe(true);
  });

  it("names a client left among the programmatic clients, which it used to remove", async () => {
    const { deps, calls } = fakeIap({ programmaticClients: [OTHER] });
    const logs: LogEntry[] = [];
    const r = await runSync(config, {
      google: deps,
      oauthProbe: OAUTH_OK,
      readEmails: async () => [],
      readOAuthClient: NO_CLIENT,
      removalApplied: NO_REMOVAL,
      readOAuthClientFile: file,
      log: (e) => logs.push(e),
    });
    expect(calls.some((c) => c.method === "PATCH")).toBe(false);
    // Nobody signs in with it, so it is not the page's "set in Google directly" client.
    expect(r.unmanagedSignInClientId).toBeNull();
    expect(logs).toContainEqual(
      expect.objectContaining({
        severity: "WARNING",
        clientId: OTHER,
        message: expect.stringContaining("programmatic access"),
      }),
    );
  });

  it("reports the client on the admin's resource when both levels hold one: IAP uses that one", async () => {
    const { deps, calls, currentService } = fakeIap(byHand(), { service: configured() });
    const r = await runSync(config, {
      google: deps,
      oauthProbe: OAUTH_OK,
      readEmails: async () => [],
      readOAuthClient: NO_CLIENT,
      removalApplied: NO_REMOVAL,
      readOAuthClientFile: file,
      log: () => {},
    });
    expect(currentService()).toEqual(configured());
    expect(calls.some((c) => c.method === "PATCH")).toBe(false);
    expect(r.unmanagedSignInClientId).toBe(CLIENT);
  });

  it("reports nothing unmanaged on an install without any client", async () => {
    const { deps, calls } = fakeIap(undefined);
    const r = await runSync(config, {
      google: deps,
      oauthProbe: OAUTH_OK,
      readEmails: async () => [],
      readOAuthClient: NO_CLIENT,
      removalApplied: NO_REMOVAL,
      readOAuthClientFile: file,
      log: () => {},
    });
    expect(r.outcome).toBe("succeeded");
    expect(r.unmanagedSignInClientId).toBeNull();
    expect(calls.some((c) => c.method === "PATCH")).toBe(false);
  });

  it("leaves the settings alone and fails when the configured client cannot be read", async () => {
    const { deps, calls, current } = fakeIap(configured());
    const logs: LogEntry[] = [];
    const r = await runSync(config, {
      google: deps,
      oauthProbe: OAUTH_OK,
      readEmails: async () => [],
      readOAuthClient: async () => {
        throw new Error("permission denied for table operator_oauth_client");
      },
      removalApplied: NO_REMOVAL,
      readOAuthClientFile: file,
      log: (e) => logs.push(e),
    });
    expect(r.ok).toBe(false);
    expect(current()).toEqual(configured());
    expect(calls.some((c) => c.url.includes(":iapSettings"))).toBe(false);
    expect(logs.some((l) => l.severity === "ERROR" && l.message.includes("left unchanged"))).toBe(
      true,
    );
  });

  it("refuses when Secret Manager holds another client than the recorded one", async () => {
    const { deps, calls } = fakeIap(undefined);
    const logs: LogEntry[] = [];
    const r = await runSync(config, {
      google: deps,
      oauthProbe: OAUTH_OK,
      readEmails: async () => [],
      readOAuthClient: CONFIGURED,
      removalApplied: NO_REMOVAL,
      readOAuthClientFile: async () => ({}),
      log: (e) => logs.push(e),
    });
    expect(r.ok).toBe(false);
    expect(calls.some((c) => c.url.includes(":iapSettings"))).toBe(false);
    expect(logs.some((l) => l.message.includes("save the client again"))).toBe(true);
  });

  it("#967: never hands IAP a client that lacks IAP's redirect URI, and reports the fix", async () => {
    const { deps, calls, current } = fakeIap({ clientId: OTHER, programmaticClients: [OTHER] });
    const logs: LogEntry[] = [];
    const r = await runSync(config, {
      google: deps,
      oauthProbe: {
        fetch: recordedGoogleOAuthFetch({
          exists: () => true,
          registered: (id, uri) => uri !== iapRedirectUri(id),
          secretValid: () => true,
        }),
      },
      readEmails: async () => [],
      readOAuthClient: CONFIGURED,
      removalApplied: NO_REMOVAL,
      readOAuthClientFile: file,
      log: (e) => logs.push(e),
    });
    expect(r.outcome).toBe("failed");
    expect(current()).toEqual({ clientId: OTHER, programmaticClients: [OTHER] });
    expect(calls.some((c) => c.method === "PATCH")).toBe(false);
    expect(r.signInClientProblem).toContain(iapRedirectUri(CLIENT));
    expect(r.signInClientProblem).toContain("Add URI");
    expect(logs.some((l) => l.severity === "ERROR" && l.message.includes("left unchanged"))).toBe(
      true,
    );
  });

  it("fails the run when IAP refuses the update", async () => {
    const { deps } = fakeIap(undefined, { failPatch: true });
    const r = await runSync(config, {
      google: deps,
      oauthProbe: OAUTH_OK,
      readEmails: async () => [],
      readOAuthClient: CONFIGURED,
      removalApplied: NO_REMOVAL,
      readOAuthClientFile: file,
      log: () => {},
    });
    expect(r.ok).toBe(false);
    expect(r.oauthSettings).toBeUndefined();
    // The resource's own settings are left alone while the project is wrong.
    expect(r.resourceOAuthOverride).toBeUndefined();
  });
});
