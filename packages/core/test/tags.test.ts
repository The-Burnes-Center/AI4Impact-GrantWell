// Pins the core tags every resource and stack carries.
import * as fs from "node:fs";
import * as path from "node:path";
import { beforeAll, describe, expect, it } from "vitest";
import { ENVS, outDir } from "../scripts/synth-ci.mjs";
import { coreTags, validateInstanceConfig } from "../lib/config/instance-config";
import { configFor, loadGenericInstances, templatesIn, type Resource } from "./variant-synth";

type Tag = { Key?: string; Value?: string; key?: string; value?: string };

beforeAll(loadGenericInstances);

const tagMap = (tags: Tag[] | Record<string, string>): Record<string, string> =>
  Array.isArray(tags) ? Object.fromEntries(tags.map((t) => [t.Key ?? t.key, t.Value ?? t.value])) : tags;

const templates = (env: keyof typeof ENVS): Record<string, Record<string, Resource>> =>
  Object.fromEntries(Object.entries(templatesIn(outDir(env))).map(([f, t]) => [f, JSON.parse(t).Resources ?? {}]));

for (const env of Object.keys(ENVS) as (keyof typeof ENVS)[]) {
  describe(`${env} tags`, () => {
    it("puts exactly the core tags plus config.tags on every tagged resource", () => {
      const config = configFor(env);
      const expected = { ...config.tags, ...coreTags(config) };
      const wrong: string[] = [];
      for (const [file, resources] of Object.entries(templates(env))) {
        for (const [id, r] of Object.entries(resources)) {
          const tags = r.Properties?.Tags ?? r.Properties?.UserPoolTags;
          if (!tags) continue;
          const own = Object.fromEntries(
            Object.entries(tagMap(tags)).filter(([k]) => !k.startsWith("aws-cdk:") && k !== "Component")
          );
          if (JSON.stringify(own, Object.keys(own).sort()) !== JSON.stringify(expected, Object.keys(expected).sort())) {
            wrong.push(`${file} ${id}: ${JSON.stringify(own)}`);
          }
        }
      }
      expect(wrong).toEqual([]);
    });

    it("tags every stack with the core tags plus config.tags", () => {
      const config = configFor(env);
      const manifest = JSON.parse(fs.readFileSync(path.join(outDir(env), "manifest.json"), "utf8"));
      const stacks = Object.values<any>(manifest.artifacts).filter((a) => a.type === "aws:cloudformation:stack");
      expect(stacks.length).toBeGreaterThan(0);
      for (const stack of stacks) expect(stack.properties.tags).toEqual({ ...config.tags, ...coreTags(config) });
    });
  });
}

describe("validateInstanceConfig", () => {
  it.each(["Project", "Instance", "Stage"])("rejects %s in config.tags", (key) => {
    const config = { ...configFor("dev"), tags: { [key]: "x" } };
    expect(() => validateInstanceConfig(config)).toThrow(`tags must not set ${key}`);
  });
});
