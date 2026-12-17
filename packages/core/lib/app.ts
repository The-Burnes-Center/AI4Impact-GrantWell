import 'source-map-support/register';
import * as fs from 'node:fs';
import * as path from 'node:path';
import * as cdk from 'aws-cdk-lib';
import { AwsSolutionsChecks } from 'cdk-nag';
import { GrantWellStack } from './grantwell-stack';
import { InstanceConfig, coreTags, validateInstanceConfig } from './config/instance-config';
import { featureFlags } from './feature-flags';
import { installedUiAppDir } from './check/checks';
import { describeStacks } from './stack-descriptions';

export interface RunGrantWellAppOptions {
  /** UI project to build. Defaults to the `grantwell-ui` package installed next to the app. */
  readonly uiSourceDir?: string;
  /** The instance's own public files. Defaults to `public/` in the app directory, when it exists. */
  readonly publicDir?: string;
  /** The instance's own banner, header, footer and public home (see the UI's chrome-api). Defaults to `chrome/`, when it exists. */
  readonly chromeDir?: string;
}

/** Synthesises the deployment whose `aws.environment` matches the ENVIRONMENT env var. */
export function runGrantWellApp(instances: InstanceConfig[], options: RunGrantWellAppOptions = {}): cdk.App {
  const environment = process.env.ENVIRONMENT;
  const config = instances.find((i) => i.aws.environment === environment);
  if (!config) {
    throw new Error(
      `No instance config for ENVIRONMENT="${environment ?? ''}". Expected one of: ${instances.map((i) => i.aws.environment).join(', ')}.`
    );
  }
  validateInstanceConfig(config);

  const app = new cdk.App({ context: featureFlags });

  for (const [key, value] of Object.entries({ ...config.tags, ...coreTags(config) })) {
    cdk.Tags.of(app).add(key, value);
  }

  const stack = new GrantWellStack(app, config.aws.stackName, {
    config,
    uiSourceDir: options.uiSourceDir ?? installedUiAppDir(process.cwd()),
    publicDir: options.publicDir ?? instanceDir('public'),
    chromeDir: options.chromeDir ?? instanceDir('chrome'),
  });
  describeStacks(stack, config);

  // CI only: nag findings are error annotations, which would fail `cdk deploy`.
  if (process.env.CDK_NAG === 'warn') {
    cdk.Aspects.of(app).add(new AwsSolutionsChecks({ reports: true }));
  }

  return app;
}

function instanceDir(name: string): string | undefined {
  const dir = path.join(process.cwd(), name);
  return fs.existsSync(dir) ? dir : undefined;
}
