/**
 * IAM / resource policy documents as pure functions of already-resolved strings, so the
 * unit tests can assert on exactly what is deployed.
 *
 * Rule of the house: every statement names exact resource ARNs. `Resource: "*"` appears
 * only where the AWS API offers no resource-level permission; each such statement carries
 * a `Sid` listed in {@link WILDCARD_RESOURCE_SIDS} and a comment explaining why.
 */

export interface PolicyStatement {
  Sid: string;
  Effect: "Allow" | "Deny";
  Action: string | string[];
  Resource: string | string[];
  Principal?: unknown;
  Condition?: Record<string, Record<string, string | string[]>>;
}

export interface PolicyDocument {
  Version: "2012-10-17";
  Statement: PolicyStatement[];
}

/** The complete allow-list of statements that may use `Resource: "*"`. */
export const WILDCARD_RESOURCE_SIDS: readonly string[] = ["EcrAuthorizationToken"];

/** Bucket prefixes. The instance may write only under `db/`. */
export const BACKUP_PREFIX = "db/";
export const DEPLOY_PREFIX = "deploy/";
export const HOST_PREFIX = "host/";

function doc(...Statement: PolicyStatement[]): PolicyDocument {
  return { Version: "2012-10-17", Statement };
}

export function ec2AssumeRolePolicy(): object {
  return {
    Version: "2012-10-17",
    Statement: [
      {
        Effect: "Allow",
        Principal: { Service: "ec2.amazonaws.com" },
        Action: "sts:AssumeRole",
      },
    ],
  };
}

/** Pull (never push) from the stack's two repositories. */
export function ecrPullPolicy(repositoryArns: string[]): PolicyDocument {
  return doc(
    {
      // ecr:GetAuthorizationToken does not support resource-level permissions; AWS
      // requires "*". The token only authenticates — what can be pulled is decided by
      // the statement below.
      Sid: "EcrAuthorizationToken",
      Effect: "Allow",
      Action: "ecr:GetAuthorizationToken",
      Resource: "*",
    },
    {
      Sid: "EcrPullStackRepositories",
      Effect: "Allow",
      Action: ["ecr:BatchCheckLayerAvailability", "ecr:BatchGetImage", "ecr:GetDownloadUrlForLayer"],
      Resource: repositoryArns,
    },
  );
}

/**
 * Backups: read + write under `db/` (no delete — a compromised box cannot destroy
 * backups; overwrites are covered by bucket versioning). Deploy/host files: read only,
 * because whoever can write them runs code as root on the instance.
 */
export function bucketAccessPolicy(bucketArn: string): PolicyDocument {
  return doc(
    {
      Sid: "ListStackPrefixes",
      Effect: "Allow",
      Action: "s3:ListBucket",
      Resource: bucketArn,
      Condition: {
        StringLike: { "s3:prefix": [`${BACKUP_PREFIX}*`, `${DEPLOY_PREFIX}*`, `${HOST_PREFIX}*`] },
      },
    },
    {
      Sid: "ReadWriteBackups",
      Effect: "Allow",
      // AbortMultipartUpload lets a failed streamed upload (pg_dump | aws s3 cp -) clean up.
      Action: ["s3:GetObject", "s3:PutObject", "s3:AbortMultipartUpload"],
      Resource: `${bucketArn}/${BACKUP_PREFIX}*`,
    },
    {
      Sid: "ReadDeployFiles",
      Effect: "Allow",
      Action: "s3:GetObject",
      Resource: [`${bucketArn}/${DEPLOY_PREFIX}*`, `${bucketArn}/${HOST_PREFIX}*`],
    },
  );
}

export interface ParameterPolicyInput {
  partition: string;
  dnsSuffix: string;
  region: string;
  accountId: string;
  /** e.g. `/opaltakt/prod` — no trailing slash. */
  ssmPrefix: string;
}

/** Read the stack's parameters (and nothing else), including SecureString decryption. */
export function parameterReadPolicy(i: ParameterPolicyInput): PolicyDocument {
  const prefixArn = `arn:${i.partition}:ssm:${i.region}:${i.accountId}:parameter${i.ssmPrefix}`;
  return doc(
    {
      Sid: "ReadStackParameters",
      Effect: "Allow",
      Action: ["ssm:GetParametersByPath", "ssm:GetParameter"],
      Resource: [prefixArn, `${prefixArn}/*`],
    },
    {
      // SecureString values are encrypted with a KMS key of this account and region
      // (by default the AWS-managed `alias/aws/ssm`, whose key id is not known before the
      // first SecureString exists, hence `key/*`). The grant is nevertheless narrow:
      // decryption is only possible *through* SSM, and only for ciphertexts whose
      // encryption context names a parameter under this stack's prefix.
      Sid: "DecryptStackParametersViaSsm",
      Effect: "Allow",
      Action: "kms:Decrypt",
      Resource: `arn:${i.partition}:kms:${i.region}:${i.accountId}:key/*`,
      Condition: {
        StringEquals: { "kms:ViaService": `ssm.${i.region}.${i.dnsSuffix}` },
        StringLike: { "kms:EncryptionContext:PARAMETER_ARN": `${prefixArn}/*` },
      },
    },
  );
}

/** Write to the stack's log group only (CloudWatch agent, `logs` section only). */
export function logsWritePolicy(logGroupArn: string): PolicyDocument {
  const arn = logGroupArn.replace(/:\*$/, "");
  return doc({
    Sid: "WriteStackLogGroup",
    Effect: "Allow",
    Action: ["logs:CreateLogStream", "logs:PutLogEvents", "logs:DescribeLogStreams"],
    // The group itself (DescribeLogStreams) and everything inside it (its streams).
    Resource: [arn, `${arn}:*`],
  });
}

/** Bucket policy: refuse anything that is not TLS 1.2+. */
export function bucketTlsOnlyPolicy(bucketArn: string): PolicyDocument {
  const resources = [bucketArn, `${bucketArn}/*`];
  return doc(
    {
      Sid: "DenyInsecureTransport",
      Effect: "Deny",
      Principal: "*",
      Action: "s3:*",
      Resource: resources,
      Condition: { Bool: { "aws:SecureTransport": "false" } },
    },
    {
      Sid: "DenyOldTls",
      Effect: "Deny",
      Principal: "*",
      Action: "s3:*",
      Resource: resources,
      Condition: { NumericLessThan: { "s3:TlsVersion": "1.2" } },
    },
  );
}

/** ECR lifecycle: keep the newest `keep` images, tagged or not. */
export function ecrLifecyclePolicy(keep: number): object {
  return {
    rules: [
      {
        rulePriority: 1,
        description: `Keep the last ${keep} images`,
        selection: { tagStatus: "any", countType: "imageCountMoreThan", countNumber: keep },
        action: { type: "expire" },
      },
    ],
  };
}
