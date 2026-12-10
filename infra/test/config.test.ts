import assert from "node:assert/strict";
import { describe, test } from "node:test";

import * as pulumi from "@pulumi/pulumi";

import { UNRELEASED, loadConfig } from "../src/config";
import "./harness"; // installs the mocks (project "opaltakt", stack "test")

const REQUIRED = {
  "aws:region": "eu-test-1",
  "opaltakt:domain": "opaltakt.example.com",
  "opaltakt:acmeEmail": "ops@example.com",
};

function load(extra: Record<string, string> = {}, omit: string[] = []) {
  const all: Record<string, string> = { ...REQUIRED, ...extra };
  for (const key of omit) delete all[key];
  pulumi.runtime.setAllConfig(all);
  return loadConfig();
}

describe("stack config", () => {
  test("defaults follow the contract", () => {
    const cfg = load();
    assert.equal(cfg.stack, "test");
    assert.equal(cfg.instanceType, "t4g.small");
    assert.equal(cfg.rootVolumeGb, 20);
    assert.equal(cfg.dataVolumeGb, 20);
    assert.equal(cfg.createVpc, true);
    assert.deepEqual(cfg.allowedCidrs, ["0.0.0.0/0"]);
    assert.equal(cfg.backupRetentionDays, 60);
    assert.equal(cfg.alarmEmail, undefined);
    assert.equal(cfg.swapGb, 2);
    assert.equal(cfg.appVersion, UNRELEASED);
    assert.deepEqual(cfg.appEnv, {});
  });

  test("domain, acmeEmail and aws:region are required", () => {
    assert.throws(() => load({}, ["opaltakt:domain"]));
    assert.throws(() => load({}, ["opaltakt:acmeEmail"]));
    assert.throws(() => load({}, ["aws:region"]));
  });

  test("createVpc: false requires vpcId and subnetId", () => {
    assert.throws(() => load({ "opaltakt:createVpc": "false" }), /vpcId and subnetId are required/);
    assert.throws(() => load({ "opaltakt:createVpc": "false", "opaltakt:vpcId": "vpc-0example" }), /required/);
    const cfg = load({ "opaltakt:createVpc": "false", "opaltakt:vpcId": "vpc-0example", "opaltakt:subnetId": "subnet-0example" });
    assert.equal(cfg.subnetId, "subnet-0example");
  });

  test("allowedCidrs must be IPv4 CIDRs", () => {
    assert.deepEqual(load({ "opaltakt:allowedCidrs": '["198.51.100.0/24"]' }).allowedCidrs, ["198.51.100.0/24"]);
    assert.throws(() => load({ "opaltakt:allowedCidrs": '["not-a-cidr"]' }), /IPv4 CIDR/);
    assert.throws(() => load({ "opaltakt:allowedCidrs": "[]" }), /non-empty/);
  });

  test("secrets are refused in appEnv", () => {
    for (const key of ["OSP_ENTRA_CLIENT_SECRET", "OSP_VAULT_PASSPHRASE", "SOME_API_TOKEN", "DATABASE_URL"]) {
      assert.throws(() => load({ "opaltakt:appEnv": JSON.stringify({ [key]: "x" }) }), /looks like a secret/, key);
    }
  });

  test("appEnv cannot override what the stack manages, and passes ids through", () => {
    assert.throws(() => load({ "opaltakt:appEnv": '{"OSP_AUTH":"none"}' }), /cannot be overridden/);
    assert.throws(() => load({ "opaltakt:appEnv": '{"OSP_ENV":"development"}' }), /cannot be overridden/);
    const cfg = load({ "opaltakt:appEnv": '{"OSP_ENTRA_TENANT_ID":"00000000-0000-0000-0000-000000000000"}' });
    assert.deepEqual(cfg.appEnv, { OSP_ENTRA_TENANT_ID: "00000000-0000-0000-0000-000000000000" });
  });

  test("malformed values are rejected early", () => {
    assert.throws(() => load({ "opaltakt:domain": "https://opaltakt.example.com" }), /valid DNS name/);
    assert.throws(() => load({ "opaltakt:appVersion": "1.0 ; rm -rf /" }), /valid image tag/);
    assert.throws(() => load({ "opaltakt:backupRetentionDays": "0" }), /between/);
    assert.throws(() => load({ "opaltakt:swapGb": "16" }), /root volume/);
  });
});
