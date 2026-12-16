import * as path from 'node:path';
import * as cdk from 'aws-cdk-lib';
import { Construct } from 'constructs';
import { emailLogoWidth } from "./user-interface/image-size";
import { ChatBotApi } from "./chatbot-api";
import { Authorization } from "./authorization";
import { UserInterface } from "./user-interface";
import { InstanceConfig, turnstileEnabled } from "./config/instance-config";
import { MonitoringStack } from "./monitoring/monitoring-stack";

export interface GrantWellStackProps extends cdk.StackProps {
  readonly config: InstanceConfig;
  /** UI project directory; copied before building, never written to. */
  readonly uiSourceDir: string;
  /** The instance's own public files, added to the UI's public/. */
  readonly publicDir?: string;
  /** The instance's own chrome components, copied into the UI build. */
  readonly chromeDir?: string;
}

export class GrantWellStack extends cdk.Stack {
  constructor(scope: Construct, id: string, props: GrantWellStackProps) {
    super(scope, id, props);

    const grantsGovApiKey = process.env.GRANTS_GOV_API_KEY;
    if (!grantsGovApiKey) {
      throw new Error('GRANTS_GOV_API_KEY environment variable is required');
    }

    const turnstileSecretKey = turnstileEnabled(props.config) ? process.env.TURNSTILE_SECRET_KEY : undefined;
    if (turnstileEnabled(props.config)) {
      if (!turnstileSecretKey) {
        throw new Error('TURNSTILE_SECRET_KEY environment variable is required');
      }
      if (!process.env.TURNSTILE_SITE_KEY) {
        throw new Error('TURNSTILE_SITE_KEY environment variable is required');
      }
    }

    const authentication = new Authorization(this, "Authorization", {
      config: props.config,
      turnstileSecretKey,
    });

    const chatbotAPI = new ChatBotApi(this, "ChatbotAPI", {
      config: props.config,
      authentication,
      grantsGovApiKey,
      digestLogoWidth: emailLogoWidth(props.config.branding, [props.publicDir, path.join(props.uiSourceDir, "public")]),
    });

    const userInterface = new UserInterface(this, "UserInterface", {
      config: props.config,
      uiSourceDir: props.uiSourceDir,
      publicDir: props.publicDir,
      chromeDir: props.chromeDir,
      userPoolId: authentication.userPool.userPoolId,
      userPoolClientId: authentication.userPoolClient.userPoolClientId,
      api: chatbotAPI
    });

    // Under ChatbotAPI like the other nested stacks; the root stack is too close to 500 resources.
    const fns = chatbotAPI.lambdaFunctions;
    const monitoring = new MonitoringStack(chatbotAPI, "MonitoringStack", {
      config: props.config,
      httpApi: chatbotAPI.httpAPI.httpApi,
      distribution: userInterface.distribution,
      chatFunction: fns.chatFunction,
      draftGeneratorApiLogGroup: chatbotAPI.draftGeneratorAPILogGroup,
      websocketAuthorizerFunction: authentication.websocketAuthorizerFunction,
      signupTriggerFunction: authentication.signupTriggerFunction,
      draftVersionWriterFunction: fns.draftVersionWriterFunction,
      draftVersionWriterFailures: fns.draftVersionWriterFailures,
      aiGrantSearchFunction: fns.aiGrantSearchFunction,
      searchIndexBuilderFunction: fns.searchIndexBuilderFunction,
      searchIndexDlq: fns.searchIndexDlq,
      applicationPdfGeneratorFunction: fns.applicationPdfGeneratorFunction,
      documentSafeguardsFunction: fns.documentSafeguardsFunction,
      nofoPipeline: { stateMachine: fns.nofoProcessingStateMachine, ...fns.nofoPipelineFunctions },
      draftGeneration: {
        stateMachine: fns.draftGenerationStateMachine,
        generateSection: fns.draftGenerateSectionFunction,
      },
      scraperCoordinatorFunction: fns.scraperCoordinatorFunction,
      notificationDigestFunction: fns.notificationDigestFunction,
      processingQueueEmailFunction: fns.processingQueueEmailFunction,
      autoArchiveFunction: fns.autoArchiveExpiredNofosFunction,
      bedrockModels: fns.bedrockModels,
      userPool: authentication.userPool,
      jsSharedLayer: fns.jsSharedLayer,
    });

    // A plain name, not a reference into the nested stack, so it adds no export or parameter.
    new cdk.CfnOutput(this, "ModelCanaryFunctionName", {
      value: monitoring.modelCanaryFunctionName,
      description: "Deploy workflows invoke this after each deploy to check every Bedrock model",
    });
  }
}
