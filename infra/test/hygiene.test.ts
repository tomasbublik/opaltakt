import assert from "node:assert/strict";
import { execFileSync } from "node:child_process";
import * as fs from "node:fs";
import * as path from "node:path";
import { describe, test } from "node:test";

const ROOT = path.resolve(__dirname, "..");

function sourceFiles(): string[] {
  const out: string[] = [];
  const walk = (dir: string): void => {
    for (const entry of fs.readdirSync(dir, { withFileTypes: true })) {
      if (entry.name === "node_modules" || entry.name === "package-lock.json") continue;
      // Real stack files are git-ignored and may legitimately hold real values.
      if (/^Pulumi\..+\.yaml$/.test(entry.name) && entry.name !== "Pulumi.example.yaml") continue;
      const abs = path.join(dir, entry.name);
      if (entry.isDirectory()) walk(abs);
      else out.push(abs);
    }
  };
  walk(ROOT);
  return out;
}

const read = (rel: string): string => fs.readFileSync(path.join(ROOT, rel), "utf8");

describe("public-repository hygiene", () => {
  const files = sourceFiles();

  test("no account id, access key, real IP or hard-coded partition outside test fixtures", () => {
    for (const file of files) {
      const rel = path.relative(ROOT, file);
      const text = fs.readFileSync(file, "utf8");
      assert.doesNotMatch(text, /\b(AKIA|ASIA)[A-Z0-9]{16}\b/, `${rel}: access key id`);
      // 123456789012 is AWS's documentation account id; all-zero is the tail of a nil UUID.
      for (const m of text.match(/\b\d{12}\b/g) ?? []) {
        assert.match(m, /^(123456789012|000000000000)$/, `${rel}: 12-digit number ${m}`);
      }
      for (const m of text.match(/\b\d{1,3}\.\d{1,3}\.\d{1,3}\.\d{1,3}\b/g) ?? []) {
        // Allowed: any-address, private VPC default, RFC 5737 documentation ranges.
        assert.match(m, /^(0\.0\.0\.0|10\.42\.0\.0|192\.0\.2\.\d+|198\.51\.100\.\d+|203\.0\.113\.\d+)$/, `${rel}: IP ${m}`);
      }
      if (!rel.startsWith("test" + path.sep)) {
        assert.doesNotMatch(text, /arn:aws[a-z-]*:/, `${rel}: hard-coded ARN partition`);
        assert.doesNotMatch(text, /\b[a-z]{2}-(north|south|east|west|central)[a-z]*-\d\b/, `${rel}: hard-coded region`);
      }
    }
  });

  test("the example stack file uses placeholders only", () => {
    const example = read("Pulumi.example.yaml");
    assert.match(example, /opaltakt:domain: opaltakt\.example\.com/);
    for (const m of example.match(/[\w.+-]+@[\w.-]+/g) ?? []) assert.match(m, /@example\.(com|org|net)$/);
    assert.doesNotMatch(example, /secure:/);
  });

  test("real stack files are git-ignored, the example is not", () => {
    const ignore = fs.readFileSync(path.join(ROOT, "..", ".gitignore"), "utf8");
    assert.match(ignore, /^\/infra\/Pulumi\.\*\.yaml$/m);
    assert.match(ignore, /^!\/infra\/Pulumi\.example\.yaml$/m);
  });
});

describe("host scripts", () => {
  test("every shell script parses", () => {
    for (const rel of ["host/bootstrap.sh", "host/opaltakt-sync", "host/opaltakt-run", "bin/release.sh"]) {
      execFileSync("bash", ["-n", path.join(ROOT, rel)]);
    }
  });

  test("bootstrap formats the data volume only when it is provably blank", () => {
    const text = read("host/bootstrap.sh");
    assert.equal(text.match(/^\s*mkfs\.\w+ /gm)?.length, 1, "exactly one mkfs call");
    const mkfs = text.indexOf("mkfs.xfs -L");
    const guard = text.indexOf('if [[ -z "$fstype" ]]; then');
    const blkid = text.indexOf('blkid -o value -s TYPE "$dev"');
    assert.ok(blkid > 0 && guard > blkid && mkfs > guard, "mkfs must sit behind the blkid check");
    assert.match(text, /refusing to format/);
    // Resolved through the NVMe serial (volume id), not a guessed device name.
    assert.match(text, /nvme-Amazon_Elastic_Block_Store_\$\{serial\}/);
  });

  test("bootstrap and units cover the required host setup", () => {
    const text = read("host/bootstrap.sh");
    for (const needle of ["dnf-automatic.timer", "swapon", "docker-daemon.json", "disable --now sshd", "opaltakt-backup.timer", "RequiresMountsFor"]) {
      assert.ok(text.includes(needle), `bootstrap.sh: ${needle}`);
    }
    assert.match(read("host/opaltakt-backup.timer"), /RandomizedDelaySec=/);
    assert.match(read("host/opaltakt-backup.timer"), /OnCalendar=/);
    assert.match(read("host/dnf-automatic.conf"), /upgrade_type = security/);
    assert.match(read("host/dnf-automatic.conf"), /apply_updates = yes/);
    const daemon = JSON.parse(read("host/docker-daemon.json"));
    assert.equal(daemon["log-driver"], "json-file");
    assert.ok(daemon["log-opts"]["max-size"] && daemon["log-opts"]["max-file"]);
  });

  test("no host file carries a secret-looking assignment", () => {
    for (const name of fs.readdirSync(path.join(ROOT, "host"))) {
      const text = read(path.join("host", name));
      assert.doesNotMatch(text, /(PASSWORD|SECRET|PASSPHRASE|TOKEN)=\S/, name);
    }
  });
});
