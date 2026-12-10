# OpalTakt infrastructure (Pulumi, TypeScript)

Provisions one small, hardened, internet-facing EC2 instance that runs the OpalTakt Docker
Compose stack (Caddy + API + PostgreSQL) from [`../deploy`](../deploy). Contract:
[`docs/INCREMENT_41_CONTRACTS.md`](../docs/INCREMENT_41_CONTRACTS.md) §9.

This is a standalone npm project — it is **not** part of the pnpm workspace.

> **This repository is public.** Nothing account-specific belongs in it: no account ids,
> ARNs, IP addresses, real domains, e-mail addresses or secrets. All of that is *stack
> configuration*, which lives in a private directory (see [Stack configuration](#stack-configuration-stays-private)),
> and Pulumi *state*, which lives in a private backend (see [State backend](#state-backend)).

## What gets created

| Area | Resources |
| --- | --- |
| Network | Optional dedicated VPC: one public subnet, internet gateway, route table. No NAT. The VPC's default security group is emptied. |
| Firewall | One security group: 80/tcp, 443/tcp, 443/udp from `allowedCidrs`. **No port 22.** |
| Compute | One EC2 instance (Amazon Linux 2023; architecture follows the instance type), IMDSv2 required with hop limit 1, encrypted gp3 root volume. Elastic IP. |
| Data | A separate encrypted gp3 volume mounted at `/var/lib/opaltakt` (`protect` + `retainOnDelete`). |
| Registry | ECR repositories `opaltakt-api` and `opaltakt-web`: immutable tags, scan on push, last 15 images kept. |
| Bucket | One private, versioned, encrypted, TLS-only bucket (`protect` + `retainOnDelete`) with three prefixes: `db/` (backups, expire after `backupRetentionDays`), `deploy/` (the repo's `deploy/` directory) and `host/` (this project's `host/` directory). |
| Identity | Instance role: `AmazonSSMManagedInstanceCore` plus four inline policies scoped to this stack's repositories, bucket prefixes, SSM parameter path and log group. |
| Settings | SSM parameters under `/opaltakt/<stack>/`: three generated secrets (`SecureString`) and the non-secret settings. |
| Observability | CloudWatch log group (90 days), alarms for the EC2 status check and CPU, optional SNS e-mail subscription. |

Every taggable resource carries `Project=opaltakt`, `Stack=<stack>`, `ManagedBy=pulumi`.

### How files reach the instance

User data is a ~1 kB, secret-free bootstrap: it syncs `s3://<bucket>/host/` and runs
`bootstrap.sh` from it — on every boot. `bootstrap.sh` (idempotent) installs Docker and the
compose plugin, formats the data volume **only if it carries no filesystem**, mounts it,
creates swap, enables `dnf-automatic` security updates, disables `sshd`, installs the
systemd units and pulls `s3://<bucket>/deploy/` to `/opt/opaltakt`.

So changing anything under `deploy/` or `infra/host/` never touches user data (a user-data
change stops and starts the instance); `pulumi up` uploads the new objects and the next
release — or reboot — applies them.

Why one bucket rather than two: the hardening (encryption, versioning, public-access
block, TLS-only policy) would be duplicated for a few kilobytes of scripts. The boundary
that matters is in IAM: the instance may **write only under `db/`** and **only read**
`deploy/` and `host/`. Whoever can write those two prefixes is root on the box — keep
write access to the bucket as tight as access to `pulumi up` itself.

On the instance:

| Path | What |
| --- | --- |
| `/opt/opaltakt/` | The `deploy/` files (`compose.yaml`, `bin/*.sh`, …) |
| `/etc/opaltakt/host.env` | Non-secret host settings (`OSP_SSM_PREFIX`, `OSP_BACKUP_BUCKET`, `OSP_ENV_FILE`, `OSP_DATA_DIR`, `AWS_REGION`, …) |
| `/etc/opaltakt/opaltakt.env` | The env file `render-env.sh` writes from SSM (mode 0600) |
| `/var/lib/opaltakt/` | The data volume (`OSP_DATA_DIR`) |
| `/usr/local/sbin/opaltakt-sync` | Re-pull `host/` and `deploy/` from S3 |
| `/usr/local/sbin/opaltakt-run <script> [args]` | Run a `deploy/bin` script as root with the host environment, e.g. `sudo opaltakt-run compose.sh ps` |
| `opaltakt.service` | `compose up -d` on boot / `compose down` on stop |
| `opaltakt-backup.timer` | Nightly `backup.sh` (01:30 UTC + up to 45 min random delay) |
| `/var/log/opaltakt/` | `bootstrap.log`, `backup.log` |

## Prerequisites

- A current Pulumi CLI (v3), Node.js ≥ 22, npm, AWS CLI v2, Docker with `buildx` (to push images).
- The [Session Manager plugin](https://docs.aws.amazon.com/systems-manager/latest/userguide/session-manager-working-with-install-plugin.html)
  for shell access — there is no SSH.
- AWS credentials for the target account. `pulumi up` needs to create and manage: VPC,
  subnet, internet gateway, route table, security groups, EC2 instance, EBS volume, Elastic IP; IAM role, instance profile, inline and attached
  role policies (including `iam:PassRole` for the instance role); S3 bucket and objects;
  ECR repositories; SSM parameters; CloudWatch log group and alarms; optionally an SNS
  topic. It also reads the public SSM parameter for the Amazon Linux AMI and calls
  `sts:GetCallerIdentity`. Releasing additionally needs `ssm:SendCommand` /
  `ssm:GetCommandInvocation` and ECR push.
- Quotas worth a glance in a fresh account: Elastic IPs per region, VPCs per region
  (when `createVpc: true`), running On-Demand vCPUs for the instance family.
- A DNS name you control. This project does not manage DNS: after the first `pulumi up`,
  point an `A` record for `opaltakt:domain` at the `publicIp` output. Caddy can only obtain
  its certificate once that record resolves.
- A Microsoft Entra app registration with redirect URI
  `https://<domain>/api/auth/callback` (see the root `README.md`).

```bash
cd infra
npm ci
npm run check     # typecheck + unit tests (Pulumi mocks, no AWS access) + shell syntax
```

## State backend

Pulumi state contains resource ids, the account id and — encrypted — the generated
secrets. **It must not live in this repository.** Pick one before creating the stack:

- **S3 backend with a KMS secrets provider (recommended for a company hand-over).** A
  private, versioned bucket in the organisation's account, and a KMS key so that access to
  secrets follows IAM instead of a shared passphrase:

  ```bash
  pulumi login 's3://<state-bucket>?region=<region>'
  pulumi stack init <stack> --secrets-provider 'awskms://alias/<key-alias>?region=<region>'
  ```

- **S3 (or local `file://`) backend with a passphrase.** Simpler; the passphrase
  (`PULUMI_CONFIG_PASSPHRASE`) then has to be handed over through a password manager.
- **Pulumi Cloud.** Works as well; state then lives with a third party.

Changing the secrets provider later is possible (`pulumi stack change-secrets-provider`),
moving state between backends too (`pulumi stack export` / `import`).

## Stack configuration stays private

`Pulumi.<stack>.yaml` holds the domain, e-mail addresses, CIDRs and tenant ids. Keep it
outside this checkout and pass it explicitly:

```bash
mkdir -p ~/private/opaltakt
cp Pulumi.example.yaml ~/private/opaltakt/Pulumi.prod.yaml   # then edit
export OSP_STACK_FILE=~/private/opaltakt/Pulumi.prod.yaml

pulumi preview --stack prod --config-file "$OSP_STACK_FILE"
pulumi config set opaltakt:appVersion 0.41.0 --stack prod --config-file "$OSP_STACK_FILE"
```

Every `pulumi` command that reads or writes config needs `--config-file`. As a second line
of defence the root `.gitignore` ignores `infra/Pulumi.*.yaml` (everything except
`Pulumi.yaml` and `Pulumi.example.yaml`).

### Config keys (namespace `opaltakt`)

| Key | Default | Meaning |
| --- | --- | --- |
| `domain` | *required* | Public host name; also `OSP_PUBLIC_URL=https://<domain>` |
| `acmeEmail` | *required* | Let's Encrypt contact |
| `appVersion` | `unreleased` | Image tag `bin/release.sh` deploys (a stack output — see [Release](#release)) |
| `instanceType` | `t4g.small` | The AMI architecture is derived from it |
| `rootVolumeGb` / `dataVolumeGb` | `20` / `20` | gp3, encrypted |
| `swapGb` | `2` | Swap file on the root volume; `0` disables |
| `createVpc` | `true` | `false` requires `vpcId` and `subnetId` (a public subnet) |
| `vpcCidr` | `10.42.0.0/24` | Only with `createVpc: true` |
| `allowedCidrs` | `["0.0.0.0/0"]` | Who may reach 80/443 (IPv4) |
| `backupRetentionDays` | `60` | Expiry of objects under `db/` |
| `alarmEmail` | – | Creates an SNS topic + e-mail subscription (confirm the e-mail!) |
| `appEnv` | `{}` | Extra **non-secret** API settings as plain SSM parameters, e.g. `OSP_ENTRA_TENANT_ID`, `OSP_ENTRA_CLIENT_ID`. Secret-looking names are refused. |
| `ecrNamespace` | – | Repository prefix, so two stacks can share an account and region |
| `shipLogs` | `true` | CloudWatch agent ships log files to the log group |
| `terminationProtection` | `true` | EC2 API termination protection |

Plus `aws:region` (required) and optionally `aws:profile`, `aws:allowedAccountIds` (a
guard against deploying into the wrong account).

## First deploy

```bash
# 1. Infrastructure. The instance boots and bootstraps itself (a few minutes).
pulumi up --stack prod --config-file "$OSP_STACK_FILE"

# 2. DNS: A record  <domain>  ->  $(pulumi stack output publicIp --stack prod)

# 3. The two operator-managed secrets (next section).

# 4. Build and push both images (build commands: ../deploy/README.md).
REGISTRY=$(pulumi stack output imageRegistry --stack prod)
aws ecr get-login-password --region "$(pulumi stack output region --stack prod)" \
  | docker login --username AWS --password-stdin "${REGISTRY%%/*}"
#    … docker buildx build --push -t "$REGISTRY/opaltakt-api:0.41.0" …
#    … docker buildx build --push -t "$REGISTRY/opaltakt-web:0.41.0" …

# 5. First release.
PULUMI_STACK=prod bin/release.sh
```

Check on the box at any time — no SSH key, no open port:

```bash
aws ssm start-session --target "$(pulumi stack output instanceId --stack prod)"
# then, on the instance:
sudo tail -n 50 /var/log/opaltakt/bootstrap.log
sudo opaltakt-run compose.sh ps
```

### Operator-managed secrets

`OSP_ENTRA_CLIENT_SECRET` and `OSP_VAULT_PASSPHRASE` are deliberately **not** managed by
Pulumi, so they never enter Pulumi state or config. Put them into Parameter Store by hand.
The value is read from a prompt and piped to the CLI — it appears neither in the shell
history nor in the process list:

```bash
PREFIX=$(pulumi stack output ssmPrefix --stack prod)      # /opaltakt/prod
REGION=$(pulumi stack output region --stack prod)

read -rs -p 'OSP_ENTRA_CLIENT_SECRET: ' V && echo && printf '%s' "$V" | \
  aws ssm put-parameter --region "$REGION" --name "$PREFIX/OSP_ENTRA_CLIENT_SECRET" \
    --type SecureString --overwrite --value file:///dev/stdin; unset V

read -rs -p 'OSP_VAULT_PASSPHRASE: ' V && echo && printf '%s' "$V" | \
  aws ssm put-parameter --region "$REGION" --name "$PREFIX/OSP_VAULT_PASSPHRASE" \
    --type SecureString --overwrite --value file:///dev/stdin; unset V
```

`OSP_VAULT_PASSPHRASE` is optional (without it a Planner unlocks the vault in the UI after
every restart). A value must not contain a single quote or a newline (`render-env.sh`
refuses it). After changing a parameter, run a release — or
`sudo opaltakt-run render-env.sh && sudo opaltakt-run compose.sh up -d` on the instance.

The instance role may read exactly `/opaltakt/<stack>/*`, and decrypt only through SSM and
only parameters under that path. The parameters use the account's default SSM key
(`alias/aws/ssm`); with a customer-managed key, add `kms:Decrypt` for the instance role to
that key's policy.

Generated by Pulumi (`SecureString`, values in encrypted state): `POSTGRES_PASSWORD`,
`OSP_DB_PASSWORD`, `OSP_SESSION_SECRET`. Note that the PostgreSQL passwords are applied
only when the database is first initialised — rotating them is a runbook step
(`../deploy/README.md`, "Secret rotation"), not just a `pulumi up`.

## Release

```bash
# 1. push the images for the new version (tags are immutable)
# 2. record the version and refresh the deploy files in S3
pulumi config set opaltakt:appVersion 0.42.0 --stack prod --config-file "$OSP_STACK_FILE"
pulumi up --stack prod --config-file "$OSP_STACK_FILE"
# 3. roll the instance
PULUMI_STACK=prod bin/release.sh
```

`bin/release.sh` sends one SSM Run Command (`AWS-RunShellScript`) —
`opaltakt-sync && opaltakt-run deploy.sh <version>` — waits for it and prints its output.
`deploy.sh` takes a backup, renders the env file from SSM, pulls, starts and waits for
health. The script takes everything from the environment, falling back to stack outputs:
`OSP_VERSION`, `OSP_INSTANCE_ID`, `AWS_REGION`, `PULUMI_STACK`, `OSP_RELEASE_TIMEOUT`.

`appVersion` changes no infrastructure: it is a stack output that `release.sh` hands to
`deploy.sh`. The running tag is recorded in the env file on the instance and changes only
through `deploy.sh` — a reboot never moves the stack to a different version.

## Rollback

```bash
OSP_VERSION=0.41.0 PULUMI_STACK=prod bin/release.sh
```

then set `opaltakt:appVersion` back so config and reality agree. If the newer version had
migrated the database schema, also restore the backup `deploy.sh` took before the release
(`sudo opaltakt-run restore.sh db/<key> --yes` in a Session Manager shell; see
`../deploy/README.md`). Infrastructure changes roll back the usual way: revert the config
or code and `pulumi up`.

## Operations notes

- **Patching.** `dnf-automatic` installs security updates daily (the instance tracks the
  `latest` Amazon Linux 2023 release). Kernel updates take effect at the next reboot —
  reboot deliberately now and then (`sudo systemctl reboot`; the stack comes back by
  itself).
- **Replacing the instance / new AMI.** A newer AMI never replaces the instance on its
  own (`ignoreChanges: ["ami"]`). To roll deliberately: take a backup, set
  `opaltakt:terminationProtection: false`, `pulumi up`, then
  `pulumi up --replace <instance URN>` (URN from `pulumi stack --show-urns`), set the
  protection back, and run `bin/release.sh` (a fresh root disk has no env file yet). The
  data volume and the Elastic IP are separate resources and survive; Caddy re-issues its
  certificate.
- **Growing the data volume.** Raise `dataVolumeGb`, `pulumi up`, then run
  `sudo opaltakt-sync` (or reboot) — the bootstrap grows the filesystem.
- **Logs.** With `shipLogs: true` the CloudWatch agent ships the containers' JSON log
  files (API incl. audit lines, Caddy access log, PostgreSQL), `/var/log/opaltakt/*.log`
  and `cloud-init-output.log` to the log group `/opaltakt/<stack>`. Not shipped (follow-up):
  the systemd journal and host metrics such as disk and memory usage — those need
  `cloudwatch:PutMetricData`, which has no resource-level scoping.
- **IPv6** is not configured (IPv4 only).

## Teardown

Destroying is deliberately not a one-liner. The data volume and the bucket are `protect`ed
*and* `retainOnDelete`: even after `pulumi destroy` they continue to exist (and cost).

```bash
# 1. take and download a final backup if the data matters
# 2. allow termination
pulumi config set opaltakt:terminationProtection false --stack prod --config-file "$OSP_STACK_FILE"
pulumi up --stack prod --config-file "$OSP_STACK_FILE"
# 3. empty the two ECR repositories (non-empty repositories are not deleted)
# 4. lift Pulumi's protection, then destroy
pulumi state unprotect --all --stack prod
pulumi destroy --stack prod --config-file "$OSP_STACK_FILE"
# 5. the retained EBS volume and S3 bucket are now unmanaged: delete them by hand in the
#    console/CLI once you are sure, plus the two hand-made SSM parameters.
```

## Moving to another account or region

Nothing in the program is account- or region-specific: the partition, account id and
region are looked up at run time, the AMI comes from AWS's public SSM parameter, and the
availability zone is the first one offering the instance type.

1. In the new account: create the state backend, a new stack and a private stack file
   (`aws:region`, optionally `aws:allowedAccountIds`), then `pulumi up`.
2. Push the images to the new ECR repositories; put the two operator-managed secrets.
3. Copy the latest dump from the old bucket's `db/` prefix into the new bucket's `db/`.
4. `bin/release.sh`, then restore: `sudo opaltakt-run restore.sh db/<key> --yes`.
   (The new stack generates new database passwords; the restore runs with `--no-owner`.)
5. Lower the DNS TTL beforehand, switch the `A` record to the new `publicIp`, verify,
   then tear the old stack down.

## Cost notes

No prices are quoted here — they differ by region and change; check the AWS pricing pages
or the pricing calculator. What you pay for, roughly in order of size:

- the instance, around the clock;
- the public IPv4 address (billed hourly whether or not it is attached);
- two gp3 volumes (root + data), and the retained data volume after a destroy;
- S3 storage for backups — bounded by `backupRetentionDays` plus 30 days of non-current
  versions — and ECR storage for at most 15 images per repository (the API image carries
  Chromium and is the large one);
- CloudWatch Logs ingestion and storage (90 days) when `shipLogs` is on, two alarms, and
  SSM parameters (standard tier);
- data transfer out to the internet.

Burstable instance types (`t3`, `t4g`, …) launch in *unlimited* credit mode by default:
sustained high CPU is billed as surplus credits rather than throttled. The CPU alarm is
the signal to look at.

## Tests

`npm test` runs the program against Pulumi mocks (no AWS access, no credentials) and
asserts the security properties: only 80/443 open and no SSH; bucket versioning,
encryption, public-access blocks, TLS-only policy and lifecycle; encrypted volumes;
IMDSv2 with hop limit 1; no IAM statement with `Resource: "*"` outside the allow-list in
`src/policies.ts`; generated secrets only as `SecureString` and never in user data or any
uploaded file; plus repository-hygiene checks (no account ids, ARNs, regions or
non-documentation IPs in this directory).
