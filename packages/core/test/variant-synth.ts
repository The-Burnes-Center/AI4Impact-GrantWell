import { spawnSync } from "node:child_process";
import * as fs from "node:fs";
import * as os from "node:os";
import * as path from "node:path";
import { ENVS, PLACEHOLDER_SECRETS, appDir, synthContext } from "../scripts/synth-ci.mjs";
import type { InstanceConfig } from "../lib/config/instance-config";

export type Resource = { Type: string; Properties?: any };

/** The text of each synthesized template in `dir`, by file name. */
export const templatesIn = (dir: string): Record<string, string> =>
  Object.fromEntries(
    fs
      .readdirSync(dir)
      .filter((f) => f.endsWith(".template.json"))
      .map((f) => [f, fs.readFileSync(path.join(dir, f), "utf8")])
  );

export const resourcesIn = (dir: string): Record<string, Resource> =>
  Object.assign({}, ...Object.values(templatesIn(dir)).map((t) => JSON.parse(t).Resources ?? {}));

/** Every resource in `dir`, keeping a logical ID that two templates both use. */
export const resourceListIn = (dir: string): Resource[] =>
  Object.values(templatesIn(dir)).flatMap((t) => Object.values(JSON.parse(t).Resources ?? {}) as Resource[]);

let genericInstances: InstanceConfig[] | undefined;

/** Loads Generic's config/instances.ts; await it in beforeAll before calling configFor. */
export async function loadGenericInstances(): Promise<void> {
  genericInstances ??= (await import(path.join(appDir, "config", "instances.ts"))).instances as InstanceConfig[];
}

export function configFor(env: keyof typeof ENVS): InstanceConfig {
  if (!genericInstances) throw new Error("await loadGenericInstances() in beforeAll first");
  return genericInstances.find((i) => i.aws.environment === ENVS[env].ENVIRONMENT)!;
}

export const ofType = (all: Record<string, Resource>, type: string) => Object.entries(all).filter(([, r]) => r.Type === type);
export const functionsIn = (all: Record<string, Resource>) => ofType(all, "AWS::Lambda::Function");
/** The function whose logical ID starts with `prefix`. */
export const fn = (all: Record<string, Resource>, prefix: string) => functionsIn(all).find(([id]) => id.startsWith(prefix))![1];
export const vars = (r: Resource) => r.Properties.Environment?.Variables ?? {};

/** The IAM statements attached to `f`'s role. */
export const roleStatements = (all: Record<string, Resource>, f: Resource): any[] => {
  const roleRef = f.Properties.Role["Fn::GetAtt"][0];
  return Object.values(all)
    .filter((p) => p.Type === "AWS::IAM::Policy" && p.Properties.Roles.some((r: any) => r.Ref === roleRef))
    .flatMap((p) => p.Properties.PolicyDocument.Statement);
};
export const actionsOf = (all: Record<string, Resource>, f: Resource) =>
  roleStatements(all, f).flatMap((s: any) => [s.Action].flat());

/**
 * Synthesizes Generic dev with its config passed through `transform` (TypeScript, applied to each
 * instance as `i`), and returns the output directory. `env` replaces the placeholder secrets.
 */
export function synthVariant(transform: string, env: Record<string, string | undefined> = {}): string {
  const dir = fs.mkdtempSync(path.join(os.tmpdir(), "gw-variant-"));
  // bin/ is copied: Node resolves a symlinked bin/app.ts to its real path and would load Generic's config.
  fs.cpSync(path.join(appDir, "bin"), path.join(dir, "bin"), { recursive: true });
  for (const f of ["cdk.json", "package.json", "tsconfig.json", "public", "node_modules"]) {
    fs.symlinkSync(path.join(appDir, f), path.join(dir, f));
  }
  fs.mkdirSync(path.join(dir, "config"));
  fs.writeFileSync(
    path.join(dir, "config", "instances.ts"),
    `import type { InstanceConfig } from "grantwell-core";\n` +
      `import { instances as generic } from ${JSON.stringify(path.join(appDir, "config", "instances"))};\n` +
      `export const instances: InstanceConfig[] = generic.map((i) => (${transform}) as InstanceConfig);\n`
  );
  const out = path.join(dir, "cdk.out");
  const cdkJson = JSON.parse(fs.readFileSync(path.join(appDir, "cdk.json"), "utf8"));
  const secrets: Record<string, string | undefined> = { ...PLACEHOLDER_SECRETS, ...env };
  const childEnv: Record<string, string | undefined> = {
    ...process.env,
    ENVIRONMENT: ENVS.dev.ENVIRONMENT,
    CDK_OUTDIR: out,
    CDK_CONTEXT_JSON: synthContext(cdkJson),
  };
  for (const [k, v] of Object.entries(secrets)) {
    if (v === undefined) delete childEnv[k];
    else childEnv[k] = v;
  }
  const result = spawnSync(cdkJson.app, { shell: true, cwd: dir, stdio: ["ignore", "ignore", "inherit"], env: childEnv });
  if (result.status !== 0) throw new Error(`variant synth failed (${result.status})`);
  return out;
}

export function stagedInstance(out: string): any {
  const staged = fs
    .readdirSync(out, { recursive: true, encoding: "utf8" })
    .find((f) => f.endsWith(path.join("generated", "instance.json")));
  if (!staged) throw new Error("no staged instance.json");
  return JSON.parse(fs.readFileSync(path.join(out, staged), "utf8"));
}
