// Permissions, names and routes the synthesized templates must keep.
import * as fs from "node:fs";
import * as path from "node:path";
import { describe, expect, it } from "vitest";
import { ENVS, outDir } from "../scripts/synth-ci.mjs";
import { fn, ofType, resourcesIn, roleStatements, vars } from "./variant-synth";

for (const env of Object.keys(ENVS) as (keyof typeof ENVS)[]) {
  describe(`${env} infrastructure wiring`, () => {
    const all = resourcesIn(outDir(env));
    const stackName = ENVS[env].STACK_NAME;

    it("lets chat invoke only its own models, not every Bedrock model", () => {
      const bedrock = roleStatements(all, fn(all, "ChatbotAPIChatHandlerFunction")).filter((s) =>
        [s.Action].flat().some((a: string) => a.startsWith("bedrock:"))
      );
      expect(bedrock).toHaveLength(1);
      expect([bedrock[0].Action].flat().sort()).toEqual(["bedrock:InvokeModel", "bedrock:InvokeModelWithResponseStream"]);
      const resources = [bedrock[0].Resource].flat().map((r) => JSON.stringify(r));
      expect(resources).not.toContain('"*"');
      for (const profile of ["SonnetChatInferenceProfile", "SonnetChatVerifyInferenceProfile", "HaikuNofoInferenceProfile"]) {
        expect(resources.some((r) => r.includes(profile)), profile).toBe(true);
      }
      expect(resources.filter((r) => r.includes('"InferenceProfileArn"'))).toHaveLength(3);
      for (const model of ["sonnet", "haiku"]) {
        expect(resources).toContain(`"arn:aws:bedrock:*::foundation-model/anthropic.claude-${model}-5-5"`);
        expect(resources.some((r) => r.includes(`:inference-profile/us.anthropic.claude-${model}-5-5`)), model).toBe(true);
      }
    });

    it("lets promote-copy delete only objects, in the grant and artifacts buckets, to undo a failed copy", () => {
      const deletes = roleStatements(all, fn(all, "ChatbotAPINofoPromoteCopyFunction")).filter((s) =>
        [s.Action].flat().includes("s3:DeleteObject")
      );
      for (const s of deletes) expect([s.Action].flat()).toEqual(["s3:DeleteObject"]);
      const resources = deletes.flatMap((s) => [s.Resource].flat());
      expect(resources).toHaveLength(2);
      for (const bucket of ["ffioNofosDownloadBucket", "GrantArtifactsBucket"]) {
        const objects = resources.filter((r) => r["Fn::Join"]?.[1]?.[0]?.["Fn::GetAtt"]?.[0]?.includes(bucket));
        expect(objects.map((r) => r["Fn::Join"][1][1]), bucket).toEqual(["/*"]);
      }
    });

    it("keeps each renamed env var's old name, with the same value, for code deployed before the rename", () => {
      const pairs: [string, string, string][] = [
        ["ChatbotAPISessionHandlerFunction", "CHAT_HISTORY_TABLE_NAME", "DDB_TABLE_NAME"],
        ["ChatbotAPIDownloadS3FilesHandlerFunction", "BUCKET", "NOFO_BUCKET"],
        ["ChatbotAPIAIGrantSearchFunction", "ARTIFACTS_BUCKET", "SEARCH_INDEX_BUCKET"],
        ["ApplicationPdfGeneratorFunction", "DRAFT_GENERATION_JOBS_TABLE_NAME", "EXPORT_JOBS_TABLE_NAME"],
        ...["NotificationDigestFunction", "ProcessingQueueEmailFunction"].flatMap((f) =>
          [
            ["BRAND_APP_NAME", "DIGEST_APP_NAME"],
            ["BRAND_COLOR", "DIGEST_BRAND_COLOR"],
            ["BRAND_LOGO_URL", "DIGEST_LOGO_URL"],
            ["BRAND_LOGO_WIDTH", "DIGEST_LOGO_WIDTH"],
          ].map(([name, old]) => [f, name, old] as [string, string, string])
        ),
        ["NotificationUnsubscribeFunction", "BRAND_APP_NAME", "DIGEST_APP_NAME"],
        ["NotificationUnsubscribeFunction", "BRAND_COLOR", "DIGEST_BRAND_COLOR"],
      ];
      for (const [prefix, name, old] of pairs) {
        if (prefix === "ProcessingQueueEmailFunction" && !ofType(all, "AWS::Lambda::Function").some(([id]) => id.startsWith(prefix))) continue;
        const env = vars(fn(all, prefix));
        expect(env[name], `${prefix} ${name}`).toBeDefined();
        expect(env[old], `${prefix} ${old}`).toEqual(env[name]);
      }
    });

    it("names every Lambda layer after the stack, so two stacks in one account don't share one", () => {
      const names = ofType(all, "AWS::Lambda::LayerVersion")
        .map(([, r]) => r.Properties.LayerName)
        .filter((n) => n !== undefined);
      expect(names.length).toBeGreaterThanOrEqual(5);
      for (const name of names) expect(name).toMatch(new RegExp(`^${stackName}-`));
    });

    it("serves the website through its default behavior only", () => {
      const [, distribution] = ofType(all, "AWS::CloudFront::Distribution")[0];
      expect(distribution.Properties.DistributionConfig.CacheBehaviors).toBeUndefined();
      expect(ofType(all, "AWS::CloudFront::CachePolicy")).toEqual([]);
    });

    it("lets no bucket policy hand notification config to the Lambda service; CDK's handler role has its own", () => {
      for (const [id, policy] of ofType(all, "AWS::S3::BucketPolicy")) {
        for (const s of policy.Properties.PolicyDocument.Statement) {
          expect(s.Principal?.Service, id).not.toBe("lambda.amazonaws.com");
          expect([s.Action].flat(), id).not.toContain("s3:PutBucketNotification");
        }
      }
      const handlerPolicies = ofType(all, "AWS::IAM::Policy").filter(([id]) => id.includes("BucketNotificationsHandler"));
      expect(handlerPolicies.length).toBeGreaterThanOrEqual(2);
      for (const [, p] of handlerPolicies) expect(p.Properties.PolicyDocument.Statement[0].Action).toBe("s3:PutBucketNotification");
    });

    it("signs admin grant uploads at /admin/grant-upload-url and, for one release, /test-url", () => {
      const routes = ofType(all, "AWS::ApiGatewayV2::Route").map(([, r]) => r.Properties);
      const upload = routes.filter((r) => ["POST /admin/grant-upload-url", "POST /test-url"].includes(r.RouteKey));
      expect(upload).toHaveLength(2);
      expect(upload[0].Target).toEqual(upload[1].Target);
      for (const r of upload) expect(r.AuthorizationType).toBe("JWT");
    });

    it("points the app at the Cognito domain in the stack's region", () => {
      const [, deployment] = ofType(all, "Custom::CDKBucketDeployment").find(([id]) => id.includes("UserInterfaceDeployment"))!;
      const asset = `asset.${(deployment.Properties.SourceObjectKeys[1] as string).replace(/\.zip$/, "")}`;
      const exportsJson = fs.readFileSync(path.join(outDir(env), asset, "aws-exports.json"), "utf8");
      const marker = exportsJson.match(/"[^"]+\.auth\.(<<marker:0xbaba:\d+>>)\.amazoncognito\.com"/)?.[1];
      expect(marker).toBeDefined();
      expect(deployment.Properties.SourceMarkers[1][marker!]).toEqual({ Ref: "AWS::Region" });
    });
  });
}
