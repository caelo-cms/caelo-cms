// SPDX-License-Identifier: MPL-2.0

/**
 * #1827 — `cms-provision google-sign-in` and the installer's Owner sign-in
 * step: an Owner outside the project's Google organisation gets the
 * install's own sign-in client set up from a terminal, through the admin's
 * internal endpoint, and the client secret travels to the admin only.
 */

import { describe, expect, it } from "bun:test";
import type { GcloudResult } from "./gcloud.js";
import {
  adminHostProblem,
  builtInSignIn,
  checkLineText,
  GOOGLE_SIGN_IN_SCOPE,
  googleSignInTarget,
  iapRedirectUri,
  ownerSignInStep,
  runGoogleSignInSetup,
  type SignInPrompts,
  setupOutcomeLines,
} from "./google-sign-in.js";

const ok = (stdout = ""): GcloudResult => ({ ok: true, stdout, stderr: "", exitCode: 0 });
const fail = (stderr: string): GcloudResult => ({ ok: false, stdout: "", stderr, exitCode: 1 });
const target = { provider: "gcp" as const, projectId: "proj-123", domain: "example.com" };
const ADMIN = "https://admin.example.com";
const CLIENT = "123456789012-abc123def456.apps.googleusercontent.com";
const OTHER = "999-zzz.apps.googleusercontent.com";
const SECRET = "GOCSPX-not-a-real-secret-0123";

function fakeGcloud(
  overrides: Record<string, GcloudResult> = {},
): (args: string[]) => Promise<GcloudResult> {
  const answers: Record<string, GcloudResult> = {
    "auth list": ok("operator@gmail.com\n"),
    "secrets versions access": ok("s".repeat(40)),
    "auth print-access-token": ok("ya29.operator\n"),
    "services enable iamcredentials.googleapis.com": ok(),
    // The project's load balancer serves the admin host with an active certificate.
    "compute ssl-certificates list": ok(
      JSON.stringify([
        {
          name: "caelo-production-admin-cert",
          managed: { status: "ACTIVE", domainStatus: { "admin.example.com": "ACTIVE" } },
        },
      ]),
    ),
    ...overrides,
  };
  return async (args) => {
    const key = Object.keys(answers).find((k) => args.join(" ").startsWith(k));
    return (key && answers[key]) || fail(`unexpected gcloud ${args.join(" ")}`);
  };
}

const AVAILABLE = {
  status: "available",
  projectId: "proj-123",
  adminUrl: ADMIN,
  brokerRedirectUri: "https://mcp.example.com/api/mcp/oauth/google-callback",
  createClientUrl: "https://console.cloud.google.com/auth/clients/create?project=proj-123",
  clientsUrl: "https://console.cloud.google.com/auth/clients?project=proj-123",
  audienceUrl: "https://console.cloud.google.com/auth/audience?project=proj-123",
  organisationDomains: "none",
};

interface AdminCall {
  readonly url: string;
  readonly headers: Record<string, string>;
  readonly body: { action: string } & Record<string, unknown>;
}

/** The admin's endpoint: `answers` by action, in the order the calls come in. */
function fakeAdmin(answers: { describe?: unknown; check?: unknown[]; set?: unknown }) {
  const calls: AdminCall[] = [];
  const checks = [...(answers.check ?? [])];
  const doFetch = (async (input: RequestInfo | URL, init?: RequestInit) => {
    const url = String(input);
    if (url.startsWith("https://iamcredentials.googleapis.com/")) {
      return Response.json({ signedJwt: "iap.jwt.signed" });
    }
    const body = JSON.parse(String(init?.body)) as AdminCall["body"];
    calls.push({ url, headers: Object.fromEntries(new Headers(init?.headers).entries()), body });
    if (body.action === "describe") {
      return Response.json(
        answers.describe ?? {
          ok: true,
          availability: AVAILABLE,
          client: null,
          unmanagedClient: null,
        },
      );
    }
    if (body.action === "check")
      return Response.json(checks.shift() ?? { ok: true, passed: true, checks: [] });
    return Response.json(answers.set ?? { ok: true, stored: true, checks: [], allOk: true });
  }) as typeof fetch;
  return { doFetch, calls };
}

/** Scripted answers, in order; the test fails when the flow asks more than it was given. */
function scripted(answers: {
  confirm?: (boolean | null)[];
  ask?: (string | null)[];
  secret?: (string | null)[];
}) {
  const said: string[] = [];
  const asked: { message: string; initial?: string }[] = [];
  const confirms = [...(answers.confirm ?? [])];
  const asks = [...(answers.ask ?? [])];
  const secrets = [...(answers.secret ?? [])];
  const next = <T>(queue: T[], what: string): T => {
    if (queue.length === 0) throw new Error(`the flow asked for another ${what}`);
    return queue.shift() as T;
  };
  const prompts: SignInPrompts = {
    say: (lines) => {
      said.push(...lines);
    },
    ask: async (message, opts) => {
      asked.push({ message, ...(opts.initial !== undefined ? { initial: opts.initial } : {}) });
      const value = next(asks, "line of text");
      if (value !== null && opts.validate(value))
        throw new Error(`the script typed an invalid ${message}`);
      return value;
    },
    askSecret: async (_message, validate) => {
      const value = next(secrets, "secret");
      if (value !== null && validate(value)) throw new Error("the script typed an invalid secret");
      return value;
    },
    confirm: async () => next(confirms, "confirmation"),
  };
  return { prompts, said, asked };
}

describe("builtInSignIn", () => {
  it("lets in the organisation's accounts only", () => {
    expect(builtInSignIn("owner@example.com", "example.com")).toBe("passes");
    expect(builtInSignIn("Owner@Example.COM", " example.com ")).toBe("passes");
    expect(builtInSignIn("owner@gmail.com", "example.com")).toBe("refused");
    expect(builtInSignIn("owner@other.com", "example.com,second.example")).toBe("refused");
    expect(builtInSignIn("owner@second.example", "example.com,second.example")).toBe("passes");
  });

  it("lets in nobody when the project belongs to no organisation", () => {
    expect(builtInSignIn("owner@example.com", "none")).toBe("refused");
  });

  it("does not guess when the organisation could not be read", () => {
    expect(builtInSignIn("owner@example.com", undefined)).toBe("unknown");
    expect(builtInSignIn("owner@example.com", "")).toBe("unknown");
  });

  it("knows a public mail address is refused also when the organisation could not be read", () => {
    expect(builtInSignIn("owner@gmail.com", undefined)).toBe("refused");
  });
});

describe("googleSignInTarget", () => {
  const base = {
    installId: "abc",
    domain: "example.com",
    projectId: "proj-123",
    region: "europe-west1",
  };

  it("names the admin of a Google Cloud install", () => {
    expect(googleSignInTarget({ ...base, provider: "gcp" })).toEqual({
      ok: true,
      value: { provider: "gcp", projectId: "proj-123", domain: "example.com" },
    });
    expect(googleSignInTarget({ ...base, provider: "gcp-firebase" })).toEqual({
      ok: true,
      value: { provider: "gcp-firebase", projectId: "proj-123", region: "europe-west1" },
    });
  });

  it("says why it does not apply elsewhere, and what is missing", () => {
    const selfHosted = googleSignInTarget({ ...base, provider: "self-hosted" });
    expect(selfHosted.ok).toBe(false);
    expect(!selfHosted.ok && selfHosted.error).toContain("Google IAP");
    const noRegion = googleSignInTarget({ ...base, provider: "gcp-firebase", region: null });
    expect(!noRegion.ok && noRegion.error).toContain("region");
  });
});

describe("runGoogleSignInSetup", () => {
  it("walks from the console steps to the switch, sending the secret to the admin only", async () => {
    const { doFetch, calls } = fakeAdmin({});
    const { prompts, said } = scripted({
      confirm: [true, true],
      ask: [CLIENT],
      secret: [SECRET],
    });
    const outcome = await runGoogleSignInSetup(target, prompts, {
      run: fakeGcloud(),
      fetch: doFetch,
    });
    expect(outcome).toEqual({ kind: "done", clientId: CLIENT, allOk: true });

    expect(calls.map((c) => c.body.action)).toEqual(["describe", "check", "set"]);
    for (const c of calls) {
      expect(c.url).toBe(`${ADMIN}/api/internal/google-sign-in`);
      expect(c.headers.authorization).toBe("Bearer iap.jwt.signed");
      const [message] = (c.headers["x-caelo-internal-token"] ?? "").split(".");
      expect(Buffer.from(message ?? "", "base64url").toString()).toEndWith(
        `:${GOOGLE_SIGN_IN_SCOPE}`,
      );
    }
    expect(calls[1]?.body).toEqual({
      action: "check",
      clientId: CLIENT,
      clientSecret: SECRET,
      consentConfirmed: true,
    });
    expect(calls[2]?.body).toEqual({
      action: "set",
      clientId: CLIENT,
      clientSecret: SECRET,
      consentConfirmed: true,
      reLoginConfirmed: true,
      requestedBy: "operator@gmail.com",
    });

    const text = said.join("\n");
    expect(text).toContain(AVAILABLE.audienceUrl);
    expect(text).toContain(AVAILABLE.createClientUrl);
    expect(text).toContain(AVAILABLE.brokerRedirectUri);
    expect(text).toContain(iapRedirectUri(CLIENT));
    expect(text).toContain("Every user signs in to the admin once more");
    expect(text).not.toContain(SECRET);
  });

  it("checks again after a fix, and stores nothing while the client is incomplete", async () => {
    const missing = {
      ok: true,
      passed: false,
      error: "The client is missing a redirect URI.",
      nextStep: "Add URI 2 and save.",
      checks: [
        {
          id: "redirect-uri-iap",
          label: "Redirect URI 2",
          ok: false,
          detail: "redirect_uri_mismatch",
          nextStep: "Add URI",
        },
      ],
    };
    const { doFetch, calls } = fakeAdmin({
      check: [missing, { ok: true, passed: true, checks: [] }],
    });
    const { prompts, said } = scripted({
      // consent, "check the same client again", switch
      confirm: [true, true, true],
      ask: [CLIENT],
      secret: [SECRET],
    });
    const outcome = await runGoogleSignInSetup(target, prompts, {
      run: fakeGcloud(),
      fetch: doFetch,
    });
    expect(outcome.kind).toBe("done");
    expect(calls.map((c) => c.body.action)).toEqual(["describe", "check", "check", "set"]);
    expect(said.join("\n")).toContain("Nothing was stored and Google IAP was not touched.");
    expect(said.join("\n")).toContain("FAILED  Redirect URI 2: redirect_uri_mismatch");
  });

  it("asks for the client again when the operator says the typed one was wrong", async () => {
    const wrong = {
      ok: true,
      passed: false,
      error: "Google refused the client secret.",
      checks: [],
    };
    const { doFetch, calls } = fakeAdmin({
      check: [wrong, { ok: true, passed: true, checks: [] }],
    });
    const { prompts } = scripted({
      confirm: [true, false, true],
      ask: [CLIENT, CLIENT],
      secret: ["GOCSPX-a-mistyped-secret-000", SECRET],
    });
    const outcome = await runGoogleSignInSetup(target, prompts, {
      run: fakeGcloud(),
      fetch: doFetch,
    });
    expect(outcome.kind).toBe("done");
    expect(calls[2]?.body.clientSecret).toBe(SECRET);
    expect(calls[3]?.body.clientSecret).toBe(SECRET);
  });

  it("offers the client Google already uses, set in Google directly", async () => {
    const { doFetch } = fakeAdmin({
      describe: {
        ok: true,
        availability: AVAILABLE,
        client: null,
        unmanagedClient: { clientId: OTHER, seenAt: "2026-11-30T10:17:04.000Z" },
      },
    });
    const { prompts, said, asked } = scripted({
      confirm: [true, true],
      ask: [OTHER],
      secret: [SECRET],
    });
    const outcome = await runGoogleSignInSetup(target, prompts, {
      run: fakeGcloud(),
      fetch: doFetch,
    });
    expect(outcome).toEqual({ kind: "done", clientId: OTHER, allOk: true });
    expect(asked[0]).toEqual({ message: "Client ID", initial: OTHER });
    expect(said.join("\n")).toContain("set in Google directly");
  });

  it("asks before replacing a client that is set up, and stops on no", async () => {
    const { doFetch, calls } = fakeAdmin({
      describe: {
        ok: true,
        availability: AVAILABLE,
        client: { clientId: CLIENT, configuredAt: "2026-11-01T09:00:00.000Z" },
        unmanagedClient: null,
      },
    });
    const { prompts } = scripted({ confirm: [false] });
    const outcome = await runGoogleSignInSetup(target, prompts, {
      run: fakeGcloud(),
      fetch: doFetch,
    });
    expect(outcome).toEqual({ kind: "cancelled" });
    expect(calls.map((c) => c.body.action)).toEqual(["describe"]);
  });

  it("changes nothing when the operator declines the switch or cancels a prompt", async () => {
    for (const script of [
      { confirm: [true, false], ask: [CLIENT], secret: [SECRET] },
      { confirm: [true], ask: [null] },
      { confirm: [true], ask: [CLIENT], secret: [null] },
      { confirm: [null] },
    ]) {
      const { doFetch, calls } = fakeAdmin({});
      const { prompts } = scripted(script);
      const outcome = await runGoogleSignInSetup(target, prompts, {
        run: fakeGcloud(),
        fetch: doFetch,
      });
      expect(outcome).toEqual({ kind: "cancelled" });
      expect(calls.some((c) => c.body.action === "set")).toBe(false);
    }
  });

  it("stops before asking for anything when the consent screen is not published", async () => {
    const { doFetch, calls } = fakeAdmin({});
    const { prompts } = scripted({ confirm: [false] });
    const outcome = await runGoogleSignInSetup(target, prompts, {
      run: fakeGcloud(),
      fetch: doFetch,
    });
    expect(outcome.kind).toBe("failed");
    expect(outcome.kind === "failed" && outcome.error).toContain(AVAILABLE.audienceUrl);
    expect(calls.map((c) => c.body.action)).toEqual(["describe"]);
  });

  it("reports the step that failed when the admin could not store the client", async () => {
    const { doFetch } = fakeAdmin({
      set: {
        ok: true,
        stored: false,
        step: "secret",
        error: "the client could not be stored in Secret Manager: HTTP 403",
        nextStep: "Run `cms-provision upgrade`, then save again.",
        checks: [],
      },
    });
    const { prompts } = scripted({ confirm: [true, true], ask: [CLIENT], secret: [SECRET] });
    const outcome = await runGoogleSignInSetup(target, prompts, {
      run: fakeGcloud(),
      fetch: doFetch,
    });
    expect(outcome).toEqual({
      kind: "failed",
      error:
        "the client could not be stored in Secret Manager: HTTP 403 Run `cms-provision upgrade`, then save again.",
    });
  });

  it("says so when the install has no Google IAP, or is not prepared", async () => {
    const notAvailable = fakeAdmin({
      describe: {
        ok: true,
        availability: {
          status: "not-available",
          reason: "People sign in with their Caelo password.",
        },
      },
    });
    expect(
      await runGoogleSignInSetup(target, scripted({}).prompts, {
        run: fakeGcloud(),
        fetch: notAvailable.doFetch,
      }),
    ).toEqual({ kind: "not-available", reason: "People sign in with their Caelo password." });
    const needsUpgrade = fakeAdmin({
      describe: {
        ok: true,
        availability: {
          status: "needs-upgrade",
          missing: ["CAELO_ADMIN_URL"],
          nextStep: "Run `cms-provision upgrade`.",
        },
      },
    });
    expect(
      await runGoogleSignInSetup(target, scripted({}).prompts, {
        run: fakeGcloud(),
        fetch: needsUpgrade.doFetch,
      }),
    ).toEqual({ kind: "failed", error: "Run `cms-provision upgrade`." });
  });

  it("names the upgrade when the admin is older than the endpoint", async () => {
    const doFetch = (async (input: RequestInfo | URL) =>
      String(input).startsWith("https://iamcredentials.googleapis.com/")
        ? Response.json({ signedJwt: "iap.jwt.signed" })
        : new Response("Not found", { status: 404 })) as typeof fetch;
    const outcome = await runGoogleSignInSetup(target, scripted({}).prompts, {
      run: fakeGcloud(),
      fetch: doFetch,
    });
    expect(outcome.kind === "failed" && outcome.error).toContain("#1827");
    expect(outcome.kind === "failed" && outcome.error).toContain("cms-provision upgrade");
  });

  it("refuses to switch without an active gcloud account to name in the audit row", async () => {
    const { doFetch, calls } = fakeAdmin({});
    const { prompts } = scripted({ confirm: [true, true], ask: [CLIENT], secret: [SECRET] });
    const outcome = await runGoogleSignInSetup(target, prompts, {
      run: fakeGcloud({ "auth list": ok("") }),
      fetch: doFetch,
    });
    expect(outcome.kind === "failed" && outcome.error).toContain("gcloud auth login");
    expect(calls.some((c) => c.body.action === "set")).toBe(false);
  });
});

describe("where the request goes", () => {
  it("is not sent to a host the project's load balancer holds no certificate for", async () => {
    // install.json names the domain, and a `--project` run reads that file
    // from a bucket the update job can write to.
    const elsewhere = { provider: "gcp" as const, projectId: "proj-123", domain: "evil.example" };
    const { doFetch, calls } = fakeAdmin({});
    expect(await adminHostProblem(elsewhere, { run: fakeGcloud() })).toContain(
      "admin.evil.example is not a host the load balancer of proj-123",
    );
    const outcome = await runGoogleSignInSetup(elsewhere, scripted({}).prompts, {
      run: fakeGcloud(),
      fetch: doFetch,
    });
    expect(outcome.kind === "failed" && outcome.error).toContain("it was not sent");
    expect(calls).toEqual([]);
  });

  it("is not sent while the certificate is not active, or cannot be read", async () => {
    const pending = fakeGcloud({
      "compute ssl-certificates list": ok(
        JSON.stringify([
          {
            managed: {
              status: "PROVISIONING",
              domainStatus: { "admin.example.com": "PROVISIONING" },
            },
          },
        ]),
      ),
    });
    expect(await adminHostProblem(target, { run: pending })).toContain("admin.example.com");
    const denied = fakeGcloud({ "compute ssl-certificates list": fail("PERMISSION_DENIED") });
    expect(await adminHostProblem(target, { run: denied })).toContain("PERMISSION_DENIED");
  });

  it("needs no certificate on gcp-firebase, where the address is read from the service", async () => {
    const firebase = {
      provider: "gcp-firebase" as const,
      projectId: "proj-123",
      region: "europe-west1",
    };
    expect(await adminHostProblem(firebase, { run: fakeGcloud() })).toBeNull();
  });
});

describe("ownerSignInStep", () => {
  const org = (domain: string) => async () => ({ ok: true as const, domain });

  it("says nothing when the Owner's account is in the organisation", async () => {
    const { doFetch, calls } = fakeAdmin({});
    const lines = await ownerSignInStep(
      { target, ownerEmail: "owner@example.com", prompts: null },
      { run: fakeGcloud(), fetch: doFetch, readOrgDomain: org("example.com") },
    );
    expect(lines).toEqual([]);
    expect(calls).toEqual([]);
  });

  it("names the command when the Owner is outside the organisation and the run may not ask", async () => {
    const { doFetch } = fakeAdmin({});
    const lines = await ownerSignInStep(
      { target, ownerEmail: "owner@gmail.com", prompts: null },
      { run: fakeGcloud(), fetch: doFetch, readOrgDomain: org("example.com") },
    );
    expect(lines.join("\n")).toContain(
      "owner@gmail.com is outside this project's Google organisation (example.com)",
    );
    expect(lines.join("\n")).toContain("google-sign-in --project proj-123");
  });

  it("explains a project in no organisation", async () => {
    const { doFetch } = fakeAdmin({});
    const lines = await ownerSignInStep(
      { target, ownerEmail: "owner@example.com", prompts: null },
      { run: fakeGcloud(), fetch: doFetch, readOrgDomain: org("none") },
    );
    expect(lines[0]).toContain("belongs to no organisation");
  });

  it("says nothing when the sign-in client is set up already", async () => {
    const { doFetch } = fakeAdmin({
      describe: {
        ok: true,
        availability: AVAILABLE,
        client: { clientId: CLIENT, configuredAt: "2026-11-01T09:00:00.000Z" },
        unmanagedClient: null,
      },
    });
    const lines = await ownerSignInStep(
      { target, ownerEmail: "owner@gmail.com", prompts: scripted({}).prompts },
      { run: fakeGcloud(), fetch: doFetch, readOrgDomain: org("example.com") },
    );
    expect(lines).toEqual([]);
  });

  it("runs the setup in the operator's terminal and reports the Owner can sign in", async () => {
    const { doFetch, calls } = fakeAdmin({});
    const { prompts } = scripted({
      // set it up now, consent, switch
      confirm: [true, true, true],
      ask: [CLIENT],
      secret: [SECRET],
    });
    const lines = await ownerSignInStep(
      { target, ownerEmail: "owner@gmail.com", prompts },
      { run: fakeGcloud(), fetch: doFetch, readOrgDomain: org("none") },
    );
    expect(lines).toEqual([
      `Google sign-in is set up (client ${CLIENT}): owner@gmail.com can sign in.`,
    ]);
    expect(calls.at(-1)?.body.action).toBe("set");
  });

  it("leaves the command behind when the operator postpones the setup", async () => {
    const { doFetch, calls } = fakeAdmin({});
    const { prompts } = scripted({ confirm: [false] });
    const lines = await ownerSignInStep(
      { target, ownerEmail: "owner@gmail.com", prompts },
      { run: fakeGcloud(), fetch: doFetch, readOrgDomain: org("none") },
    );
    expect(lines.join("\n")).toContain("google-sign-in --project proj-123");
    expect(calls.map((c) => c.body.action)).toEqual(["describe"]);
  });

  it("does not guess when the organisation or the admin cannot be read", async () => {
    const { doFetch } = fakeAdmin({});
    const unknown = await ownerSignInStep(
      { target, ownerEmail: "owner@example.com", prompts: null },
      {
        run: fakeGcloud(),
        fetch: doFetch,
        readOrgDomain: async () => ({
          ok: false as const,
          error: "needs the Organization Viewer role",
        }),
      },
    );
    expect(unknown.join("\n")).toContain("needs the Organization Viewer role");
    expect(unknown.join("\n")).toContain("google-sign-in --project proj-123");

    const unreachable = await ownerSignInStep(
      { target, ownerEmail: "owner@gmail.com", prompts: null },
      {
        run: fakeGcloud({ "secrets versions access": fail("PERMISSION_DENIED") }),
        fetch: doFetch,
        readOrgDomain: org("none"),
      },
    );
    expect(unreachable.join("\n")).toContain("PERMISSION_DENIED");
    expect(unreachable.join("\n")).toContain("google-sign-in --project proj-123");
  });

  const denied = async () => ({ ok: false as const, error: "needs the Organization Viewer role" });

  it("stays quiet with an unreadable organisation once a client is set up", async () => {
    const { doFetch } = fakeAdmin({
      describe: {
        ok: true,
        availability: AVAILABLE,
        client: { clientId: CLIENT, configuredAt: "2026-11-01T09:00:00.000Z" },
        unmanagedClient: null,
      },
    });
    const lines = await ownerSignInStep(
      { target, ownerEmail: "owner@example.com", prompts: null },
      { run: fakeGcloud(), fetch: doFetch, readOrgDomain: denied },
    );
    expect(lines).toEqual([]);
  });

  it("helps a public mail Owner although the organisation is unreadable", async () => {
    const { doFetch } = fakeAdmin({});
    const lines = await ownerSignInStep(
      { target, ownerEmail: "owner@gmail.com", prompts: null },
      { run: fakeGcloud(), fetch: doFetch, readOrgDomain: denied },
    );
    expect(lines[0]).toContain("belongs to a public mail service");
    expect(lines.join("\n")).toContain("Before you open the setup link");
  });

  it("never throws: a network error ends in lines, so the installer still shows its summary", async () => {
    const down = (async () => {
      throw new TypeError("fetch failed");
    }) as unknown as typeof fetch;
    const lines = await ownerSignInStep(
      { target, ownerEmail: "owner@gmail.com", prompts: scripted({}).prompts },
      { run: fakeGcloud(), fetch: down, readOrgDomain: org("none") },
    );
    expect(lines.join("\n")).toContain("fetch failed");
    expect(lines.join("\n")).toContain("google-sign-in --project proj-123");

    const broken = await ownerSignInStep(
      { target, ownerEmail: "owner@gmail.com", prompts: null },
      {
        run: fakeGcloud(),
        fetch: down,
        readOrgDomain: async () => {
          throw new Error("gcloud is not installed");
        },
      },
    );
    expect(broken.join("\n")).toContain("gcloud is not installed");
  });
});

describe("terminal lines", () => {
  it("shows a failed check with its next step", () => {
    expect(checkLineText({ id: "a", label: "Secret", ok: true, detail: "accepted" })).toEqual([
      "  ok      Secret: accepted",
    ]);
    expect(
      checkLineText({ id: "b", label: "URI 2", ok: false, detail: "missing", nextStep: "Add it." }),
    ).toEqual(["  FAILED  URI 2: missing", "          Add it."]);
  });

  it("ends with what to do next", () => {
    expect(
      setupOutcomeLines({ kind: "done", clientId: CLIENT, allOk: true }, ADMIN).join("\n"),
    ).toContain(`Sign in at ${ADMIN}`);
    expect(
      setupOutcomeLines({ kind: "done", clientId: CLIENT, allOk: false }).join("\n"),
    ).toContain("a check above still fails");
    expect(setupOutcomeLines({ kind: "cancelled" })).toEqual(["Stopped. Nothing was changed."]);
  });
});
