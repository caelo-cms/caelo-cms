// SPDX-License-Identifier: MPL-2.0

/**
 * #1877 — where a build's files go: mirrored into `current/` only where a
 * serving layer reads it, named under `/tmp` on every cloud provider (and
 * written nowhere there at all, see build-upload-intake), and one Publish
 * live per publisher that copies from the staging slot holds the staging
 * lease.
 */

import { describe, expect, it } from "bun:test";
import { effectiveOutDir } from "../../ops/deploy-common.js";
import { cloudBuildRefusal, cloudPromoteRefusal, mirrorsIntoCurrent } from "../build-cleanup.js";
import { slotOfStagedLocation, stagingSlotLease } from "../staging-slot-pin.js";
import { firebaseHostingPublisher } from "../static-publisher-firebase.js";
import { gcsStaticPublisher } from "../static-publisher-gcs.js";
import { selfHostedStaticPublisher } from "../static-publisher-self-hosted.js";
import { STAGING_GATEWAY_URL_ENV } from "../verify-staged-serve.js";

describe("mirrorsIntoCurrent", () => {
  const withGateway = { [STAGING_GATEWAY_URL_ENV]: "http://caelo-staging-gateway:8091" };

  it("a self-hosted Stage served by the staging gateway is written once, never mirrored", () => {
    expect(mirrorsIntoCurrent(selfHostedStaticPublisher, { env: "staging" }, withGateway)).toBe(
      false,
    );
  });

  it("self-hosted production, and staging without a gateway (a dev checkout), are mirrored", () => {
    expect(mirrorsIntoCurrent(selfHostedStaticPublisher, { env: "production" }, withGateway)).toBe(
      true,
    );
    expect(mirrorsIntoCurrent(selfHostedStaticPublisher, { env: "staging" }, {})).toBe(true);
  });

  it("an uploading publisher never mirrors", () => {
    for (const publisher of [gcsStaticPublisher, firebaseHostingPublisher]) {
      expect(mirrorsIntoCurrent(publisher, { env: "production" }, {})).toBe(false);
      expect(mirrorsIntoCurrent(publisher, { env: "staging" }, {})).toBe(false);
    }
  });
});

describe("effectiveOutDir", () => {
  it("names a cloud build under /tmp on every cloud provider, gcp-firebase included", () => {
    for (const provider of ["gcp", "gcp-firebase", "aws", "azure"]) {
      expect(effectiveOutDir(provider, "staging", "output/staging")).toBe(
        "/tmp/caelo-builds/staging",
      );
    }
    expect(effectiveOutDir(undefined, "staging", "output/staging")).toBe("output/staging");
    expect(effectiveOutDir("self-hosted", "production", "output/production")).toBe(
      "output/production",
    );
  });
});

describe("promoteReadsStagingSlot", () => {
  it("the cloud publishers take Publish live from the staging slot; self-hosted does not", () => {
    expect(gcsStaticPublisher.promoteReadsStagingSlot).toBe(true);
    // Epic #1872 — a Stage's Hosting version names only what it changed.
    expect(firebaseHostingPublisher.promoteReadsStagingSlot).toBe(true);
    expect(selfHostedStaticPublisher.promoteReadsStagingSlot).toBeUndefined();
  });
});

describe("cloudBuildRefusal", () => {
  it("gcp builds only a Stage: dev and production are refused with the next step", () => {
    expect(cloudBuildRefusal("gcp", { name: "staging", env: "staging" })).toBeNull();
    expect(cloudBuildRefusal("gcp", { name: "dev", env: "dev" })).toMatch(/Stage instead/);
    expect(cloudBuildRefusal("gcp", { name: "production", env: "production" })).toMatch(
      /Stage, then Publish live/,
    );
  });

  it("gcp-firebase refuses only the production build, which it never released; dev builds stay", () => {
    expect(cloudBuildRefusal("gcp-firebase", { name: "staging", env: "staging" })).toBeNull();
    expect(cloudBuildRefusal("gcp-firebase", { name: "dev", env: "dev" })).toBeNull();
    expect(cloudBuildRefusal("gcp-firebase", { name: "production", env: "production" })).toMatch(
      /Stage, then Publish live/,
    );
  });

  it("self-hosted (and a development checkout) builds every target", () => {
    for (const provider of ["self-hosted", undefined]) {
      for (const env of ["dev", "staging", "production"]) {
        expect(cloudBuildRefusal(provider, { name: env, env })).toBeNull();
      }
    }
  });
});

describe("cloudPromoteRefusal", () => {
  it("a cloud install promotes into production only: every promote there writes the live site", () => {
    for (const provider of ["gcp", "gcp-firebase"]) {
      expect(cloudPromoteRefusal(provider, { name: "production", env: "production" })).toBeNull();
      for (const env of ["dev", "staging"]) {
        expect(cloudPromoteRefusal(provider, { name: env, env })).toMatch(
          /would replace the live site.*Publish live from staging to production/,
        );
      }
    }
  });

  it("self-hosted promotes into any target's own directory", () => {
    for (const env of ["dev", "staging", "production"]) {
      expect(cloudPromoteRefusal("self-hosted", { name: env, env })).toBeNull();
      expect(cloudPromoteRefusal(undefined, { name: env, env })).toBeNull();
    }
  });

  it("no refusal names an issue number: operators and the AI read them", () => {
    for (const provider of ["gcp", "gcp-firebase"]) {
      for (const env of ["dev", "production"]) {
        expect(cloudBuildRefusal(provider, { name: env, env }) ?? "").not.toMatch(/#\d/);
        expect(cloudPromoteRefusal(provider, { name: env, env }) ?? "").not.toMatch(/#\d/);
      }
    }
  });
});

describe("staging slot pins", () => {
  it("names the slot a staged location lies in, and nothing else", () => {
    expect(slotOfStagedLocation("gs://caelo-staging/_slots/a")).toBe("a");
    expect(slotOfStagedLocation("_slots/b")).toBe("b");
    expect(slotOfStagedLocation("gs://caelo-staging/builds/r1")).toBeNull();
    expect(slotOfStagedLocation("gs://caelo-staging/_slots/a/x")).toBeNull();
    expect(slotOfStagedLocation(null)).toBeNull();
  });

  it("each slot has a lease of its own", () => {
    expect(stagingSlotLease("a")).toBe("staging-slot-a");
    expect(stagingSlotLease("b")).toBe("staging-slot-b");
  });
});
