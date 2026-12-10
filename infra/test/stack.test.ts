import assert from "node:assert/strict";
import * as fs from "node:fs";
import * as os from "node:os";
import * as path from "node:path";
import { after, before, describe, test } from "node:test";

import { GENERATED_SECRETS, OPERATOR_MANAGED_SECRETS } from "../src/config";
import { PolicyDocument, WILDCARD_RESOURCE_SIDS } from "../src/policies";
import { Deployment, FAKE, Recorded, deploy } from "./harness";

const T = {
  sg: "aws:ec2/securityGroup:SecurityGroup",
  sgRule: "aws:ec2/securityGroupRule:SecurityGroupRule",
  ingressRule: "aws:vpc/securityGroupIngressRule:SecurityGroupIngressRule",
  defaultSg: "aws:ec2/defaultSecurityGroup:DefaultSecurityGroup",
  instance: "aws:ec2/instance:Instance",
  volume: "aws:ebs/volume:Volume",
  bucket: "aws:s3/bucket:Bucket",
  object: "aws:s3/bucketObjectv2:BucketObjectv2",
  rolePolicy: "aws:iam/rolePolicy:RolePolicy",
  parameter: "aws:ssm/parameter:Parameter",
  repository: "aws:ecr/repository:Repository",
  alarm: "aws:cloudwatch/metricAlarm:MetricAlarm",
};

const asArray = <V>(v: V | V[]): V[] => (Array.isArray(v) ? v : [v]);
const policyOf = (r: Recorded): PolicyDocument => JSON.parse(r.inputs.policy);
const secretValues = Object.values(FAKE.secrets);

/** A throwaway deploy/ directory, so the tests do not depend on the real one. */
let fixtureDeployDir: string;
let d: Deployment;

before(async () => {
  fixtureDeployDir = fs.mkdtempSync(path.join(os.tmpdir(), "opaltakt-infra-test-"));
  fs.mkdirSync(path.join(fixtureDeployDir, "bin"));
  fs.writeFileSync(path.join(fixtureDeployDir, "compose.yaml"), "services: {}\n");
  fs.writeFileSync(path.join(fixtureDeployDir, "env.example"), "OSP_DOMAIN=opaltakt.example.com\n");
  fs.writeFileSync(path.join(fixtureDeployDir, "bin", "deploy.sh"), "#!/bin/sh\n");
  fs.writeFileSync(path.join(fixtureDeployDir, "api.Dockerfile"), "FROM scratch\n");
  // Must never be uploaded:
  fs.writeFileSync(path.join(fixtureDeployDir, ".env"), "OSP_VAULT_PASSPHRASE=do-not-upload\n");
  fs.writeFileSync(path.join(fixtureDeployDir, "prod.env"), "OSP_ENTRA_CLIENT_SECRET=do-not-upload\n");
  d = await deploy({ deployDir: fixtureDeployDir, backupRetentionDays: 45, alarmEmail: "alerts@example.com" });
});

after(() => {
  fs.rmSync(fixtureDeployDir, { recursive: true, force: true });
});

describe("network exposure", () => {
  test("the security group opens exactly 80/tcp, 443/tcp and 443/udp — no SSH", () => {
    const sg = d.one(T.sg);
    const ingress = sg.inputs.ingress as any[];
    const opened = ingress.map((r) => `${r.fromPort}-${r.toPort}/${r.protocol}`).sort();
    assert.deepEqual(opened, ["443-443/tcp", "443-443/udp", "80-80/tcp"]);
    for (const rule of ingress) {
      assert.ok(!(rule.fromPort <= 22 && rule.toPort >= 22), "a rule covers port 22");
      assert.notEqual(rule.protocol, "-1");
      assert.deepEqual(rule.cidrBlocks, ["0.0.0.0/0"]);
      assert.equal(rule.securityGroups, undefined);
      assert.equal(rule.ipv6CidrBlocks, undefined);
    }
  });

  test("no other resource can add ingress", () => {
    assert.equal(d.ofType(T.sg).length, 1);
    assert.equal(d.ofType(T.sgRule).length, 0);
    assert.equal(d.ofType(T.ingressRule).length, 0);
    const defaultSg = d.one(T.defaultSg);
    assert.deepEqual(defaultSg.inputs.ingress ?? [], []);
    assert.deepEqual(defaultSg.inputs.egress ?? [], []);
  });

  test("allowedCidrs narrows every ingress rule", async () => {
    const narrowed = await deploy({ deployDir: fixtureDeployDir, allowedCidrs: ["198.51.100.0/24", "203.0.113.7/32"] });
    for (const rule of narrowed.one(T.sg).inputs.ingress as any[]) {
      assert.deepEqual(rule.cidrBlocks, ["198.51.100.0/24", "203.0.113.7/32"]);
    }
  });

  test("the instance has no SSH key pair and sits behind an Elastic IP", () => {
    const instance = d.one(T.instance);
    assert.equal(instance.inputs.keyName, undefined);
    assert.equal(d.ofType("aws:ec2/keyPair:KeyPair").length, 0);
    assert.equal(d.one("aws:ec2/eip:Eip").inputs.domain, "vpc");
    assert.equal(d.one("aws:ec2/eipAssociation:EipAssociation").inputs.instanceId, "opaltakt-test-app-id");
    assert.equal(d.outputs.publicIp, FAKE.publicIp);
  });

  test("createVpc: true builds one public subnet, an internet gateway and no NAT", () => {
    assert.equal(d.ofType("aws:ec2/vpc:Vpc").length, 1);
    assert.equal(d.ofType("aws:ec2/subnet:Subnet").length, 1);
    assert.equal(d.ofType("aws:ec2/internetGateway:InternetGateway").length, 1);
    assert.equal(d.ofType("aws:ec2/natGateway:NatGateway").length, 0);
    // First zone offering the instance type; never re-picked afterwards.
    const subnet = d.one("aws:ec2/subnet:Subnet");
    assert.equal(subnet.inputs.availabilityZone, `${FAKE.region}a`);
    assert.deepEqual(subnet.opts.ignoreChanges, ["availabilityZone"]);
  });

  test("createVpc: false uses the given subnet and creates no network", async () => {
    const existing = await deploy({
      deployDir: fixtureDeployDir,
      createVpc: false,
      vpcId: "vpc-0example",
      subnetId: "subnet-0example",
    });
    for (const type of ["vpc:Vpc", "subnet:Subnet", "internetGateway:InternetGateway", "routeTable:RouteTable"]) {
      assert.equal(existing.ofType(`aws:ec2/${type}`).length, 0, type);
    }
    assert.equal(existing.one(T.instance).inputs.subnetId, "subnet-0example");
    assert.equal(existing.one(T.sg).inputs.vpcId, "vpc-0example");
    assert.equal(existing.one(T.volume).inputs.availabilityZone, `${FAKE.region}c`);
  });
});

describe("backup bucket", () => {
  test("is protected and retained on delete", () => {
    const bucket = d.one(T.bucket);
    assert.equal(bucket.opts.protect, true);
    assert.equal(bucket.opts.retainOnDelete, true);
    assert.notEqual(bucket.inputs.forceDestroy, true);
  });

  test("has versioning, default encryption and all four public-access blocks", () => {
    assert.equal(d.one("aws:s3/bucketVersioning:BucketVersioning").inputs.versioningConfiguration.status, "Enabled");
    const sse = d.one("aws:s3/bucketServerSideEncryptionConfiguration:BucketServerSideEncryptionConfiguration");
    assert.equal(sse.inputs.rules[0].applyServerSideEncryptionByDefault.sseAlgorithm, "AES256");
    const pab = d.one("aws:s3/bucketPublicAccessBlock:BucketPublicAccessBlock").inputs;
    assert.equal(pab.blockPublicAcls, true);
    assert.equal(pab.blockPublicPolicy, true);
    assert.equal(pab.ignorePublicAcls, true);
    assert.equal(pab.restrictPublicBuckets, true);
    assert.equal(d.one("aws:s3/bucketOwnershipControls:BucketOwnershipControls").inputs.rule.objectOwnership, "BucketOwnerEnforced");
  });

  test("denies every non-TLS request", () => {
    const policy = policyOf(d.one("aws:s3/bucketPolicy:BucketPolicy"));
    const deny = policy.Statement.find((s) => s.Condition?.Bool?.["aws:SecureTransport"] === "false");
    assert.ok(deny, "no SecureTransport statement");
    assert.equal(deny.Effect, "Deny");
    assert.equal(deny.Principal, "*");
    assert.equal(deny.Action, "s3:*");
    assert.deepEqual(deny.Resource, ["arn:aws:s3:::opaltakt-test-backup", "arn:aws:s3:::opaltakt-test-backup/*"]);
    assert.ok(policy.Statement.every((s) => s.Effect === "Deny"), "the bucket policy must grant nothing");
  });

  test("lifecycle: backups expire after the configured retention, old versions after 30 days", () => {
    const rules = d.one("aws:s3/bucketLifecycleConfiguration:BucketLifecycleConfiguration").inputs.rules as any[];
    assert.ok(rules.every((r) => r.status === "Enabled"));
    const expiring = rules.filter((r) => r.expiration);
    assert.equal(expiring.length, 1);
    assert.equal(expiring[0].expiration.days, 45);
    // Only backups expire — the deploy/ and host/ files the instance boots from never do.
    assert.equal(expiring[0].filter.prefix, "db/");
    const housekeeping = rules.find((r) => r.noncurrentVersionExpiration);
    assert.equal(housekeeping.noncurrentVersionExpiration.noncurrentDays, 30);
    assert.equal(housekeeping.abortIncompleteMultipartUpload.daysAfterInitiation, 7);
    assert.ok(!housekeeping.filter.prefix, "housekeeping must cover the whole bucket");
  });
});

describe("volumes and instance", () => {
  test("the data volume is an encrypted gp3 volume, protected and retained", () => {
    const volume = d.one(T.volume);
    assert.equal(volume.inputs.encrypted, true);
    assert.equal(volume.inputs.type, "gp3");
    assert.equal(volume.inputs.size, 20);
    assert.equal(volume.opts.protect, true);
    assert.equal(volume.opts.retainOnDelete, true);
    const attachment = d.one("aws:ec2/volumeAttachment:VolumeAttachment");
    assert.equal(attachment.inputs.volumeId, FAKE.volumeId);
    assert.equal(attachment.inputs.instanceId, "opaltakt-test-app-id");
  });

  test("the root volume is an encrypted gp3 volume; no unencrypted extra device", () => {
    const instance = d.one(T.instance).inputs;
    assert.equal(instance.rootBlockDevice.encrypted, true);
    assert.equal(instance.rootBlockDevice.volumeType, "gp3");
    assert.equal(instance.ebsBlockDevices, undefined);
    assert.equal(instance.ephemeralBlockDevices, undefined);
    assert.equal(d.ofType(T.volume).length, 1);
  });

  test("IMDSv2 is required with hop limit 1", () => {
    const md = d.one(T.instance).inputs.metadataOptions;
    assert.equal(md.httpTokens, "required");
    assert.equal(md.httpPutResponseHopLimit, 1);
  });

  test("detailed monitoring is off, user data never replaces the instance, a new AMI never does either", () => {
    const instance = d.one(T.instance);
    assert.equal(instance.inputs.monitoring, false);
    assert.equal(instance.inputs.userDataReplaceOnChange, false);
    assert.deepEqual(instance.opts.ignoreChanges, ["ami"]);
    assert.equal(instance.inputs.disableApiTermination, true);
    assert.equal(instance.inputs.instanceMarketOptions, undefined);
  });

  test("the AMI follows the instance type's architecture", async () => {
    assert.match(d.one(T.instance).inputs.ami, /al2023-ami-kernel-default-arm64$/);
    const x86 = await deploy({ deployDir: fixtureDeployDir, instanceType: "t3.small" });
    assert.match(x86.one(T.instance).inputs.ami, /al2023-ami-kernel-default-x86_64$/);
  });

  test("every resource is tagged through the provider's default tags", () => {
    const provider = d.one("pulumi:providers:aws");
    const defaultTags = typeof provider.inputs.defaultTags === "string" ? JSON.parse(provider.inputs.defaultTags) : provider.inputs.defaultTags;
    assert.deepEqual(defaultTags.tags, { Project: "opaltakt", Stack: "test", ManagedBy: "pulumi" });
    assert.equal(provider.inputs.region, FAKE.region);
    // The root volume does not inherit provider default tags; it carries them explicitly.
    const rootTags = d.one(T.instance).inputs.rootBlockDevice.tags;
    assert.equal(rootTags.Project, "opaltakt");
    assert.equal(rootTags.Stack, "test");
    assert.equal(rootTags.ManagedBy, "pulumi");
  });
});

describe("IAM least privilege", () => {
  test("no statement uses Resource \"*\" outside the explicit allow-list", () => {
    const policies = d.ofType(T.rolePolicy);
    assert.equal(policies.length, 4);
    const wildcards: string[] = [];
    for (const p of policies) {
      for (const s of policyOf(p).Statement) {
        assert.equal(s.Effect, "Allow");
        assert.ok(s.Sid, `${p.name}: statement without Sid`);
        if (asArray(s.Resource).some((r) => r.trim() === "*")) {
          wildcards.push(s.Sid);
          assert.ok(WILDCARD_RESOURCE_SIDS.includes(s.Sid), `${p.name}/${s.Sid} uses Resource "*"`);
        }
      }
    }
    assert.deepEqual(wildcards, ["EcrAuthorizationToken"]);
    assert.deepEqual(WILDCARD_RESOURCE_SIDS, ["EcrAuthorizationToken"]);
    const ecr = policyOf(d.one(T.rolePolicy, "-ecr-pull")).Statement.find((s) => s.Sid === "EcrAuthorizationToken")!;
    assert.deepEqual(asArray(ecr.Action), ["ecr:GetAuthorizationToken"]);
  });

  test("no action wildcards, no NotAction / NotResource", () => {
    for (const p of d.ofType(T.rolePolicy)) {
      for (const s of policyOf(p).Statement as any[]) {
        for (const action of asArray(s.Action)) assert.ok(!action.includes("*"), `${p.name}: ${action}`);
        assert.equal(s.NotAction, undefined);
        assert.equal(s.NotResource, undefined);
      }
    }
  });

  test("the only managed policy is AmazonSSMManagedInstanceCore", () => {
    const attachments = d.ofType("aws:iam/rolePolicyAttachment:RolePolicyAttachment");
    assert.equal(attachments.length, 1);
    assert.equal(attachments[0].inputs.policyArn, "arn:aws:iam::aws:policy/AmazonSSMManagedInstanceCore");
    assert.equal(d.one("aws:iam/role:Role").inputs.managedPolicyArns, undefined);
    assert.equal(d.one("aws:iam/role:Role").inputs.inlinePolicies, undefined);
    const trust = JSON.parse(d.one("aws:iam/role:Role").inputs.assumeRolePolicy);
    assert.deepEqual(trust.Statement[0].Principal, { Service: "ec2.amazonaws.com" });
  });

  test("ECR: pull only, from the two stack repositories only", () => {
    const pull = policyOf(d.one(T.rolePolicy, "-ecr-pull")).Statement.find((s) => s.Sid === "EcrPullStackRepositories")!;
    assert.deepEqual(asArray(pull.Resource).sort(), [
      `arn:aws:ecr:${FAKE.region}:${FAKE.accountId}:repository/opaltakt-api`,
      `arn:aws:ecr:${FAKE.region}:${FAKE.accountId}:repository/opaltakt-web`,
    ]);
    for (const action of asArray(pull.Action)) assert.doesNotMatch(action, /Put|Upload|Delete|Create|Set|Tag/);
  });

  test("S3: writes only under db/, reads only the three stack prefixes, never deletes", () => {
    const bucketArn = "arn:aws:s3:::opaltakt-test-backup";
    const statements = policyOf(d.one(T.rolePolicy, "-bucket")).Statement;
    for (const s of statements) {
      for (const action of asArray(s.Action)) assert.doesNotMatch(action, /Delete|PutBucket|Acl|Policy/);
      for (const resource of asArray(s.Resource)) assert.ok(resource.startsWith(bucketArn), resource);
      if (asArray(s.Action).includes("s3:PutObject")) assert.equal(s.Resource, `${bucketArn}/db/*`);
    }
    const list = statements.find((s) => asArray(s.Action).includes("s3:ListBucket"))!;
    assert.equal(list.Resource, bucketArn);
    assert.deepEqual(list.Condition!.StringLike["s3:prefix"], ["db/*", "deploy/*", "host/*"]);
  });

  test("SSM: only the stack's prefix; KMS decrypt only via SSM and only for that prefix", () => {
    const prefixArn = `arn:aws:ssm:${FAKE.region}:${FAKE.accountId}:parameter/opaltakt/test`;
    const [read, decrypt] = policyOf(d.one(T.rolePolicy, "-parameters")).Statement;
    assert.deepEqual(asArray(read.Action).sort(), ["ssm:GetParameter", "ssm:GetParametersByPath"]);
    assert.deepEqual(read.Resource, [prefixArn, `${prefixArn}/*`]);
    assert.equal(decrypt.Action, "kms:Decrypt");
    assert.equal(decrypt.Resource, `arn:aws:kms:${FAKE.region}:${FAKE.accountId}:key/*`);
    assert.equal(decrypt.Condition!.StringEquals["kms:ViaService"], `ssm.${FAKE.region}.amazonaws.com`);
    assert.equal(decrypt.Condition!.StringLike["kms:EncryptionContext:PARAMETER_ARN"], `${prefixArn}/*`);
  });

  test("CloudWatch Logs: write to the stack's log group only", () => {
    const groupArn = `arn:aws:logs:${FAKE.region}:${FAKE.accountId}:log-group:/opaltakt/test`;
    const [write] = policyOf(d.one(T.rolePolicy, "-logs")).Statement;
    assert.deepEqual(write.Resource, [groupArn, `${groupArn}:*`]);
    for (const action of asArray(write.Action)) assert.doesNotMatch(action, /Delete|CreateLogGroup|PutRetention/);
  });
});

describe("secrets", () => {
  test("generated secrets are SecureString parameters under the stack prefix", () => {
    const params = d.ofType(T.parameter);
    for (const key of GENERATED_SECRETS) {
      const p = params.find((x) => x.inputs.name === `/opaltakt/test/${key}`);
      assert.ok(p, `missing ${key}`);
      assert.equal(p.inputs.type, "SecureString");
      assert.equal(p.inputs.insecureValue, undefined);
      assert.ok(p.inputs.value);
    }
    for (const p of params) {
      assert.ok(p.inputs.name.startsWith("/opaltakt/test/"), p.inputs.name);
      const holdsSecret = secretValues.some((s) => JSON.stringify(p.inputs).includes(s));
      assert.equal(p.inputs.type, holdsSecret ? "SecureString" : "String", p.inputs.name);
    }
  });

  test("operator-managed secrets are never created by Pulumi", () => {
    const names = d.ofType(T.parameter).map((p) => p.inputs.name as string);
    for (const key of OPERATOR_MANAGED_SECRETS) {
      assert.ok(!names.some((n) => n.endsWith(`/${key}`)), `${key} must not be managed by Pulumi`);
    }
  });

  test("production settings are written as plain parameters", () => {
    const plain = Object.fromEntries(
      d.ofType(T.parameter).filter((p) => p.inputs.type === "String").map((p) => [p.inputs.name.split("/").pop(), p.inputs.insecureValue]),
    );
    assert.equal(plain.OSP_ENV, "production");
    assert.equal(plain.OSP_AUTH, "entra");
    assert.equal(plain.OSP_TRUST_PROXY, "1");
    assert.equal(plain.OSP_PUBLIC_URL, "https://opaltakt.example.com");
    assert.equal(plain.OSP_DOMAIN, "opaltakt.example.com");
    assert.equal(plain.OSP_DB_USER, "opaltakt");
    assert.equal(plain.OSP_DB_NAME, "opaltakt");
    // Changed only by deploy.sh <version>; derived by render-env.sh — never parameters.
    assert.equal(plain.OSP_VERSION, undefined);
    assert.equal(d.outputs.appVersion, "0.41.0");
    assert.ok(!d.ofType(T.parameter).some((p) => p.inputs.name.endsWith("/DATABASE_URL")));
    assert.equal(plain.OSP_BACKUP_BUCKET, "opaltakt-test-backup");
    assert.equal(plain.OSP_IMAGE_REGISTRY, `${FAKE.accountId}.dkr.ecr.${FAKE.region}.amazonaws.com`);
    assert.equal(plain.OSP_DATA_DIR, "/var/lib/opaltakt");
  });

  test("user data contains no generated secret, and stays tiny", () => {
    const userData = d.one(T.instance).inputs.userData as string;
    assert.equal(userData, d.outputs.userData);
    for (const secret of secretValues) assert.ok(!userData.includes(secret));
    assert.doesNotMatch(userData, /PASSWORD|SECRET=|PASSPHRASE|DATABASE_URL|postgres:\/\//);
    assert.ok(Buffer.byteLength(userData) < 4096, "user data should stay a tiny bootstrap");
    assert.match(userData, /s3:\/\/\$BUCKET\/host\//);
    assert.match(userData, /bootstrap\.sh/);
  });

  test("nothing delivered through S3 or stored in plain parameters contains a generated secret", () => {
    const hostEnv = d.one(T.object, "host/host.env").inputs.content as string;
    assert.match(hostEnv, /^OSP_SSM_PREFIX=\/opaltakt\/test$/m);
    assert.match(hostEnv, new RegExp(`^OSP_DATA_VOLUME_ID=${FAKE.volumeId}$`, "m"));
    assert.match(hostEnv, /^OSP_ENV_FILE=\/etc\/opaltakt\/opaltakt\.env$/m);
    const everythingElse = d.resources.filter((r) => r.type !== T.parameter || r.inputs.type !== "SecureString");
    for (const r of everythingElse) {
      if (r.type.startsWith("random:")) continue;
      const serialized = JSON.stringify(r.inputs);
      for (const secret of secretValues) assert.ok(!serialized.includes(secret), `${r.type} ${r.name} leaks a secret`);
    }
    for (const out of Object.values(d.outputs)) {
      for (const secret of secretValues) assert.ok(!String(out).includes(secret));
    }
  });
});

describe("deploy files", () => {
  test("deploy/ is uploaded under deploy/, minus Dockerfiles and anything env-like", () => {
    const keys = d.ofType(T.object).map((o) => o.inputs.key as string).filter((k) => k.startsWith("deploy/")).sort();
    assert.deepEqual(keys, ["deploy/bin/deploy.sh", "deploy/compose.yaml", "deploy/env.example"]);
  });

  test("host/ carries the bootstrap, helpers, units and the generated host.env", () => {
    const keys = d.ofType(T.object).map((o) => o.inputs.key as string).filter((k) => k.startsWith("host/"));
    for (const expected of [
      "host/bootstrap.sh",
      "host/host.env",
      "host/opaltakt-sync",
      "host/opaltakt-run",
      "host/opaltakt.service",
      "host/opaltakt-backup.service",
      "host/opaltakt-backup.timer",
      "host/docker-daemon.json",
      "host/dnf-automatic.conf",
    ]) {
      assert.ok(keys.includes(expected), `missing ${expected}`);
    }
  });

  test("the instance is created only after its files and permissions exist", () => {
    const deps = (d.one(T.instance).opts.dependsOn ?? []) as unknown[];
    const objectCount = d.ofType(T.object).length;
    // 4 inline policies + the SSM attachment + the route-table association + every object.
    assert.equal(asArray(deps).length, objectCount + 6);
  });
});

describe("registries, logs and alarms", () => {
  test("ECR: two repositories, immutable tags, scan on push, keep the last 15 images", () => {
    const repos = d.ofType(T.repository);
    assert.deepEqual(repos.map((r) => r.inputs.name).sort(), ["opaltakt-api", "opaltakt-web"]);
    for (const repo of repos) {
      assert.equal(repo.inputs.imageTagMutability, "IMMUTABLE");
      assert.equal(repo.inputs.imageScanningConfiguration.scanOnPush, true);
      assert.notEqual(repo.inputs.forceDelete, true);
    }
    const lifecycles = d.ofType("aws:ecr/lifecyclePolicy:LifecyclePolicy");
    assert.equal(lifecycles.length, 2);
    for (const lc of lifecycles) {
      const rule = JSON.parse(lc.inputs.policy).rules[0];
      assert.deepEqual(rule.selection, { tagStatus: "any", countType: "imageCountMoreThan", countNumber: 15 });
      assert.equal(rule.action.type, "expire");
    }
  });

  test("ecrNamespace prefixes the repositories and the image registry", async () => {
    const ns = await deploy({ deployDir: fixtureDeployDir, ecrNamespace: "staging" });
    assert.deepEqual(ns.ofType(T.repository).map((r) => r.inputs.name).sort(), ["staging/opaltakt-api", "staging/opaltakt-web"]);
    assert.equal(ns.outputs.imageRegistry, `${FAKE.accountId}.dkr.ecr.${FAKE.region}.amazonaws.com/staging`);
  });

  test("log group: 90 days retention", () => {
    const group = d.one("aws:cloudwatch/logGroup:LogGroup");
    assert.equal(group.inputs.retentionInDays, 90);
    assert.equal(group.inputs.name, "/opaltakt/test");
  });

  test("alarms: status check and CPU, wired to the SNS e-mail subscription", () => {
    const alarms = d.ofType(T.alarm);
    assert.deepEqual(alarms.map((a) => a.inputs.metricName).sort(), ["CPUUtilization", "StatusCheckFailed"]);
    for (const alarm of alarms) {
      assert.deepEqual(alarm.inputs.dimensions, { InstanceId: "opaltakt-test-app-id" });
      assert.equal(alarm.inputs.alarmActions.length, 1);
    }
    const sub = d.one("aws:sns/topicSubscription:TopicSubscription");
    assert.equal(sub.inputs.protocol, "email");
    assert.equal(sub.inputs.endpoint, "alerts@example.com");
  });

  test("without alarmEmail there is no SNS topic", async () => {
    const quiet = await deploy({ deployDir: fixtureDeployDir });
    assert.equal(quiet.ofType("aws:sns/topic:Topic").length, 0);
    assert.equal(quiet.ofType(T.alarm).length, 2);
  });

  test("outputs: the contract's six, resolved", () => {
    assert.equal(d.outputs.instanceId, "opaltakt-test-app-id");
    assert.equal(d.outputs.backupBucketName, "opaltakt-test-backup");
    assert.equal(d.outputs.ssmPrefix, "/opaltakt/test");
    assert.match(d.outputs.ecrApiRepositoryUrl, /\/opaltakt-api$/);
    assert.match(d.outputs.ecrWebRepositoryUrl, /\/opaltakt-web$/);
  });
});
