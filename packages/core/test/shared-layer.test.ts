// A function whose code imports grantwell-shared dies at init without the layer, and the handler
// tests can't see it: they resolve the package from the source tree.
import * as fs from "node:fs";
import * as path from "node:path";
import { describe, expect, it } from "vitest";
import { ENVS, outDir } from "../scripts/synth-ci.mjs";
import { templatesIn, type Resource } from "./variant-synth";

const stripComments = (src: string) => src.replace(/\/\*[\s\S]*?\*\//g, "").replace(/^[ \t]*\/\/.*$/gm, "");

/** Every module specifier `file` and the relative files it imports load. */
function importsFrom(file: string, seen = new Set<string>()): Set<string> {
  const specs = new Set<string>();
  if (seen.has(file)) return specs;
  seen.add(file);
  const src = stripComments(fs.readFileSync(file, "utf8"));
  for (const m of src.matchAll(/\bfrom\s*["']([^"']+)["']|\bimport\s*["']([^"']+)["']|\bimport\s*\(\s*["']([^"']+)["']\s*\)/g)) {
    const spec = m[1] ?? m[2] ?? m[3];
    if (!spec.startsWith(".")) {
      specs.add(spec);
      continue;
    }
    const target = path.resolve(path.dirname(file), spec);
    if (fs.existsSync(target)) for (const s of importsFrom(target, seen)) specs.add(s);
  }
  return specs;
}

function handlerFile(dir: string, handler: string): string | undefined {
  const base = path.join(dir, handler.slice(0, handler.lastIndexOf(".")));
  return [".mjs", ".js"].map((ext) => base + ext).find((f) => fs.existsSync(f));
}

for (const env of Object.keys(ENVS) as (keyof typeof ENVS)[]) {
  describe(`${env} grantwell-shared layer`, () => {
    const dir = outDir(env);
    const functions = Object.values(templatesIn(dir)).flatMap((t) =>
      Object.entries(JSON.parse(t).Resources ?? {}).filter(([, r]) => (r as Resource).Type === "AWS::Lambda::Function")
    ) as [string, Resource][];

    it("is attached to every function whose code imports grantwell-shared", () => {
      const checked: string[] = [];
      const missing: string[] = [];
      for (const [id, fn] of functions) {
        const key: unknown = fn.Properties.Code?.S3Key;
        if (typeof key !== "string" || !fn.Properties.Handler) continue;
        const file = handlerFile(path.join(dir, `asset.${key.replace(/\.zip$/, "")}`), fn.Properties.Handler);
        if (!file || !importsFrom(file).has("grantwell-shared")) continue;
        checked.push(id);
        if (!JSON.stringify(fn.Properties.Layers ?? []).includes("JsSharedLayer")) missing.push(id);
      }
      expect(checked.length).toBeGreaterThan(20);
      expect(missing).toEqual([]);
    });
  });
}
