import * as pulumi from "@pulumi/pulumi";

import { StackConfig } from "../src/config";
import { StackOutputs, createStack } from "../src/stack";

/** Fake values — documentation ranges / obviously synthetic ids only. */
export const FAKE = {
  accountId: "123456789012",
  region: "eu-test-1",
  volumeId: "vol-0123456789abcdef0",
  publicIp: "192.0.2.10",
  secrets: {
    postgres: "MOCKSECRETpostgresPASSWORDvalue0001",
    db: "MOCKSECRETdbPASSWORDvalue0002",
    session: "TU9DS1NFQ1JFVHNlc3Npb25CWVRFU3ZhbHVlMDAwMw==",
  },
};

export interface Recorded {
  type: string;
  name: string;
  inputs: Record<string, any>;
  opts: pulumi.ResourceOptions;
}

const SECRET_SIG = "4dabf18193072939515e22adb298388d";

/** Strip Pulumi's secret envelopes so assertions see plain values. */
function unwrap(value: any): any {
  if (Array.isArray(value)) return value.map(unwrap);
  if (value && typeof value === "object") {
    if (value[SECRET_SIG] !== undefined && "value" in value) return unwrap(value.value);
    return Object.fromEntries(Object.entries(value).map(([k, v]) => [k, unwrap(v)]));
  }
  return value;
}

const registered: { type: string; name: string; inputs: Record<string, any> }[] = [];
const options = new Map<string, pulumi.ResourceOptions>();

pulumi.runtime.setMocks(
  {
    newResource(args: pulumi.runtime.MockResourceArgs): { id: string; state: Record<string, any> } {
      const inputs = unwrap(args.inputs);
      registered.push({ type: args.type, name: args.name, inputs });
      const state: Record<string, any> = { ...args.inputs };
      switch (args.type) {
        case "aws:s3/bucket:Bucket":
          state.bucket = args.name;
          state.arn = `arn:aws:s3:::${args.name}`;
          break;
        case "aws:ecr/repository:Repository":
          state.arn = `arn:aws:ecr:${FAKE.region}:${FAKE.accountId}:repository/${inputs.name}`;
          state.repositoryUrl = `${FAKE.accountId}.dkr.ecr.${FAKE.region}.amazonaws.com/${inputs.name}`;
          break;
        case "aws:cloudwatch/logGroup:LogGroup":
          state.arn = `arn:aws:logs:${FAKE.region}:${FAKE.accountId}:log-group:${inputs.name}`;
          break;
        case "aws:ebs/volume:Volume":
          return { id: FAKE.volumeId, state };
        case "aws:ec2/eip:Eip":
          state.publicIp = FAKE.publicIp;
          break;
        case "aws:sns/topic:Topic":
          state.arn = `arn:aws:sns:${FAKE.region}:${FAKE.accountId}:${args.name}`;
          break;
        case "random:index/randomPassword:RandomPassword":
          state.result = args.name.includes("postgres") ? FAKE.secrets.postgres : FAKE.secrets.db;
          break;
        case "random:index/randomBytes:RandomBytes":
          state.base64 = FAKE.secrets.session;
          break;
      }
      return { id: `${args.name}-id`, state };
    },
    call(args: pulumi.runtime.MockCallArgs): Record<string, any> {
      switch (args.token) {
        case "aws:index/getPartition:getPartition":
          return { partition: "aws", dnsSuffix: "amazonaws.com" };
        case "aws:index/getCallerIdentity:getCallerIdentity":
          return { accountId: FAKE.accountId };
        case "aws:index/getRegion:getRegion":
          return { region: FAKE.region, name: FAKE.region };
        case "aws:ec2/getInstanceType:getInstanceType":
          return {
            supportedArchitectures: /^[a-z]+\d+g[a-z]*\./.test(args.inputs.instanceType) ? ["arm64"] : ["x86_64"],
          };
        case "aws:ec2/getAmi:getAmi": {
          const filters = args.inputs.filters as { name: string; values: string[] }[];
          const archOf = filters.find((f) => f.name === "architecture")!.values[0];
          return { id: `ami-al2023-${archOf}`, architecture: archOf };
        }
        case "aws:ec2/getInstanceTypeOfferings:getInstanceTypeOfferings":
          return { locations: [`${FAKE.region}b`, `${FAKE.region}a`] };
        case "aws:ec2/getSubnet:getSubnet":
          return { id: args.inputs.id, availabilityZone: `${FAKE.region}c` };
        default:
          throw new Error(`unmocked invoke: ${args.token}`);
      }
    },
  },
  "opaltakt",
  "test",
);

export function baseConfig(overrides: Partial<StackConfig> = {}): StackConfig {
  return {
    stack: "test",
    region: FAKE.region,
    domain: "opaltakt.example.com",
    acmeEmail: "ops@example.com",
    instanceType: "t4g.small",
    rootVolumeGb: 20,
    dataVolumeGb: 20,
    createVpc: true,
    vpcCidr: "10.42.0.0/24",
    allowedCidrs: ["0.0.0.0/0"],
    backupRetentionDays: 60,
    appVersion: "0.41.0",
    swapGb: 2,
    appEnv: {},
    shipLogs: true,
    terminationProtection: true,
    deployDir: "../deploy",
    ...overrides,
  };
}

export function value<T>(output: pulumi.Output<T>): Promise<T> {
  return new Promise((resolve) => output.apply(resolve));
}

async function settle(): Promise<void> {
  let last = -1;
  let stable = 0;
  while (stable < 5) {
    await new Promise((resolve) => setTimeout(resolve, 20));
    if (registered.length === last) stable += 1;
    else stable = 0;
    last = registered.length;
  }
}

export interface Deployment {
  resources: Recorded[];
  outputs: { [K in keyof StackOutputs]: StackOutputs[K] extends pulumi.Output<infer T> ? T : never };
  ofType(type: string): Recorded[];
  one(type: string, nameEndsWith?: string): Recorded;
}

/** Run the program against the mocks and return every resource with inputs + options. */
export async function deploy(overrides: Partial<StackConfig> = {}): Promise<Deployment> {
  const cfg = baseConfig(overrides);
  registered.length = 0;
  options.clear();
  const outputs = createStack(cfg, {
    transformations: [
      (args) => {
        options.set(`${args.type}::${args.name}`, args.opts);
        return undefined;
      },
    ],
  });
  const resolved: Record<string, unknown> = {};
  for (const [key, output] of Object.entries(outputs)) {
    resolved[key] = await value(output as pulumi.Output<unknown>);
  }
  await settle();
  const resources: Recorded[] = registered
    .filter((r) => !r.type.startsWith("pulumi:providers:"))
    .map((r) => ({ ...r, opts: options.get(`${r.type}::${r.name}`) ?? {} }));
  const provider = registered.find((r) => r.type === "pulumi:providers:aws");
  if (provider) resources.push({ ...provider, opts: {} });
  const ofType = (type: string): Recorded[] => resources.filter((r) => r.type === type);
  return {
    resources,
    outputs: resolved as Deployment["outputs"],
    ofType,
    one(type: string, nameEndsWith?: string): Recorded {
      const found = ofType(type).filter((r) => !nameEndsWith || r.name.endsWith(nameEndsWith));
      if (found.length !== 1) {
        throw new Error(`expected exactly one ${type}${nameEndsWith ? ` (*${nameEndsWith})` : ""}, found ${found.length}`);
      }
      return found[0];
    },
  };
}
