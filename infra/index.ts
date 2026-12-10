import { loadConfig } from "./src/config";
import { createStack } from "./src/stack";

const outputs = createStack(loadConfig());

// Contract §9 outputs.
export const publicIp = outputs.publicIp;
export const instanceId = outputs.instanceId;
export const ecrApiRepositoryUrl = outputs.ecrApiRepositoryUrl;
export const ecrWebRepositoryUrl = outputs.ecrWebRepositoryUrl;
export const backupBucketName = outputs.backupBucketName;
export const ssmPrefix = outputs.ssmPrefix;

// Convenience outputs used by bin/release.sh and the README.
export const imageRegistry = outputs.imageRegistry;
export const logGroupName = outputs.logGroupName;
export const dataVolumeId = outputs.dataVolumeId;
export const availabilityZone = outputs.availabilityZone;
export const region = outputs.region;
export const appVersion = outputs.appVersion;
export const domain = outputs.domain;
