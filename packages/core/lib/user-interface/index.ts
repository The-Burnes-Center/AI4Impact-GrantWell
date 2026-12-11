import * as cdk from "aws-cdk-lib";
import * as s3 from "aws-cdk-lib/aws-s3";
import * as s3deploy from "aws-cdk-lib/aws-s3-deployment";
import * as cf from "aws-cdk-lib/aws-cloudfront";
import { Construct } from "constructs";
import {
  ExecSyncOptionsWithBufferEncoding,
  execSync,
} from "node:child_process";
import * as path from "node:path";
import * as fs from "node:fs";
import { ChatBotApi } from "../chatbot-api";
import { Website } from "./generate-app"
import { NagSuppressions } from "cdk-nag";
import { Utils } from "../shared/utils"
import { US_STATES } from "../config/us-states";
import { InstanceConfig, profileForm, regions, sesEmail, singleState, stateSites, turnstileEnabled } from "../config/instance-config";
import { applyChromeOverlay, applyPublicOverlay, checkBrandingImages } from "./public-overlay";
import { resolveSeo, writeSeoFiles } from "./seo-files";

// .gitignore because npm pack drops it: a source build and a packaged build must hash the same.
const UI_COPY_EXCLUDES = new Set(["node_modules", "dist", ".gitignore", path.join("src", "common", "generated")]);

export interface UserInterfaceProps {
  readonly config: InstanceConfig;
  readonly uiSourceDir: string;
  /** The instance's own public files (logos, favicon), added to the UI's public/. */
  readonly publicDir?: string;
  /** The instance's own chrome components, copied to the UI's src/instance-chrome/. */
  readonly chromeDir?: string;
  readonly userPoolId: string;
  readonly userPoolClientId: string;
  readonly api: ChatBotApi;
  readonly cognitoDomain : string;
}

export class UserInterface extends Construct {
  public readonly distribution: cf.Distribution;

  constructor(scope: Construct, id: string, props: UserInterfaceProps) {
    super(scope, id);

    // A fresh copy per synth, so the asset hash sees only the package's files and parallel synths never share a dir.
    const appPath = path.join(cdk.Stage.of(this)!.outdir, "ui-build");
    fs.rmSync(appPath, { recursive: true, force: true });
    fs.cpSync(props.uiSourceDir, appPath, {
      recursive: true,
      filter: (src) => !UI_COPY_EXCLUDES.has(path.relative(props.uiSourceDir, src)),
    });
    if (props.publicDir) {
      applyPublicOverlay(appPath, props.publicDir);
    }
    if (props.chromeDir) {
      applyChromeOverlay(appPath, props.chromeDir);
    }
    checkBrandingImages(appPath, props.config.branding);
    writeSeoFiles(appPath, props.config);
    const buildPath = path.join(appPath, "dist");

    const uploadLogsBucket = new s3.Bucket(this, "WebsiteLogsBucket", {
      blockPublicAccess: s3.BlockPublicAccess.BLOCK_ALL,
      lifecycleRules: [{ expiration: cdk.Duration.days(90) }],
      removalPolicy: cdk.RemovalPolicy.DESTROY,
      autoDeleteObjects: true,
      enforceSSL: true,
    });

    const websiteBucket = new s3.Bucket(this, "WebsiteBucket", {
      removalPolicy: cdk.RemovalPolicy.DESTROY,
      blockPublicAccess: s3.BlockPublicAccess.BLOCK_ALL,
      autoDeleteObjects: true,
      // bucketName: props.config.privateWebsite ? props.config.domain : undefined,
      websiteIndexDocument: "index.html",
      websiteErrorDocument: "index.html",
      enforceSSL: true,
      serverAccessLogsBucket: uploadLogsBucket,
    });

    // Deploy either Private (only accessible within VPC) or Public facing website
    let distribution;

    const publicWebsite = new Website(this, "Website", { 
      ...props, 
      websiteBucket: websiteBucket,
      spaRoutingFunctionName: `grantwell-${props.config.id}-spa-routing`,
      customDomain: props.config.customDomain?.domainName,
      certificateArn: props.config.customDomain?.certificateArn,
      redirectDomains: props.config.customDomain?.redirectDomains,
    });
    distribution = publicWebsite.distribution
    this.distribution = publicWebsite.distribution;
    
    // Use custom domain if configured, otherwise use CloudFront domain
    const frontendDomain = publicWebsite.domainName;

    const exportsAsset = s3deploy.Source.jsonData("aws-exports.json", {
      Auth: {
        region: cdk.Aws.REGION,
        userPoolId: props.userPoolId,
        userPoolWebClientId: props.userPoolClientId,
        oauth: {
          domain: props.cognitoDomain.concat(".auth.us-east-1.amazoncognito.com"),
          scope: ["aws.cognito.signin.user.admin","email", "openid", "profile"],
          redirectSignIn: "https://" + frontendDomain,
          redirectSignOut: "https://" + frontendDomain,
          responseType: "code"
        }
      },
      httpEndpoint : props.api.httpAPI.restAPI.url,
      wsEndpoint : props.api.wsAPI.wsAPIStage.url,
      federatedSignInProvider : props.config.auth.oidcProviderName ?? ""
    });

    // Staged inside appPath so it is part of the asset hash and visible to the Docker fallback.
    const generatedDir = path.join(appPath, "src", "common", "generated");
    fs.mkdirSync(generatedDir, { recursive: true });
    fs.writeFileSync(
      path.join(generatedDir, "instance.json"),
      JSON.stringify(
        {
          stage: props.config.stage,
          siteUrl: props.config.siteUrl,
          seo: resolveSeo(props.config),
          branding: props.config.branding,
          states: props.config.states,
          usStates: US_STATES,
          ...(props.config.auth.mfaDeadline && { mfaDeadline: props.config.auth.mfaDeadline }),
          ...(props.config.auth.mfaRequired && { mfaRequired: true }),
          ...(!sesEmail(props.config) && { emailDigest: false }),
          ...(!turnstileEnabled(props.config) && { turnstile: false }),
          ...(singleState(props.config) && { tenancy: "single" }),
          ...(props.config.auth.mfa === "off" && { mfa: "off" }),
          ...(regions(props.config).length && { regions: regions(props.config) }),
          ...(profileForm(props.config) && { profileForm: profileForm(props.config) }),
          ...(stateSites(props.config).length && { stateSites: stateSites(props.config) }),
        },
        null,
        2
      ) + "\n"
    );

    const turnstileSiteKey = turnstileEnabled(props.config) ? process.env.TURNSTILE_SITE_KEY ?? "" : "";
    const asset = s3deploy.Source.asset(appPath, {
      bundling: {
        image: cdk.DockerImage.fromRegistry(
          "public.ecr.aws/sam/build-nodejs24.x:latest"
        ),
        command: [
          "sh",
          "-c",
          [
            "npm --cache /tmp/.npm install",
            `TURNSTILE_SITE_KEY="${turnstileSiteKey}" npm --cache /tmp/.npm run build`,
            "cp -aur /asset-input/dist/* /asset-output/",
          ].join(" && "),
        ],
        local: {
          tryBundle(outputDir: string) {
            try {
              const options: ExecSyncOptionsWithBufferEncoding = {
                stdio: "inherit",
                cwd: appPath,
                env: { ...process.env, TURNSTILE_SITE_KEY: turnstileSiteKey },
              };

              execSync(`npm --silent --prefix "${appPath}" install`, options);
              execSync(`npm --silent --prefix "${appPath}" run build`, options);
              Utils.copyDirRecursive(buildPath, outputDir);
            } catch (e) {
              console.error(e);
              return false;
            }

            return true;
          },
        },
      },
    });

    // One Cache-Control per deployment, so one deployment per cache class over the same asset.
    // Built first: the shared handler Lambda takes the first deployment's CLI layer, and this one owned it before.
    const entryDeployment = new s3deploy.BucketDeployment(this, "UserInterfaceDeployment", {
      prune: false,
      sources: [asset, exportsAsset],
      exclude: ["*"],
      include: ["index.html", "whats-new.html", "aws-exports.json"],
      cacheControl: [s3deploy.CacheControl.noCache()],
      destinationBucket: websiteBucket,
      distribution: distribution,
      memoryLimit: 2048,
      retainOnDelete: false
    });

    const assetsDeployment = new s3deploy.BucketDeployment(this, "UserInterfaceAssetsDeployment", {
      prune: false,
      sources: [asset],
      exclude: ["*"],
      include: ["assets/*"],
      cacheControl: [s3deploy.CacheControl.fromString("public, max-age=31536000, immutable")],
      destinationBucket: websiteBucket,
      memoryLimit: 2048,
      retainOnDelete: false
    });

    // CDK owns BucketDeployment's handler and its runtime; it moves when aws-cdk-lib is upgraded.
    for (const handler of cdk.Stack.of(this).node.children.filter((c) => c.node.id.startsWith("Custom::CDKBucketDeployment"))) {
      NagSuppressions.addResourceSuppressions(handler, [
        { id: "AwsSolutions-L1", reason: "CDK-managed BucketDeployment handler; its runtime follows aws-cdk-lib." },
      ], true);
    }

    const publicDeployment = new s3deploy.BucketDeployment(this, "UserInterfacePublicDeployment", {
      prune: false,
      sources: [asset],
      exclude: ["assets/*", "index.html", "whats-new.html"],
      cacheControl: [s3deploy.CacheControl.fromString("public, max-age=86400")],
      destinationBucket: websiteBucket,
      memoryLimit: 2048,
      retainOnDelete: false
    });

    // Last, so a new index.html (or whats-new.html) never points at chunks that aren't uploaded yet. Only on the custom
    // resource: on the whole construct it also lands on this deployment's CLI layer, which the shared
    // handler uses, and the other two deployments need that handler (a cycle).
    const upload = (d: s3deploy.BucketDeployment) =>
      d.node.children.find((c): c is cdk.CustomResource => c instanceof cdk.CustomResource)!;
    upload(entryDeployment).node.addDependency(upload(assetsDeployment), upload(publicDeployment));


    /**
     * CDK NAG suppression
     */
    NagSuppressions.addResourceSuppressions(
      uploadLogsBucket,
      [
        {
          id: "AwsSolutions-S1",
          reason: "Bucket is the server access logs bucket for websiteBucket.",
        },
      ]
    );
  }
}
