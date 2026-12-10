import * as fs from "node:fs";
import * as path from "node:path";

import * as aws from "@pulumi/aws";
import * as pulumi from "@pulumi/pulumi";
import * as random from "@pulumi/random";

import { StackConfig } from "./config";
import {
  BACKUP_PREFIX,
  DEPLOY_PREFIX,
  HOST_PREFIX,
  bucketAccessPolicy,
  bucketTlsOnlyPolicy,
  ec2AssumeRolePolicy,
  ecrLifecyclePolicy,
  ecrPullPolicy,
  logsWritePolicy,
  parameterReadPolicy,
} from "./policies";
import { renderHostEnv, renderUserData } from "./userdata";

const PROJECT = "opaltakt";

/** Where the data volume is mounted; also `OSP_DATA_DIR`. Fixed: unit files refer to it. */
export const DATA_DIR = "/var/lib/opaltakt";
/** The env file `render-env.sh` writes (mode 0600) and compose reads. */
export const ENV_FILE = "/etc/opaltakt/opaltakt.env";
/** Application role and database (the defaults of deploy/compose.yaml, made explicit). */
export const DB_USER = "opaltakt";
export const DB_NAME = "opaltakt";

/**
 * Docker Compose release installed when the distro repositories carry no compose plugin.
 * The binary is verified against these SHA-256 sums (taken from the release's
 * `checksums.txt`) before it is installed. Bump all three together.
 */
export const COMPOSE_RELEASE = {
  version: "v5.8.1",
  sha256: {
    aarch64: "e169103deb35aa6633a78eca0a2a0658275d573dd689a33c839c71badfa00cce",
    x86_64: "cf2713394ca63900da5d00e0be12045634cea93a504e1ab2f2ae24eed7f2d359",
  },
} as const;

export interface StackOutputs {
  publicIp: pulumi.Output<string>;
  instanceId: pulumi.Output<string>;
  ecrApiRepositoryUrl: pulumi.Output<string>;
  ecrWebRepositoryUrl: pulumi.Output<string>;
  imageRegistry: pulumi.Output<string>;
  backupBucketName: pulumi.Output<string>;
  ssmPrefix: pulumi.Output<string>;
  logGroupName: pulumi.Output<string>;
  dataVolumeId: pulumi.Output<string>;
  availabilityZone: pulumi.Output<string>;
  region: pulumi.Output<string>;
  appVersion: pulumi.Output<string>;
  domain: pulumi.Output<string>;
  /** The instance's user data, exported so tests (and reviewers) can read it. */
  userData: pulumi.Output<string>;
}

interface UploadFile {
  /** Path relative to the uploaded directory, with forward slashes. */
  rel: string;
  abs: string;
}

/** Files that must never be uploaded: build inputs, OS litter, and anything env-like. */
function skipReason(name: string): string | undefined {
  if (name === ".DS_Store") return "os litter";
  if (/\.Dockerfile$/i.test(name) || name === "Dockerfile") return "build input";
  if (name !== "env.example" && (name === ".env" || /\.env$/.test(name) || /^\.env\./.test(name))) {
    return "looks like an env file (may hold secrets)";
  }
  return undefined;
}

export function collectFiles(dir: string): { files: UploadFile[]; skipped: string[] } {
  const files: UploadFile[] = [];
  const skipped: string[] = [];
  const walk = (current: string, relBase: string): void => {
    for (const entry of fs.readdirSync(current, { withFileTypes: true }).sort((a, b) => a.name.localeCompare(b.name))) {
      const abs = path.join(current, entry.name);
      const rel = relBase ? `${relBase}/${entry.name}` : entry.name;
      if (entry.isDirectory()) {
        if (entry.name === "node_modules" || entry.name === ".git") continue;
        walk(abs, rel);
      } else if (entry.isFile()) {
        const reason = skipReason(entry.name);
        if (reason) skipped.push(`${rel} (${reason})`);
        else files.push({ rel, abs });
      }
      // Symlinks and special files are deliberately ignored.
    }
  };
  if (fs.existsSync(dir)) walk(dir, "");
  return { files, skipped };
}

export interface StackHooks {
  /** In-process resource transformations; the unit tests use this to read resource options. */
  transformations?: pulumi.ResourceTransformation[];
}

export function createStack(cfg: StackConfig, hooks: StackHooks = {}): StackOutputs {
  const name = `${PROJECT}-${cfg.stack}`;
  const awsCfg = new pulumi.Config("aws");
  const tags = { Project: PROJECT, Stack: cfg.stack, ManagedBy: "pulumi" };

  // An explicit provider so that the default tags reach every taggable resource.
  const provider = new aws.Provider("aws", {
    region: cfg.region,
    profile: awsCfg.get("profile"),
    // Optional guard in the (private) stack file against deploying into the wrong account.
    allowedAccountIds: awsCfg.getObject<string[]>("allowedAccountIds"),
    defaultTags: { tags },
  });
  const opts: pulumi.CustomResourceOptions = { provider, transformations: hooks.transformations };
  const invokeOpts: pulumi.InvokeOutputOptions = { provider };

  // Nothing account-, partition- or region-specific is written down: ask AWS.
  const partition = aws.getPartitionOutput({}, invokeOpts);
  const identity = aws.getCallerIdentityOutput({}, invokeOpts);
  const region = aws.getRegionOutput({}, invokeOpts).region;
  const ssmPrefix = `/${PROJECT}/${cfg.stack}`;

  // ── Architecture and AMI, derived from the instance type ─────────────────────────
  const instanceTypeInfo = aws.ec2.getInstanceTypeOutput({ instanceType: cfg.instanceType }, invokeOpts);
  const arch = instanceTypeInfo.supportedArchitectures.apply((archs) => {
    if (archs.includes("arm64")) return "arm64";
    if (archs.includes("x86_64")) return "x86_64";
    throw new pulumi.RunError(`instance type ${cfg.instanceType} supports neither arm64 nor x86_64`);
  });
  // Latest Amazon Linux 2023 (standard, not "minimal") for that architecture. Looked up
  // through EC2 rather than the public SSM parameter so that deploying needs no SSM read
  // permission outside the stack's own prefix.
  const amiId = aws.ec2.getAmiOutput(
    {
      owners: ["amazon"],
      mostRecent: true,
      filters: [
        { name: "name", values: ["al2023-ami-2023.*-kernel-*"] },
        { name: "architecture", values: [arch] },
        { name: "virtualization-type", values: ["hvm"] },
        { name: "root-device-type", values: ["ebs"] },
        { name: "state", values: ["available"] },
      ],
    },
    invokeOpts,
  ).id;

  // ── Network ──────────────────────────────────────────────────────────────────────
  let vpcId: pulumi.Input<string>;
  let subnetId: pulumi.Input<string>;
  let availabilityZone: pulumi.Output<string>;
  const networkDeps: pulumi.Resource[] = [];

  if (cfg.createVpc) {
    const vpc = new aws.ec2.Vpc(
      `${name}-vpc`,
      { cidrBlock: cfg.vpcCidr, enableDnsSupport: true, enableDnsHostnames: true, tags: { Name: name } },
      opts,
    );
    // The VPC's default security group is never used; strip its allow-all rules.
    new aws.ec2.DefaultSecurityGroup(
      `${name}-default-sg`,
      { vpcId: vpc.id, ingress: [], egress: [], tags: { Name: `${name}-default-unused` } },
      opts,
    );
    const igw = new aws.ec2.InternetGateway(`${name}-igw`, { vpcId: vpc.id, tags: { Name: name } }, opts);
    // First zone (alphabetically) that offers the instance type in this region.
    const zone = aws.ec2
      .getInstanceTypeOfferingsOutput(
        { locationType: "availability-zone", filters: [{ name: "instance-type", values: [cfg.instanceType] }] },
        invokeOpts,
      )
      .locations.apply((locations) => {
        if (locations.length === 0) {
          throw new pulumi.RunError(`instance type ${cfg.instanceType} is not offered in this region`);
        }
        return [...locations].sort()[0];
      });
    const subnet = new aws.ec2.Subnet(
      `${name}-public`,
      {
        vpcId: vpc.id,
        cidrBlock: cfg.vpcCidr,
        availabilityZone: zone,
        mapPublicIpOnLaunch: false,
        tags: { Name: `${name}-public` },
      },
      // The zone is picked once. If AWS later offers the type in an "earlier" zone the
      // lookup would change — that must never move the subnet (and the data volume).
      { ...opts, ignoreChanges: ["availabilityZone"] },
    );
    const routeTable = new aws.ec2.RouteTable(
      `${name}-public`,
      { vpcId: vpc.id, routes: [{ cidrBlock: "0.0.0.0/0", gatewayId: igw.id }], tags: { Name: `${name}-public` } },
      opts,
    );
    const assoc = new aws.ec2.RouteTableAssociation(
      `${name}-public`,
      { subnetId: subnet.id, routeTableId: routeTable.id },
      opts,
    );
    networkDeps.push(assoc);
    vpcId = vpc.id;
    subnetId = subnet.id;
    availabilityZone = subnet.availabilityZone;
  } else {
    vpcId = cfg.vpcId!;
    subnetId = cfg.subnetId!;
    availabilityZone = aws.ec2.getSubnetOutput({ id: cfg.subnetId! }, invokeOpts).availabilityZone;
  }

  // Web only. There is deliberately no port 22: administration is SSM Session Manager.
  const securityGroup = new aws.ec2.SecurityGroup(
    `${name}-web`,
    {
      vpcId,
      description: `${name}: HTTP/HTTPS in, everything out, no SSH`,
      ingress: [
        { description: "HTTP (ACME challenge, redirect to HTTPS)", protocol: "tcp", fromPort: 80, toPort: 80, cidrBlocks: cfg.allowedCidrs },
        { description: "HTTPS", protocol: "tcp", fromPort: 443, toPort: 443, cidrBlocks: cfg.allowedCidrs },
        { description: "HTTP/3 (QUIC)", protocol: "udp", fromPort: 443, toPort: 443, cidrBlocks: cfg.allowedCidrs },
      ],
      egress: [{ description: "All outbound", protocol: "-1", fromPort: 0, toPort: 0, cidrBlocks: ["0.0.0.0/0"] }],
      tags: { Name: `${name}-web` },
    },
    opts,
  );

  // ── Container registries ─────────────────────────────────────────────────────────
  const repoPath = (repo: string): string => (cfg.ecrNamespace ? `${cfg.ecrNamespace}/${repo}` : repo);
  const makeRepository = (repo: string): aws.ecr.Repository => {
    const repository = new aws.ecr.Repository(
      `${name}-${repo}`,
      {
        name: repoPath(repo),
        imageTagMutability: "IMMUTABLE",
        imageScanningConfiguration: { scanOnPush: true },
        encryptionConfigurations: [{ encryptionType: "AES256" }],
        forceDelete: false,
      },
      opts,
    );
    new aws.ecr.LifecyclePolicy(
      `${name}-${repo}`,
      { repository: repository.name, policy: JSON.stringify(ecrLifecyclePolicy(15)) },
      opts,
    );
    return repository;
  };
  const apiRepo = makeRepository("opaltakt-api");
  const webRepo = makeRepository("opaltakt-web");
  // `<account>.dkr.ecr.<region>.<suffix>[/<namespace>]` — what compose prefixes images with.
  const imageRegistry = apiRepo.repositoryUrl.apply((url) => url.slice(0, url.lastIndexOf("/")));

  // ── Bucket: backups (db/) + deploy files (deploy/, host/) ─────────────────────────
  // One bucket, three prefixes. A second bucket would need the same hardening twice for
  // a few kilobytes of scripts; the separation that matters is enforced by IAM instead:
  // the instance can write only under db/, and only read deploy/ and host/.
  const bucket = new aws.s3.Bucket(
    `${name}-backup`,
    { forceDestroy: false, tags: { Name: `${name}-backup` } },
    { ...opts, protect: true, retainOnDelete: true },
  );
  const publicAccessBlock = new aws.s3.BucketPublicAccessBlock(
    `${name}-backup`,
    { bucket: bucket.id, blockPublicAcls: true, blockPublicPolicy: true, ignorePublicAcls: true, restrictPublicBuckets: true },
    opts,
  );
  new aws.s3.BucketOwnershipControls(
    `${name}-backup`,
    { bucket: bucket.id, rule: { objectOwnership: "BucketOwnerEnforced" } },
    opts,
  );
  const versioning = new aws.s3.BucketVersioning(
    `${name}-backup`,
    { bucket: bucket.id, versioningConfiguration: { status: "Enabled" } },
    opts,
  );
  const encryption = new aws.s3.BucketServerSideEncryptionConfiguration(
    `${name}-backup`,
    { bucket: bucket.id, rules: [{ applyServerSideEncryptionByDefault: { sseAlgorithm: "AES256" } }] },
    opts,
  );
  new aws.s3.BucketLifecycleConfiguration(
    `${name}-backup`,
    {
      bucket: bucket.id,
      rules: [
        {
          // Backups only — deploy/ and host/ must never expire.
          id: "expire-backups",
          status: "Enabled",
          filter: { prefix: BACKUP_PREFIX },
          expiration: { days: cfg.backupRetentionDays },
        },
        {
          id: "expire-noncurrent-and-incomplete",
          status: "Enabled",
          filter: {},
          noncurrentVersionExpiration: { noncurrentDays: 30 },
          abortIncompleteMultipartUpload: { daysAfterInitiation: 7 },
        },
      ],
    },
    { ...opts, dependsOn: [versioning] },
  );
  new aws.s3.BucketPolicy(
    `${name}-backup`,
    { bucket: bucket.id, policy: bucket.arn.apply((arn) => JSON.stringify(bucketTlsOnlyPolicy(arn))) },
    { ...opts, dependsOn: [publicAccessBlock] },
  );

  // ── Logs ─────────────────────────────────────────────────────────────────────────
  const logGroup = new aws.cloudwatch.LogGroup(
    `${name}-logs`,
    { name: ssmPrefix, retentionInDays: 90 },
    opts,
  );

  // ── Instance role: least privilege, exact ARNs ───────────────────────────────────
  const role = new aws.iam.Role(
    `${name}-instance`,
    { assumeRolePolicy: JSON.stringify(ec2AssumeRolePolicy()), description: `${name} EC2 instance role` },
    opts,
  );
  const ssmCore = new aws.iam.RolePolicyAttachment(
    `${name}-ssm-core`,
    { role: role.name, policyArn: pulumi.interpolate`arn:${partition.partition}:iam::aws:policy/AmazonSSMManagedInstanceCore` },
    opts,
  );
  const ecrPolicy = new aws.iam.RolePolicy(
    `${name}-ecr-pull`,
    {
      role: role.id,
      policy: pulumi.all([apiRepo.arn, webRepo.arn]).apply((arns) => JSON.stringify(ecrPullPolicy(arns))),
    },
    opts,
  );
  const s3Policy = new aws.iam.RolePolicy(
    `${name}-bucket`,
    { role: role.id, policy: bucket.arn.apply((arn) => JSON.stringify(bucketAccessPolicy(arn))) },
    opts,
  );
  const parameterPolicy = new aws.iam.RolePolicy(
    `${name}-parameters`,
    {
      role: role.id,
      policy: pulumi
        .all([partition.partition, partition.dnsSuffix, region, identity.accountId])
        .apply(([p, dnsSuffix, r, accountId]) =>
          JSON.stringify(parameterReadPolicy({ partition: p, dnsSuffix, region: r, accountId, ssmPrefix })),
        ),
    },
    opts,
  );
  const logsPolicy = new aws.iam.RolePolicy(
    `${name}-logs`,
    { role: role.id, policy: logGroup.arn.apply((arn) => JSON.stringify(logsWritePolicy(arn))) },
    opts,
  );
  const instanceProfile = new aws.iam.InstanceProfile(`${name}-instance`, { role: role.name }, opts);

  // ── Data volume ──────────────────────────────────────────────────────────────────
  const dataVolume = new aws.ebs.Volume(
    `${name}-data`,
    {
      availabilityZone,
      type: "gp3",
      size: cfg.dataVolumeGb,
      encrypted: true,
      tags: { Name: `${name}-data` },
    },
    { ...opts, protect: true, retainOnDelete: true },
  );

  // ── Secrets and settings in SSM Parameter Store ──────────────────────────────────
  // Alphanumeric passwords: they end up in a connection URL and a dotenv file.
  const postgresPassword = new random.RandomPassword(`${name}-postgres-password`, { length: 40, special: false });
  const dbPassword = new random.RandomPassword(`${name}-db-password`, { length: 40, special: false });
  // The API expects base64 of >= 32 random bytes.
  const sessionSecret = new random.RandomBytes(`${name}-session-secret`, { length: 48 });

  const secureParameters: Record<string, pulumi.Output<string>> = {
    POSTGRES_PASSWORD: postgresPassword.result,
    OSP_DB_PASSWORD: dbPassword.result,
    OSP_SESSION_SECRET: sessionSecret.base64,
  };
  // Deliberately absent:
  //  - DATABASE_URL: render-env.sh derives it from OSP_DB_USER / OSP_DB_PASSWORD / OSP_DB_NAME.
  //  - OSP_VERSION: the running image tag is changed only by deploy.sh <version> (which
  //    takes a backup first). Were it a parameter, a plain reboot after `pulumi up`
  //    would silently move the stack to the new tag. `appVersion` is a stack output
  //    that bin/release.sh hands to deploy.sh.
  const plainParameters: Record<string, pulumi.Input<string>> = {
    OSP_DOMAIN: cfg.domain,
    OSP_ACME_EMAIL: cfg.acmeEmail,
    OSP_PUBLIC_URL: `https://${cfg.domain}`,
    OSP_IMAGE_REGISTRY: imageRegistry,
    OSP_DATA_DIR: DATA_DIR,
    OSP_BACKUP_BUCKET: bucket.bucket,
    OSP_DB_USER: DB_USER,
    OSP_DB_NAME: DB_NAME,
    OSP_ENV: "production",
    OSP_AUTH: "entra",
    // Exactly one proxy hop: Caddy on the same host.
    OSP_TRUST_PROXY: "1",
    ...cfg.appEnv,
  };
  for (const [key, value] of Object.entries(secureParameters)) {
    new aws.ssm.Parameter(
      `${name}-param-${key}`,
      { name: `${ssmPrefix}/${key}`, type: "SecureString", value, description: `${name}: generated secret` },
      opts,
    );
  }
  for (const [key, value] of Object.entries(plainParameters)) {
    new aws.ssm.Parameter(
      `${name}-param-${key}`,
      { name: `${ssmPrefix}/${key}`, type: "String", insecureValue: value, description: `${name}: setting` },
      opts,
    );
  }

  // ── Files delivered to the instance through S3 ───────────────────────────────────
  const projectDir = path.resolve(__dirname, "..");
  const uploads: aws.s3.BucketObjectv2[] = [];
  const upload = (prefix: string, file: UploadFile): void => {
    uploads.push(
      new aws.s3.BucketObjectv2(
        `${name}-${prefix}${file.rel}`,
        { bucket: bucket.id, key: `${prefix}${file.rel}`, source: new pulumi.asset.FileAsset(file.abs) },
        { ...opts, dependsOn: [encryption] },
      ),
    );
  };
  const hostFiles = collectFiles(path.join(projectDir, "host"));
  for (const file of hostFiles.files) upload(HOST_PREFIX, file);

  const deployDir = path.resolve(projectDir, cfg.deployDir);
  const deployFiles = collectFiles(deployDir);
  for (const file of deployFiles.files) upload(DEPLOY_PREFIX, file);
  for (const skipped of deployFiles.skipped) {
    if (skipped.includes("env file")) pulumi.log.warn(`deploy file not uploaded: ${skipped}`);
  }
  if (deployFiles.files.length === 0) {
    pulumi.log.warn(`no deploy files found in ${cfg.deployDir} — the instance will have nothing to run`);
  }

  // The one generated host file: stack values for bootstrap.sh and the helper scripts.
  // Non-secret by construction — see renderHostEnv.
  const hostEnv = renderHostEnv({
    stack: cfg.stack,
    region,
    bucket: bucket.bucket,
    ssmPrefix,
    envFile: ENV_FILE,
    dataDir: DATA_DIR,
    dataVolumeId: dataVolume.id,
    swapGb: cfg.swapGb,
    logGroup: cfg.shipLogs ? logGroup.name : "",
    compose: COMPOSE_RELEASE,
  });
  uploads.push(
    new aws.s3.BucketObjectv2(
      `${name}-${HOST_PREFIX}host.env`,
      { bucket: bucket.id, key: `${HOST_PREFIX}host.env`, content: hostEnv, contentType: "text/plain" },
      { ...opts, dependsOn: [encryption] },
    ),
  );

  // ── Instance ─────────────────────────────────────────────────────────────────────
  const userData = renderUserData({ region, bucket: bucket.bucket });
  const instance = new aws.ec2.Instance(
    `${name}-app`,
    {
      ami: amiId,
      instanceType: cfg.instanceType,
      subnetId,
      vpcSecurityGroupIds: [securityGroup.id],
      iamInstanceProfile: instanceProfile.name,
      // Needed for the first boot; replaced by the Elastic IP right after.
      associatePublicIpAddress: true,
      monitoring: false,
      disableApiTermination: cfg.terminationProtection,
      metadataOptions: {
        httpEndpoint: "enabled",
        httpTokens: "required",
        // Hop limit 1: containers on the Docker bridge cannot reach the instance role.
        httpPutResponseHopLimit: 1,
        instanceMetadataTags: "disabled",
      },
      rootBlockDevice: {
        volumeType: "gp3",
        volumeSize: cfg.rootVolumeGb,
        encrypted: true,
        deleteOnTermination: true,
        tags: { ...tags, Name: `${name}-root` },
      },
      userData,
      userDataReplaceOnChange: false,
      tags: { Name: name },
    },
    {
      ...opts,
      // A newer AMI must not replace a running box on an unrelated `pulumi up`; rolling
      // the AMI is a deliberate act (README, "Replacing the instance").
      ignoreChanges: ["ami"],
      // The first boot needs its permissions and its files to exist already.
      dependsOn: [...networkDeps, ssmCore, ecrPolicy, s3Policy, parameterPolicy, logsPolicy, ...uploads],
    },
  );

  new aws.ec2.VolumeAttachment(
    `${name}-data`,
    {
      // Nitro instances expose it as /dev/nvme*; bootstrap.sh finds it by volume id.
      deviceName: "/dev/sdf",
      instanceId: instance.id,
      volumeId: dataVolume.id,
      stopInstanceBeforeDetaching: true,
    },
    opts,
  );

  const eip = new aws.ec2.Eip(`${name}-ip`, { domain: "vpc", tags: { Name: name } }, opts);
  new aws.ec2.EipAssociation(`${name}-ip`, { allocationId: eip.id, instanceId: instance.id }, opts);

  // ── Alarms ───────────────────────────────────────────────────────────────────────
  let alarmActions: pulumi.Input<string>[] = [];
  if (cfg.alarmEmail) {
    // Not KMS-encrypted on purpose: CloudWatch alarms cannot publish to a topic encrypted
    // with the AWS-managed SNS key, and the messages carry no application data.
    const topic = new aws.sns.Topic(`${name}-alarms`, { displayName: `${name} alarms` }, opts);
    new aws.sns.TopicSubscription(
      `${name}-alarms-email`,
      { topic: topic.arn, protocol: "email", endpoint: cfg.alarmEmail },
      opts,
    );
    alarmActions = [topic.arn];
  }
  new aws.cloudwatch.MetricAlarm(
    `${name}-status-check`,
    {
      alarmDescription: `${name}: EC2 status check failed (or the instance is not running)`,
      namespace: "AWS/EC2",
      metricName: "StatusCheckFailed",
      dimensions: { InstanceId: instance.id },
      statistic: "Maximum",
      period: 60,
      evaluationPeriods: 3,
      threshold: 1,
      comparisonOperator: "GreaterThanOrEqualToThreshold",
      // A stopped instance reports nothing — that is an outage too.
      treatMissingData: "breaching",
      alarmActions,
      okActions: alarmActions,
    },
    opts,
  );
  new aws.cloudwatch.MetricAlarm(
    `${name}-cpu`,
    {
      alarmDescription: `${name}: CPU above 80% for 15 minutes`,
      namespace: "AWS/EC2",
      metricName: "CPUUtilization",
      dimensions: { InstanceId: instance.id },
      statistic: "Average",
      period: 300,
      evaluationPeriods: 3,
      threshold: 80,
      comparisonOperator: "GreaterThanThreshold",
      treatMissingData: "missing",
      alarmActions,
      okActions: alarmActions,
    },
    opts,
  );

  return {
    publicIp: eip.publicIp,
    instanceId: instance.id,
    ecrApiRepositoryUrl: apiRepo.repositoryUrl,
    ecrWebRepositoryUrl: webRepo.repositoryUrl,
    imageRegistry,
    backupBucketName: bucket.bucket,
    ssmPrefix: pulumi.output(ssmPrefix),
    logGroupName: logGroup.name,
    dataVolumeId: dataVolume.id,
    availabilityZone,
    region,
    appVersion: pulumi.output(cfg.appVersion),
    domain: pulumi.output(cfg.domain),
    userData,
  };
}
