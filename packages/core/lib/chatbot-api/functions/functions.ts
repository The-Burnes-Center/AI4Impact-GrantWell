import { NagSuppressions } from "cdk-nag";
import * as cdk from "aws-cdk-lib";
import { Construct } from "constructs";
import * as path from "path";
import {
  InstanceConfig,
  limits,
  processingQueueEmailEnabled,
  queueEmailRecipientsParameter,
  regions,
  profileForm,
  profileFormEnv,
  sesConfigurationSetName,
  sesEmail,
  stateEnv,
} from "../../config/instance-config";
import { usStatesEnv } from "../../config/us-states";
import * as lambda from "aws-cdk-lib/aws-lambda";
import * as logs from "aws-cdk-lib/aws-logs";
import * as iam from "aws-cdk-lib/aws-iam";
import * as ses from "aws-cdk-lib/aws-ses";
import * as sns from "aws-cdk-lib/aws-sns";
import * as secretsmanager from "aws-cdk-lib/aws-secretsmanager";
import * as s3 from "aws-cdk-lib/aws-s3";
import * as bedrock from "aws-cdk-lib/aws-bedrock";
import { DynamoEventSource, SqsDlq, SqsEventSource } from "aws-cdk-lib/aws-lambda-event-sources";
import * as sqs from "aws-cdk-lib/aws-sqs";
import * as s3n from "aws-cdk-lib/aws-s3-notifications";
import * as events from "aws-cdk-lib/aws-events";
import * as targets from "aws-cdk-lib/aws-events-targets";
import * as cr from "aws-cdk-lib/custom-resources";
import * as sfn from "aws-cdk-lib/aws-stepfunctions";
import { DocumentConversionStack } from "./document-conversion-stack";
import { NotificationsStack } from "./notifications-stack";
import { ScraperStack } from "./scraper-stack";
import { NofoPipelineStack, citeRequirementsFunctionArn, citeRequirementsFunctionName } from "./nofo-pipeline-stack";
import { DraftGenerationStack } from "./draft-generation-stack";
import type { TableStack } from "../tables/tables";
import type { Buckets } from "../buckets/buckets";
import { nodeFunction, renamedEnv } from "./node-function";
import { SCHEDULES, utcCron } from "./schedules";
import {
  grantBucketsReadPolicies,
  metadataTableReadWritePolicy,
  s3ListBucketPolicy,
  s3ObjectReadWriteDeletePolicy,
  s3ReadOnlyPolicy,
  s3ReadWritePolicy,
} from "./shared-policies";

/** A Bedrock model or inference profile the app calls, as the model canary checks it. */
export interface BedrockModelUse {
  readonly label: string;
  readonly kind: "anthropic" | "titan-embed" | "rerank";
  /** Exactly what the app passes as modelId (for rerank, the modelArn). */
  readonly modelId: string;
  /** What invoking it needs bedrock:InvokeModel on: the ID plus the foundation models a profile routes to. */
  readonly invokeResources: string[];
}

interface LambdaFunctionsProps {
  readonly config: InstanceConfig;
  readonly wsApiEndpoint: string;
  readonly tables: TableStack;
  readonly buckets: Buckets;
  readonly grantsGovApiKey: string;
  readonly digestLogoWidth: number;
  readonly userPool: cdk.aws_cognito.UserPool;
}

export class LambdaFunctions {
  public readonly chatFunction: lambda.Function;
  public readonly sessionFunction: lambda.Function;
  public readonly deleteDocumentFunction: lambda.Function;
  public readonly listDocumentsFunction: lambda.Function;
  public readonly documentUploadUrlFunction: lambda.Function;
  public readonly documentDownloadUrlFunction: lambda.Function;
  public readonly nofoUploadUrlFunction: lambda.Function;
  public readonly nofoListFunction: lambda.Function;
  public readonly nofoSummaryFunction: lambda.Function;
  public readonly nofoQuestionsFunction: lambda.Function;
  public readonly nofoProcessingStateMachine: sfn.StateMachine;
  public readonly nofoAdminFunction: lambda.Function;
  public readonly nofoPipelineFunctions: {
    extractText: lambda.Function;
    extractAndAnalyze: lambda.Function;
    synthesize: lambda.Function;
    contentCheck: lambda.Function;
    dispatcher: lambda.Function;
    dlqProcessor: lambda.Function;
  };
  public readonly draftGenerateSectionFunction: lambda.Function;
  public readonly nofoReprocessFunction: lambda.Function;
  public readonly nofoStatusFunction: lambda.Function;
  public readonly nofoRenameFunction: lambda.Function;
  public readonly nofoDeleteFunction: lambda.Function;
  public readonly draftFunction: lambda.Function;
  public readonly draftVersionWriterFunction: lambda.Function;
  public readonly draftVersionWriterFailures: sqs.Queue;
  public readonly draftGenerationStateMachine: sfn.StateMachine;
  public readonly scraperCoordinatorFunction: lambda.Function;
  public readonly applicationPdfGeneratorFunction: lambda.Function;
  public readonly applicationDocxGeneratorFunction: lambda.Function;
  public readonly applicationExportsBucket: s3.Bucket;
  public readonly autoArchiveExpiredNofosFunction: lambda.Function;
  public readonly notificationDigestFunction: lambda.Function;
  public readonly processingQueueEmailFunction?: lambda.Function;
  public readonly notificationUnsubscribeFunction: lambda.Function;
  public readonly aiGrantSearchFunction: lambda.Function;
  public readonly searchIndexBuilderFunction: lambda.Function;
  public readonly searchIndexDlq: sqs.Queue;
  public readonly feedbackProxyFunction: lambda.Function;
  public readonly nofoSummaryUpdateFunction: lambda.Function;
  public readonly nofoStateOverlayFunction: lambda.Function;
  public readonly nofoPromoteCopyFunction: lambda.Function;
  public readonly userProfileFunction: lambda.Function;
  public readonly analyticsFunction: lambda.Function;
  public readonly applicationOutcomesFunction: lambda.Function;
  public readonly documentSafeguardsFunction: lambda.Function;
  public readonly bedrockModels: BedrockModelUse[];
  public readonly jsSharedLayer: lambda.LayerVersion;

  constructor(scope: Construct, props: LambdaFunctionsProps) {
    const { config, tables, buckets } = props;
    const stackName = config.aws.stackName;
    const STATE_ENV = stateEnv(config);

    const SONNET_MODEL_ID = "us.anthropic.claude-sonnet-5-5";
    const HAIKU_MODEL_ID = "us.anthropic.claude-haiku-5-5";
    // In the inference-profile names: a profile's model can't change in place, and its replacement
    // must not reuse the old name, so a model change has to change these too.
    const SONNET_TAG = "sonnet-5-5";
    const HAIKU_TAG = "haiku-5-5";
    const TITAN_MODEL_ID = "amazon.titan-embed-text-v2:0";

    const region = cdk.Stack.of(scope).region;
    const account = cdk.Stack.of(scope).account;

    const makeInferenceProfile = (
      id: string,
      name: string,
      copyFrom: string,
      component: string,
    ) =>
      new bedrock.CfnApplicationInferenceProfile(scope, id, {
        inferenceProfileName: `${stackName}-${name}`,
        modelSource: { copyFrom },
        tags: [{ key: "Component", value: component }],
      });

    const sonnetSystemProfileArn = `arn:aws:bedrock:${region}:${account}:inference-profile/${SONNET_MODEL_ID}`;
    const haikuSystemProfileArn = `arn:aws:bedrock:${region}:${account}:inference-profile/${HAIKU_MODEL_ID}`;
    const titanFoundationModelArn = `arn:aws:bedrock:${region}::foundation-model/${TITAN_MODEL_ID}`;

    const sonnetChatProfile = makeInferenceProfile(
      "SonnetChatInferenceProfile", `${SONNET_TAG}-chat`, sonnetSystemProfileArn, "chat",
    );
    const sonnetNofoProfile = makeInferenceProfile(
      "SonnetNofoInferenceProfile", `${SONNET_TAG}-nofo-pipeline`, sonnetSystemProfileArn, "nofo-pipeline",
    );
    const sonnetDraftProfile = makeInferenceProfile(
      "SonnetDraftInferenceProfile", `${SONNET_TAG}-draft-generation`, sonnetSystemProfileArn, "draft-generation",
    );
    const haikuNofoProfile = makeInferenceProfile(
      "HaikuNofoInferenceProfile", `${HAIKU_TAG}-nofo-pipeline`, haikuSystemProfileArn, "nofo-pipeline",
    );
    const haikuScraperProfile = makeInferenceProfile(
      "HaikuScraperInferenceProfile", `${HAIKU_TAG}-scraper`, haikuSystemProfileArn, "nofo-scraper",
    );
    const sonnetChatVerifyProfile = makeInferenceProfile(
      "SonnetChatVerifyInferenceProfile", `${SONNET_TAG}-chat-verify`, sonnetSystemProfileArn, "chat",
    );
    const titanSearchProfile = makeInferenceProfile(
      "TitanSearchInferenceProfile", "titan-grant-search", titanFoundationModelArn, "grant-search",
    );
    const haikuSearchProfile = makeInferenceProfile(
      "HaikuSearchInferenceProfile", `${HAIKU_TAG}-grant-search`, haikuSystemProfileArn, "grant-search",
    );

    // A US system profile routes to its model in several regions, so the foundation model is granted in any region.
    const claude = (label: string, profile: bedrock.CfnApplicationInferenceProfile, systemProfileId: string, systemProfileArn: string): BedrockModelUse => ({
      label,
      kind: "anthropic",
      modelId: profile.attrInferenceProfileArn,
      invokeResources: [
        profile.attrInferenceProfileArn,
        systemProfileArn,
        `arn:aws:bedrock:*::foundation-model/${systemProfileId.slice(systemProfileId.indexOf(".") + 1)}`,
      ],
    });
    const sonnetChat = claude("chat (Sonnet)", sonnetChatProfile, SONNET_MODEL_ID, sonnetSystemProfileArn);
    const sonnetChatVerify = claude("chat answer checks (Sonnet)", sonnetChatVerifyProfile, SONNET_MODEL_ID, sonnetSystemProfileArn);
    // The document relevance check shares the NOFO pipeline's Haiku profile (and its cost tag).
    const haikuNofo = claude("NOFO synthesis and questions (Haiku)", haikuNofoProfile, HAIKU_MODEL_ID, haikuSystemProfileArn);
    const haikuSearch = claude("grant search profiles (Haiku)", haikuSearchProfile, HAIKU_MODEL_ID, haikuSystemProfileArn);
    const DOC_CHECK_ENV = {
      USER_DOCUMENT_TABLE_NAME: tables.userDocumentTable.tableName,
      DOC_CHECK_MODEL_ID: haikuNofo.modelId,
    };
    const GRANT_STORE_ENV = {
      BUCKET: buckets.grantBucket.bucketName,
      ARTIFACTS_BUCKET: buckets.grantArtifactsBucket.bucketName,
      NOFO_METADATA_TABLE_NAME: tables.nofoMetadataTable.tableName,
    };
    this.bedrockModels = [
      sonnetChat,
      sonnetChatVerify,
      claude("NOFO analysis (Sonnet)", sonnetNofoProfile, SONNET_MODEL_ID, sonnetSystemProfileArn),
      claude("draft generation (Sonnet)", sonnetDraftProfile, SONNET_MODEL_ID, sonnetSystemProfileArn),
      haikuNofo,
      claude("grants.gov scraper (Haiku)", haikuScraperProfile, HAIKU_MODEL_ID, haikuSystemProfileArn),
      haikuSearch,
      // ai-grant-search and the index builder embed through this profile; invoking a profile also needs the model.
      {
        label: "grant search embeddings (Titan)",
        kind: "titan-embed",
        modelId: titanSearchProfile.attrInferenceProfileArn,
        invokeResources: [titanSearchProfile.attrInferenceProfileArn, titanFoundationModelArn],
      },
    ];

    const pythonSharedLayer = new lambda.LayerVersion(scope, "PythonSharedLayer", {
      layerVersionName: `${stackName}-python-shared-layer`,
      compatibleRuntimes: [lambda.Runtime.PYTHON_3_13],
      code: lambda.Code.fromAsset(
        path.join(__dirname, "layers/python-shared-layer"), {
        bundling: {
          image: lambda.Runtime.PYTHON_3_13.bundlingImage,
          command: [
            'bash', '-c',
            'pip install -r requirements.txt -t python && cp -au python /asset-output',
          ],
        },
      }
      ),
      description: "Shared Pydantic models and utilities for Python Lambda functions",
    });

    const jsSharedLayer = new lambda.LayerVersion(scope, "JsSharedLayer", {
      layerVersionName: `${stackName}-js-shared-layer`,
      compatibleRuntimes: [lambda.Runtime.NODEJS_24_X],
      code: lambda.Code.fromAsset(
        path.join(__dirname, "layers/js-shared-layer")
      ),
      description: "Shared Node.js auth and sanitization helpers",
    });
    this.jsSharedLayer = jsSharedLayer;

    const draftAPIHandlerFunction = new lambda.Function(
      scope,
      "DraftHandlerFunction",
      {
        runtime: lambda.Runtime.PYTHON_3_13,
        code: lambda.Code.fromAsset(path.join(__dirname, "draft-editor")),
        handler: "lambda_function.lambda_handler",
        layers: [pythonSharedLayer],
        environment: {
          DRAFT_TABLE_NAME: tables.draftTable.tableName,
          DRAFT_VERSION_TABLE_NAME: tables.draftVersionTable.tableName,
          ANALYTICS_TABLE_NAME: tables.analyticsTable.tableName,
          ...STATE_ENV,
        },
        timeout: cdk.Duration.seconds(30),
        logGroup: new logs.LogGroup(scope, "DraftHandlerFunctionLogGroup", {
          retention: logs.RetentionDays.THREE_MONTHS,
        }),
      }
    );
    tables.analyticsTable.grantWriteData(draftAPIHandlerFunction);
    tables.draftVersionTable.grantReadWriteData(draftAPIHandlerFunction);

    draftAPIHandlerFunction.addToRolePolicy(
      new iam.PolicyStatement({
        effect: iam.Effect.ALLOW,
        actions: [
          "dynamodb:GetItem",
          "dynamodb:PutItem",
          "dynamodb:UpdateItem",
          "dynamodb:DeleteItem",
          "dynamodb:Query",
          "dynamodb:Scan",
        ],
        resources: [
          tables.draftTable.tableArn,
          tables.draftTable.tableArn + "/index/*",
        ],
      })
    );

    this.draftFunction = draftAPIHandlerFunction;

    const draftVersionWriterFunction = new lambda.Function(
      scope,
      "DraftVersionWriterFunction",
      {
        runtime: lambda.Runtime.PYTHON_3_13,
        code: lambda.Code.fromAsset(path.join(__dirname, "draft-version-writer")),
        handler: "lambda_function.lambda_handler",
        layers: [pythonSharedLayer],
        environment: {
          DRAFT_VERSION_TABLE_NAME: tables.draftVersionTable.tableName,
          SNAPSHOT_MIN_INTERVAL_SECONDS: "300",
        },
        timeout: cdk.Duration.seconds(30),
      }
    );

    tables.draftVersionTable.grantReadWriteData(draftVersionWriterFunction);
    // Holds batch metadata (shard + sequence range), not the records; the stream keeps those for 24 h.
    const draftVersionWriterFailures = new sqs.Queue(scope, "DraftVersionWriterFailures", {
      enforceSSL: true,
      retentionPeriod: cdk.Duration.days(14),
    });
    NagSuppressions.addResourceSuppressions(draftVersionWriterFailures, [
      { id: "AwsSolutions-SQS3", reason: "This queue is itself the stream's failure destination; nothing consumes it to fail again." },
    ]);
    draftVersionWriterFunction.addEventSource(
      new DynamoEventSource(tables.draftTable, {
        startingPosition: lambda.StartingPosition.TRIM_HORIZON,
        batchSize: 10,
        retryAttempts: 3,
        reportBatchItemFailures: true,
        onFailure: new SqsDlq(draftVersionWriterFailures),
      })
    );

    this.draftVersionWriterFunction = draftVersionWriterFunction;
    this.draftVersionWriterFailures = draftVersionWriterFailures;

    const sessionAPIHandlerFunction = new lambda.Function(
      scope,
      "SessionHandlerFunction",
      {
        runtime: lambda.Runtime.PYTHON_3_13,
        code: lambda.Code.fromAsset(path.join(__dirname, "session-handler")),
        handler: "lambda_function.lambda_handler",
        layers: [pythonSharedLayer],
        environment: {
          ...renamedEnv("CHAT_HISTORY_TABLE_NAME", "DDB_TABLE_NAME", tables.chatHistoryTable.tableName),
        },
        timeout: cdk.Duration.seconds(30),
      }
    );

    sessionAPIHandlerFunction.addToRolePolicy(
      new iam.PolicyStatement({
        effect: iam.Effect.ALLOW,
        actions: [
          "dynamodb:GetItem",
          "dynamodb:PutItem",
          "dynamodb:UpdateItem",
          "dynamodb:DeleteItem",
          "dynamodb:BatchWriteItem",
          "dynamodb:Query",
          "dynamodb:Scan",
        ],
        resources: [
          tables.chatHistoryTable.tableArn,
          tables.chatHistoryTable.tableArn + "/index/*",
        ],
      })
    );

    this.sessionFunction = sessionAPIHandlerFunction;

    const chatFunction = nodeFunction(scope, "ChatHandlerFunction", {
      dir: "websocket-chat",
      sharedLayer: jsSharedLayer,
      environment: {
        WEBSOCKET_API_ENDPOINT: props.wsApiEndpoint.replace("wss", "https"),
        SESSION_HANDLER: this.sessionFunction.functionName,
        USER_DOCUMENTS_BUCKET: buckets.userDocumentsBucket.bucketName,
        SONNET_MODEL_ID: sonnetChatProfile.attrInferenceProfileArn,
        VERIFY_MODEL_ID: sonnetChatVerifyProfile.attrInferenceProfileArn,
        NEXT_QUESTIONS_MODEL_ID: haikuNofoProfile.attrInferenceProfileArn,
        USER_POOL_ID: props.userPool.userPoolId,
        ...STATE_ENV,
        DAILY_USAGE_TABLE_NAME: tables.dailyUsageTable.tableName,
        CHAT_MESSAGES_PER_DAY: String(limits(config).chatMessagesPerDay),
        ARTIFACTS_BUCKET: buckets.grantArtifactsBucket.bucketName,
        BUCKET: buckets.grantBucket.bucketName,
        ...DOC_CHECK_ENV,
        NOFO_METADATA_TABLE_NAME: tables.nofoMetadataTable.tableName,
      },
      timeout: cdk.Duration.seconds(300),
      memorySize: 1024,
      reservedConcurrentExecutions: limits(config).chatConcurrency,
    });
    tables.dailyUsageTable.grant(chatFunction, "dynamodb:UpdateItem");
    tables.userDocumentTable.grant(chatFunction, "dynamodb:BatchGetItem", "dynamodb:GetItem", "dynamodb:PutItem");
    chatFunction.addToRolePolicy(s3ReadOnlyPolicy(buckets.grantArtifactsBucket.bucketArn));
    chatFunction.addToRolePolicy(s3ReadOnlyPolicy(buckets.grantBucket.bucketArn));

    // WebSocket messages lack JWT claims, so resolve state via AdminGetUser per message.
    chatFunction.addToRolePolicy(
      new iam.PolicyStatement({
        effect: iam.Effect.ALLOW,
        actions: ["cognito-idp:AdminGetUser"],
        resources: [props.userPool.userPoolArn],
      })
    );

    tables.nofoMetadataTable.grantReadData(chatFunction);

    // The answer (SONNET_MODEL_ID), its checks (VERIFY_MODEL_ID) and the follow-up questions and
    // document check (NEXT_QUESTIONS_MODEL_ID, DOC_CHECK_MODEL_ID).
    chatFunction.addToRolePolicy(
      new iam.PolicyStatement({
        effect: iam.Effect.ALLOW,
        actions: ["bedrock:InvokeModelWithResponseStream", "bedrock:InvokeModel"],
        resources: [...new Set([...sonnetChat.invokeResources, ...sonnetChatVerify.invokeResources, ...haikuNofo.invokeResources])],
      })
    );

    // Reads the files a chat selected from the user's library (supporting-documents.mjs).
    chatFunction.addToRolePolicy(
      s3ReadOnlyPolicy(buckets.userDocumentsBucket.bucketArn)
    );

    chatFunction.addToRolePolicy(
      new iam.PolicyStatement({
        effect: iam.Effect.ALLOW,
        actions: ["lambda:InvokeFunction"],
        resources: [
          this.sessionFunction.functionArn,
        ],
      })
    );

    // The getChatbotResponse route hands each answer to an async copy of this function. No retries:
    // a retried answer would stream a second time and save a duplicate turn.
    chatFunction.configureAsyncInvoke({ retryAttempts: 0, maxEventAge: cdk.Duration.minutes(2) });
    // In the role's default policy the grant would reference the function, which already depends on
    // that policy, and CloudFormation rejects the loop.
    new iam.Policy(scope, "ChatHandlerSelfInvokePolicy", {
      roles: [chatFunction.role!],
      statements: [
        new iam.PolicyStatement({
          actions: ["lambda:InvokeFunction"],
          resources: [chatFunction.functionArn],
        }),
      ],
    });

    this.chatFunction = chatFunction;

    const deleteDocumentFunction = new lambda.Function(
      scope,
      "DeleteS3FilesHandlerFunction",
      {
        runtime: lambda.Runtime.PYTHON_3_13,
        code: lambda.Code.fromAsset(
          path.join(__dirname, "knowledge-management/delete-document")
        ),
        handler: "lambda_function.lambda_handler",
        environment: {
          USER_DOCUMENTS_BUCKET: buckets.userDocumentsBucket.bucketName,
          USER_DOCUMENT_TABLE_NAME: tables.userDocumentTable.tableName,
        },
        timeout: cdk.Duration.seconds(30),
      }
    );
    tables.userDocumentTable.grant(deleteDocumentFunction, "dynamodb:Query", "dynamodb:BatchWriteItem", "dynamodb:DeleteItem");

    deleteDocumentFunction.addToRolePolicy(
      new iam.PolicyStatement({
        effect: iam.Effect.ALLOW,
        actions: ["s3:DeleteObject", "s3:GetObject"],
        resources: [
          buckets.userDocumentsBucket.bucketArn + "/*",
        ],
      })
    );

    this.deleteDocumentFunction = deleteDocumentFunction;

    const listDocumentsFunction = nodeFunction(scope, "GetS3FilesHandlerFunction", {
      dir: "knowledge-management",
      handler: "list-documents/index.handler",
      sharedLayer: jsSharedLayer,
      environment: {
        USER_DOCUMENTS_BUCKET: buckets.userDocumentsBucket.bucketName,
        USER_DOCUMENT_TABLE_NAME: tables.userDocumentTable.tableName,
      },
      timeout: cdk.Duration.seconds(30),
    });
    tables.userDocumentTable.grant(listDocumentsFunction, "dynamodb:Query");

    listDocumentsFunction.addToRolePolicy(
      new iam.PolicyStatement({
        effect: iam.Effect.ALLOW,
        actions: ["s3:ListBucket"],
        resources: [
          buckets.userDocumentsBucket.bucketArn,
        ],
      })
    );
    this.listDocumentsFunction = listDocumentsFunction;

    const nofoListFunction = nodeFunction(scope, "GetS3APIHandlerFunctionForNOFOs", {
      dir: "landing-page/retrieve-nofos",
      sharedLayer: jsSharedLayer,
      environment: {
        ...GRANT_STORE_ENV,
        ENABLE_DYNAMODB_CACHE: "true",
        ...STATE_ENV,
      },
      timeout: cdk.Duration.minutes(3),
    });

    for (const statement of grantBucketsReadPolicies(buckets.grantBucket.bucketArn, buckets.grantArtifactsBucket.bucketArn)) {
      nofoListFunction.addToRolePolicy(statement);
    }

    nofoListFunction.addToRolePolicy(
      new iam.PolicyStatement({
        effect: iam.Effect.ALLOW,
        actions: [
          "dynamodb:GetItem",
          "dynamodb:Query",
          "dynamodb:Scan",
        ],
        resources: [
          tables.nofoMetadataTable.tableArn,
          tables.nofoMetadataTable.tableArn + "/index/*",
        ],
      })
    );

    this.nofoListFunction = nofoListFunction;

    const nofoProcessingDLQ = new sqs.Queue(scope, "NOFOProcessingDLQ", {
      enforceSSL: true,
      retentionPeriod: cdk.Duration.days(14),
    });

    const nofoProcessingQueue = new sqs.Queue(scope, "NOFOProcessingQueue", {
      enforceSSL: true,
      visibilityTimeout: cdk.Duration.minutes(2),
      receiveMessageWaitTime: cdk.Duration.seconds(20),
      deadLetterQueue: {
        queue: nofoProcessingDLQ,
        maxReceiveCount: 5,
      },
    });

    const scraperDownloadDLQ = new sqs.Queue(scope, "ScraperDownloadDLQ", {
      enforceSSL: true,
      retentionPeriod: cdk.Duration.days(14),
    });

    const scraperDownloadQueue = new sqs.Queue(scope, "ScraperDownloadQueue", {
      enforceSSL: true,
      visibilityTimeout: cdk.Duration.minutes(12),
      retentionPeriod: cdk.Duration.days(4),
      deadLetterQueue: {
        queue: scraperDownloadDLQ,
        maxReceiveCount: 3,
      },
    });

    const nofoPipeline = new NofoPipelineStack(scope, "NofoPipelineStack", {
      stackName,
      grantBucket: buckets.grantBucket,
      grantArtifactsBucket: buckets.grantArtifactsBucket,
      nofoMetadataTable: tables.nofoMetadataTable,
      nofoProcessingReviewTable: tables.nofoProcessingReviewTable,
      jsSharedLayer: jsSharedLayer,
      sonnetNofoProfileArn: sonnetNofoProfile.attrInferenceProfileArn,
      haikuNofoProfileArn: haikuNofoProfile.attrInferenceProfileArn,
      nofoProcessingQueueArn: nofoProcessingQueue.queueArn,
      nofoProcessingQueueUrl: nofoProcessingQueue.queueUrl,
      nofoProcessingDlqArn: nofoProcessingDLQ.queueArn,
      nofoProcessingDlqUrl: nofoProcessingDLQ.queueUrl,
      scraperDownloadDlqArn: scraperDownloadDLQ.queueArn,
      scraperDownloadDlqUrl: scraperDownloadDLQ.queueUrl,
      stateEnv: STATE_ENV,
    });

    this.nofoProcessingStateMachine = nofoPipeline.nofoProcessingStateMachine;
    this.nofoAdminFunction = nofoPipeline.nofoAdminFunction;
    this.nofoPipelineFunctions = {
      extractText: nofoPipeline.extractTextFunction,
      extractAndAnalyze: nofoPipeline.extractAndAnalyzeFunction,
      synthesize: nofoPipeline.synthesizeFunction,
      contentCheck: nofoPipeline.contentCheckFunction,
      dispatcher: nofoPipeline.dispatcherFunction,
      dlqProcessor: nofoPipeline.dlqProcessorFunction,
    };

    buckets.grantBucket.addEventNotification(
      s3.EventType.OBJECT_CREATED,
      new s3n.SqsDestination(nofoProcessingQueue),
      { prefix: "", suffix: "NOFO-File-PDF" }
    );
    buckets.grantBucket.addEventNotification(
      s3.EventType.OBJECT_CREATED,
      new s3n.SqsDestination(nofoProcessingQueue),
      { prefix: "", suffix: "NOFO-File-TXT" }
    );
    // A live grant's new version is staged here until it publishes (PENDING_PREFIX in grantwell-shared).
    for (const suffix of ["NOFO-File-PDF", "NOFO-File-TXT"]) {
      buckets.grantArtifactsBucket.addEventNotification(
        s3.EventType.OBJECT_CREATED,
        new s3n.SqsDestination(nofoProcessingQueue),
        { prefix: "_pending/", suffix }
      );
    }

    const nofoReprocessFunction = nodeFunction(scope, "NofoReprocessFunction", {
      dir: "nofo-pipeline",
      handler: "reprocess/index.handler",
      sharedLayer: jsSharedLayer,
      environment: {
        BUCKET: buckets.grantBucket.bucketName,
        ARTIFACTS_BUCKET: buckets.grantArtifactsBucket.bucketName,
        QUEUE_URL: nofoProcessingQueue.queueUrl,
        NOFO_METADATA_TABLE_NAME: tables.nofoMetadataTable.tableName,
        ...STATE_ENV,
      },
      timeout: cdk.Duration.seconds(30),
      memorySize: 256,
    });
    nofoReprocessFunction.addToRolePolicy(s3ReadWritePolicy(buckets.grantBucket.bucketArn));
    nofoReprocessFunction.addToRolePolicy(s3ListBucketPolicy(buckets.grantArtifactsBucket.bucketArn));
    nofoReprocessFunction.addToRolePolicy(metadataTableReadWritePolicy(tables.nofoMetadataTable.tableArn));
    nofoReprocessFunction.addToRolePolicy(
      new iam.PolicyStatement({
        effect: iam.Effect.ALLOW,
        actions: ["sqs:SendMessage"],
        resources: [nofoProcessingQueue.queueArn],
      })
    );

    this.nofoReprocessFunction = nofoReprocessFunction;

    const nofoSummaryFunction = nodeFunction(scope, "GetRequirementsForNOFOs", {
      dir: "landing-page/retrieve-nofo-summary",
      sharedLayer: jsSharedLayer,
      environment: {
        ...GRANT_STORE_ENV,
        NOFO_STATE_OVERLAY_TABLE_NAME: tables.nofoStateOverlayTable.tableName,
        ...STATE_ENV,
        ANALYTICS_TABLE_NAME: tables.analyticsTable.tableName,
      },
      timeout: cdk.Duration.minutes(2),
    });
    tables.analyticsTable.grantWriteData(nofoSummaryFunction);

    for (const statement of grantBucketsReadPolicies(buckets.grantBucket.bucketArn, buckets.grantArtifactsBucket.bucketArn)) {
      nofoSummaryFunction.addToRolePolicy(statement);
    }
    tables.nofoMetadataTable.grantReadData(nofoSummaryFunction);
    tables.nofoStateOverlayTable.grantReadData(nofoSummaryFunction);
    this.nofoSummaryFunction = nofoSummaryFunction;

    const nofoQuestionsFunction = nodeFunction(scope, "GetQuestionsForNOFOs", {
      dir: "landing-page/retrieve-nofo-questions",
      sharedLayer: jsSharedLayer,
      environment: {
        ...GRANT_STORE_ENV,
        NOFO_STATE_OVERLAY_TABLE_NAME: tables.nofoStateOverlayTable.tableName,
        ...STATE_ENV,
      },
      timeout: cdk.Duration.minutes(2),
    });

    for (const statement of grantBucketsReadPolicies(buckets.grantBucket.bucketArn, buckets.grantArtifactsBucket.bucketArn)) {
      nofoQuestionsFunction.addToRolePolicy(statement);
    }
    tables.nofoMetadataTable.grantReadData(nofoQuestionsFunction);
    tables.nofoStateOverlayTable.grantReadData(nofoQuestionsFunction);
    this.nofoQuestionsFunction = nofoQuestionsFunction;

    const nofoUploadUrlFunction = nodeFunction(scope, "nofoUploadS3FilesHandlerFunction", {
      dir: "landing-page/upload-nofos",
      sharedLayer: jsSharedLayer,
      environment: {
        BUCKET: buckets.grantBucket.bucketName,
        ...STATE_ENV,
        NOFO_METADATA_TABLE_NAME: tables.nofoMetadataTable.tableName,
        ARTIFACTS_BUCKET: buckets.grantArtifactsBucket.bucketName,
      },
      timeout: cdk.Duration.seconds(60),
    });

    // Signs admins' upload URLs; it never reads or deletes.
    nofoUploadUrlFunction.addToRolePolicy(
      new iam.PolicyStatement({
        effect: iam.Effect.ALLOW,
        actions: ["s3:PutObject"],
        resources: [buckets.grantBucket.bucketArn + "/*"],
      })
    );

    // Signs the upload of a live grant's new version, which waits in _pending/.
    nofoUploadUrlFunction.addToRolePolicy(
      new iam.PolicyStatement({
        effect: iam.Effect.ALLOW,
        actions: ["s3:PutObject"],
        resources: [buckets.grantArtifactsBucket.arnForObjects("_pending/*")],
      })
    );

    tables.nofoMetadataTable.grantReadWriteData(nofoUploadUrlFunction);
    this.nofoUploadUrlFunction = nofoUploadUrlFunction;

    const nofoStatusHandlerFunction = nodeFunction(scope, "NofoStatusHandlerFunction", {
      dir: "landing-page/nofo-status",
      sharedLayer: jsSharedLayer,
      environment: {
        ...GRANT_STORE_ENV,
        ENABLE_DYNAMODB_CACHE: "true",
        ...STATE_ENV,
      },
      timeout: cdk.Duration.seconds(30),
    });

    nofoStatusHandlerFunction.addToRolePolicy(
      s3ReadWritePolicy(buckets.grantBucket.bucketArn)
    );
    nofoStatusHandlerFunction.addToRolePolicy(s3ReadWritePolicy(buckets.grantArtifactsBucket.bucketArn));

    nofoStatusHandlerFunction.addToRolePolicy(
      new iam.PolicyStatement({
        effect: iam.Effect.ALLOW,
        actions: [
          "dynamodb:GetItem",
          "dynamodb:PutItem",
          "dynamodb:UpdateItem",
          "dynamodb:Query",
        ],
        resources: [
          tables.nofoMetadataTable.tableArn,
          tables.nofoMetadataTable.tableArn + "/index/*",
        ],
      })
    );

    this.nofoStatusFunction = nofoStatusHandlerFunction;

    const nofoSummaryUpdateFunction = nodeFunction(scope, "NofoSummaryUpdateFunction", {
      dir: "landing-page/nofo-summary-update",
      sharedLayer: jsSharedLayer,
      environment: {
        ...GRANT_STORE_ENV,
        ENABLE_DYNAMODB_CACHE: "true",
        ...STATE_ENV,
        CITE_REQUIREMENTS_FUNCTION_NAME: citeRequirementsFunctionName(stackName),
      },
      timeout: cdk.Duration.seconds(30),
    });

    nofoSummaryUpdateFunction.addToRolePolicy(
      new iam.PolicyStatement({
        effect: iam.Effect.ALLOW,
        actions: ["lambda:InvokeFunction"],
        resources: [citeRequirementsFunctionArn(stackName, region, account)],
      })
    );

    nofoSummaryUpdateFunction.addToRolePolicy(
      new iam.PolicyStatement({
        effect: iam.Effect.ALLOW,
        actions: ["s3:GetObject", "s3:PutObject"],
        resources: [
          buckets.grantBucket.bucketArn,
          buckets.grantBucket.bucketArn + "/*",
        ],
      })
    );

    nofoSummaryUpdateFunction.addToRolePolicy(
      new iam.PolicyStatement({
        effect: iam.Effect.ALLOW,
        actions: ["dynamodb:GetItem", "dynamodb:UpdateItem"],
        resources: [
          tables.nofoMetadataTable.tableArn,
        ],
      })
    );

    nofoSummaryUpdateFunction.addToRolePolicy(s3ReadWritePolicy(buckets.grantArtifactsBucket.bucketArn));

    this.nofoSummaryUpdateFunction = nofoSummaryUpdateFunction;

    // State overlay CRUD: a state admin attaches guidance to a federal NOFO (state-locked).
    const nofoStateOverlayFunction = nodeFunction(scope, "NofoStateOverlayFunction", {
      dir: "landing-page/nofo-state-overlay",
      sharedLayer: jsSharedLayer,
      environment: {
        NOFO_STATE_OVERLAY_TABLE_NAME: tables.nofoStateOverlayTable.tableName,
        NOFO_METADATA_TABLE_NAME: tables.nofoMetadataTable.tableName,
        ...STATE_ENV,
      },
      timeout: cdk.Duration.seconds(30),
    });
    tables.nofoStateOverlayTable.grantReadWriteData(nofoStateOverlayFunction);
    tables.nofoMetadataTable.grantReadData(nofoStateOverlayFunction);
    this.nofoStateOverlayFunction = nofoStateOverlayFunction;

    // Promote a federal NOFO to a state-owned copy (fork): copy S3 folder + new scope:state row.
    const nofoPromoteCopyFunction = nodeFunction(scope, "NofoPromoteCopyFunction", {
      dir: "landing-page/nofo-promote-copy",
      sharedLayer: jsSharedLayer,
      environment: {
        ...GRANT_STORE_ENV,
        ...STATE_ENV,
      },
      timeout: cdk.Duration.seconds(60),
    });
    nofoPromoteCopyFunction.addToRolePolicy(
      s3ReadWritePolicy(buckets.grantBucket.bucketArn)
    );
    nofoPromoteCopyFunction.addToRolePolicy(s3ReadWritePolicy(buckets.grantArtifactsBucket.bucketArn));
    // A promote that fails partway removes the files it already copied.
    for (const bucket of [buckets.grantBucket, buckets.grantArtifactsBucket]) {
      nofoPromoteCopyFunction.addToRolePolicy(
        new iam.PolicyStatement({ actions: ["s3:DeleteObject"], resources: [bucket.arnForObjects("*")] })
      );
    }
    tables.nofoMetadataTable.grantReadWriteData(nofoPromoteCopyFunction);
    this.nofoPromoteCopyFunction = nofoPromoteCopyFunction;

    const nofoRenameHandlerFunction = nodeFunction(scope, "NofoRenameHandlerFunction", {
      dir: "landing-page/nofo-rename",
      sharedLayer: jsSharedLayer,
      environment: {
        ...GRANT_STORE_ENV,
        NOFO_STATE_OVERLAY_TABLE_NAME: tables.nofoStateOverlayTable.tableName,
        ENABLE_DYNAMODB_CACHE: "true",
        ...STATE_ENV,
      },
      timeout: cdk.Duration.seconds(60),
    });

    nofoRenameHandlerFunction.addToRolePolicy(
      new iam.PolicyStatement({
        effect: iam.Effect.ALLOW,
        actions: [
          "s3:GetObject",
          "s3:PutObject",
          "s3:DeleteObject",
          "s3:ListBucket",
          "s3:CopyObject",
        ],
        resources: [
          buckets.grantBucket.bucketArn,
          buckets.grantBucket.bucketArn + "/*",
        ],
      })
    );

    // A rename re-creates the metadata row under the new name (the name is the partition key),
    // so it needs write access, not just the read used for the scope check.
    nofoRenameHandlerFunction.addToRolePolicy(
      new iam.PolicyStatement({
        effect: iam.Effect.ALLOW,
        actions: ["dynamodb:GetItem", "dynamodb:PutItem", "dynamodb:DeleteItem"],
        resources: [tables.nofoMetadataTable.tableArn],
      })
    );

    nofoRenameHandlerFunction.addToRolePolicy(s3ListBucketPolicy(buckets.grantArtifactsBucket.bucketArn));
    nofoRenameHandlerFunction.addToRolePolicy(s3ObjectReadWriteDeletePolicy(buckets.grantArtifactsBucket.bucketArn));

    tables.nofoStateOverlayTable.grantReadWriteData(nofoRenameHandlerFunction);

    this.nofoRenameFunction = nofoRenameHandlerFunction;

    const nofoDeleteHandlerFunction = nodeFunction(scope, "NofoDeleteHandlerFunction", {
      dir: "landing-page/nofo-delete",
      sharedLayer: jsSharedLayer,
      environment: {
        ...GRANT_STORE_ENV,
        ENABLE_DYNAMODB_CACHE: "true",
        ...STATE_ENV,
      },
      timeout: cdk.Duration.seconds(60),
    });

    nofoDeleteHandlerFunction.addToRolePolicy(
      new iam.PolicyStatement({
        effect: iam.Effect.ALLOW,
        actions: ["s3:GetObject", "s3:DeleteObject", "s3:ListBucket"],
        resources: [
          buckets.grantBucket.bucketArn,
          buckets.grantBucket.bucketArn + "/*",
        ],
      })
    );

    nofoDeleteHandlerFunction.addToRolePolicy(s3ListBucketPolicy(buckets.grantArtifactsBucket.bucketArn));
    nofoDeleteHandlerFunction.addToRolePolicy(s3ObjectReadWriteDeletePolicy(buckets.grantArtifactsBucket.bucketArn));

    nofoDeleteHandlerFunction.addToRolePolicy(
      new iam.PolicyStatement({
        effect: iam.Effect.ALLOW,
        actions: [
          "dynamodb:GetItem",
          "dynamodb:DeleteItem",
        ],
        resources: [
          tables.nofoMetadataTable.tableArn,
        ],
      })
    );

    this.nofoDeleteFunction = nofoDeleteHandlerFunction;

    const documentUploadUrlFunction = nodeFunction(scope, "UploadS3FilesHandlerFunction", {
      dir: "knowledge-management",
      handler: "generate-upload-url/index.handler",
      sharedLayer: jsSharedLayer,
      environment: {
        USER_DOCUMENTS_BUCKET: buckets.userDocumentsBucket.bucketName,
        USER_DOCUMENT_TABLE_NAME: tables.userDocumentTable.tableName,
      },
      timeout: cdk.Duration.seconds(30),
    });
    tables.userDocumentTable.grant(documentUploadUrlFunction, "dynamodb:PutItem");

    documentUploadUrlFunction.addToRolePolicy(
      new iam.PolicyStatement({
        effect: iam.Effect.ALLOW,
        actions: ["s3:PutObject"],
        resources: [
          buckets.userDocumentsBucket.bucketArn + "/*",
        ],
      })
    );
    this.documentUploadUrlFunction = documentUploadUrlFunction;

    const documentDownloadUrlFunction = nodeFunction(scope, "DownloadS3FilesHandlerFunction", {
      dir: "knowledge-management",
      handler: "generate-download-url/index.handler",
      sharedLayer: jsSharedLayer,
      environment: {
        USER_DOCUMENTS_BUCKET: buckets.userDocumentsBucket.bucketName,
        ...renamedEnv("BUCKET", "NOFO_BUCKET", buckets.grantBucket.bucketName),
        NOFO_METADATA_TABLE_NAME: tables.nofoMetadataTable.tableName,
        ...STATE_ENV,
      },
      timeout: cdk.Duration.seconds(30),
    });

    documentDownloadUrlFunction.addToRolePolicy(
      new iam.PolicyStatement({
        effect: iam.Effect.ALLOW,
        actions: ["s3:GetObject"],
        resources: [
          buckets.userDocumentsBucket.bucketArn + "/*",
          `${buckets.grantBucket.bucketArn}/*/NOFO-File-PDF`,
          `${buckets.grantBucket.bucketArn}/*/NOFO-File-TXT`,
        ],
      })
    );
    documentDownloadUrlFunction.addToRolePolicy(s3ListBucketPolicy(buckets.grantBucket.bucketArn));
    documentDownloadUrlFunction.addToRolePolicy(
      new iam.PolicyStatement({
        effect: iam.Effect.ALLOW,
        actions: ["dynamodb:GetItem"],
        resources: [tables.nofoMetadataTable.tableArn],
      })
    );
    this.documentDownloadUrlFunction = documentDownloadUrlFunction;

    // Document types, the per-grant relevance check and the admins' review queue (document-safeguards/).
    const documentSafeguardsFunction = nodeFunction(scope, "DocumentSafeguardsFunction", {
      dir: "knowledge-management",
      handler: "document-safeguards/index.handler",
      sharedLayer: jsSharedLayer,
      environment: {
        USER_DOCUMENTS_BUCKET: buckets.userDocumentsBucket.bucketName,
        ARTIFACTS_BUCKET: buckets.grantArtifactsBucket.bucketName,
        BUCKET: buckets.grantBucket.bucketName,
        ...STATE_ENV,
        ...DOC_CHECK_ENV,
      },
      // HTTP API integrations time out at 30 s; each check gives up at 20 s.
      timeout: cdk.Duration.seconds(29),
      memorySize: 1024,
    });
    tables.userDocumentTable.grantReadWriteData(documentSafeguardsFunction);
    documentSafeguardsFunction.addToRolePolicy(s3ReadOnlyPolicy(buckets.userDocumentsBucket.bucketArn));
    documentSafeguardsFunction.addToRolePolicy(s3ReadOnlyPolicy(buckets.grantArtifactsBucket.bucketArn));
    documentSafeguardsFunction.addToRolePolicy(s3ReadOnlyPolicy(buckets.grantBucket.bucketArn));
    documentSafeguardsFunction.addToRolePolicy(
      new iam.PolicyStatement({ actions: ["bedrock:InvokeModel"], resources: haikuNofo.invokeResources })
    );
    this.documentSafeguardsFunction = documentSafeguardsFunction;

    const draftGeneration = new DraftGenerationStack(scope, "DraftGenerationStack", {
      grantBucket: buckets.grantBucket,
      grantArtifactsBucket: buckets.grantArtifactsBucket,
      userDocumentsBucket: buckets.userDocumentsBucket,
      draftTable: tables.draftTable,
      draftGenerationJobsTable: tables.draftGenerationJobsTable,
      jsSharedLayer: jsSharedLayer,
      sonnetDraftProfileArn: sonnetDraftProfile.attrInferenceProfileArn,
      userDocumentTable: tables.userDocumentTable,
      // Shares the NOFO pipeline's Haiku profile (and its cost tag).
      haikuNofoProfileArn: haikuNofoProfile.attrInferenceProfileArn,
      stateEnv: STATE_ENV,
      dailyUsageTable: tables.dailyUsageTable,
    });

    this.draftGenerationStateMachine = draftGeneration.draftGenerationStateMachine;
    this.draftGenerateSectionFunction = draftGeneration.draftGenerateSectionFunction;

    const scraper = new ScraperStack(scope, "ScraperStack", {
      dailySchedule: config.scraper.dailySchedule,
      grantBucket: buckets.grantBucket,
      grantArtifactsBucket: buckets.grantArtifactsBucket,
      nofoMetadataTable: tables.nofoMetadataTable,
      jsSharedLayer: jsSharedLayer,
      grantsGovApiKey: props.grantsGovApiKey,
      haikuScraperProfileArn: haikuScraperProfile.attrInferenceProfileArn,
      scraperDownloadQueueArn: scraperDownloadQueue.queueArn,
      scraperDownloadQueueUrl: scraperDownloadQueue.queueUrl,
      stateEnv: STATE_ENV,
    });

    this.scraperCoordinatorFunction = scraper.scraperCoordinatorFunction;
    this.autoArchiveExpiredNofosFunction =
      scraper.autoArchiveExpiredNofosFunction;

    const documentConversion = new DocumentConversionStack(
      scope,
      "DocumentConversionStack",
      {
        stackName,
        grantBucket: buckets.grantBucket,
        grantArtifactsBucket: buckets.grantArtifactsBucket,
        analyticsTable: tables.analyticsTable,
        jsSharedLayer: jsSharedLayer,
        nofoProcessingReviewTable: tables.nofoProcessingReviewTable,
        draftGenerationJobsTable: tables.draftGenerationJobsTable,
        stateEnv: STATE_ENV,
      }
    );

    this.applicationExportsBucket = documentConversion.applicationExportsBucket;
    this.applicationPdfGeneratorFunction =
      documentConversion.applicationPdfGeneratorFunction;
    this.applicationDocxGeneratorFunction =
      documentConversion.applicationDocxGeneratorFunction;

    const sesConfig = sesEmail(config);
    const notificationSender = sesConfig?.sender;
    const senderDomain = notificationSender?.split("@")[1];
    // SES identities are account+region scoped: a second deployment in the same account must reuse
    // the identity the first one owns, not re-create it.
    const managesSenderIdentity = sesConfig?.manageSenderIdentity ?? false;
    // Easy DKIM's three CNAME tokens must reach the sender domain's DNS before the identity
    // verifies. They're emitted as this stack's NotificationSenderDkim* outputs.
    const notificationEmailIdentity = managesSenderIdentity
      ? new ses.EmailIdentity(scope, "NotificationSenderIdentity", {
          identity: ses.Identity.domain(senderDomain!),
          dkimSigning: true,
          // No explicit easyDkim() key length: it renders DkimSigningAttributes, so every stack
          // update calls PutEmailIdentityDkimSigningAttributes and 400s with "key length
          // preference was already set" on an identity already at that length.
        })
      : undefined;

    if (notificationEmailIdentity) {
      for (const [i, record] of notificationEmailIdentity.dkimRecords.entries()) {
        new cdk.CfnOutput(scope, `NotificationSenderDkimRecord${i + 1}`, {
          value: `${record.name} CNAME ${record.value}`,
          description: `DKIM CNAME to publish in ${senderDomain} DNS before digest mail can send`,
        });
      }
      // Sandbox status can't be detected or changed from CloudFormation, and in a sandbox account
      // digests silently no-op for every unverified recipient.
      new cdk.CfnOutput(scope, "NotificationSenderManualSteps", {
        value: [
          `1. Publish the three NotificationSenderDkimRecord* CNAMEs in ${senderDomain} DNS.`,
          "2. Request SES production access (exit sandbox) for this account+region via AWS Support.",
        ].join(" "),
        description: "Manual post-deploy steps required for digest email delivery",
      });
    }

    // Config set names are account+region scoped, same collision risk as the sender identity.
    const sesConfigurationSet = new ses.ConfigurationSet(
      scope,
      "NotificationDigestConfigurationSet",
      {
        configurationSetName: sesConfigurationSetName(config, "digest"),
        suppressionReasons: ses.SuppressionReasons.BOUNCES_AND_COMPLAINTS,
      }
    );

    const sesFeedbackTopic = new sns.Topic(scope, "NotificationDigestFeedbackTopic", {
      enforceSSL: true,
      displayName: "SES digest bounce/complaint feedback",
    });

    sesConfigurationSet.addEventDestination("SnsFeedback", {
      destination: ses.EventDestination.snsTopic(sesFeedbackTopic),
      events: [
        ses.EmailSendingEvent.BOUNCE,
        ses.EmailSendingEvent.COMPLAINT,
        ses.EmailSendingEvent.DELIVERY,
      ],
    });

    // Shared HMAC key for one-click unsubscribe tokens: the digest Lambda signs the per-user token
    // it embeds in each email; the public unsubscribe Lambda verifies it. Same secret must reach
    // both. Generated once and stored in Secrets Manager (no plaintext key in code or env at rest).
    const unsubscribeSecret = new secretsmanager.Secret(scope, "DigestUnsubscribeSecret", {
      description: "HMAC key for GrantWell digest one-click unsubscribe tokens",
      generateSecretString: {
        passwordLength: 48,
        excludePunctuation: true,
      },
    });
    NagSuppressions.addResourceSuppressions(unsubscribeSecret, [
      { id: "AwsSolutions-SMG4", reason: "Rotating the HMAC key would break the unsubscribe link in every email already sent." },
    ]);

    const notifications = new NotificationsStack(scope, "NotificationsStack", {
      siteUrl: config.siteUrl,
      branding: config.branding,
      digestLogoWidth: props.digestLogoWidth,
      userNotificationPrefsTable: tables.userNotificationPrefsTable,
      nofoMetadataTable: tables.nofoMetadataTable,
      digestSendLogTable: tables.digestSendLogTable,
      digestSuppressionTable: tables.digestSuppressionTable,
      userPool: props.userPool,
      jsSharedLayer: jsSharedLayer,
      sesConfigurationSet: sesConfigurationSet,
      sesFeedbackTopicArn: sesFeedbackTopic.topicArn,
      unsubscribeSecret: unsubscribeSecret,
      notificationSender: notificationSender,
      stateEnv: STATE_ENV,
      nofoProcessingReviewTable: tables.nofoProcessingReviewTable,
      processingQueueEmail: processingQueueEmailEnabled(config)
        ? { recipientsParameter: queueEmailRecipientsParameter(config), deploymentId: config.id }
        : undefined,
    });

    // Ensure the identity exists before the sender-scoped policies are exercised.
    if (notificationEmailIdentity) {
      notifications.node.addDependency(notificationEmailIdentity);
    }

    this.notificationDigestFunction = notifications.notificationDigestFunction;
    this.notificationUnsubscribeFunction =
      notifications.notificationUnsubscribeFunction;
    this.processingQueueEmailFunction = notifications.processingQueueEmailFunction;

    const titanSearchInvoke = new iam.PolicyStatement({
      effect: iam.Effect.ALLOW,
      actions: ["bedrock:InvokeModel"],
      resources: [titanFoundationModelArn, titanSearchProfile.attrInferenceProfileArn],
    });
    // ListBucket makes a missing index file a 404 (index still building), not a 403.
    const listArtifacts = new iam.PolicyStatement({
      effect: iam.Effect.ALLOW,
      actions: ["s3:ListBucket"],
      resources: [buckets.grantArtifactsBucket.bucketArn],
    });

    const aiGrantSearchFunction = nodeFunction(scope, "AIGrantSearchFunction", {
      dir: "landing-page/ai-grant-search",
      sharedLayer: jsSharedLayer,
      environment: {
        ...renamedEnv("ARTIFACTS_BUCKET", "SEARCH_INDEX_BUCKET", buckets.grantArtifactsBucket.bucketName),
        NOFO_METADATA_TABLE_NAME: tables.nofoMetadataTable.tableName,
        FEATURE_ROLLOUT_TABLE_NAME: tables.featureRolloutTable.tableName,
        TITAN_MODEL_ID: titanSearchProfile.attrInferenceProfileArn,
        ANALYTICS_TABLE_NAME: tables.analyticsTable.tableName,
        ...STATE_ENV,
      },
      timeout: cdk.Duration.seconds(30),
      // Holds the decoded index (about 8 MB for 2,000 grants); more memory also means more CPU for ranking.
      memorySize: 1024,
    });
    tables.analyticsTable.grantWriteData(aiGrantSearchFunction);
    aiGrantSearchFunction.addToRolePolicy(titanSearchInvoke);
    aiGrantSearchFunction.addToRolePolicy(listArtifacts);
    aiGrantSearchFunction.addToRolePolicy(
      new iam.PolicyStatement({
        effect: iam.Effect.ALLOW,
        actions: ["s3:GetObject"],
        resources: [buckets.grantArtifactsBucket.arnForObjects("_search/*")],
      })
    );
    aiGrantSearchFunction.addToRolePolicy(
      new iam.PolicyStatement({
        effect: iam.Effect.ALLOW,
        actions: ["dynamodb:GetItem", "dynamodb:Scan"],
        resources: [tables.nofoMetadataTable.tableArn, tables.featureRolloutTable.tableArn],
      })
    );

    // Search index builder: summary.json changes reach it through this queue, so a burst of
    // publishes, renames or edits becomes one incremental build.
    const searchIndexDlq = new sqs.Queue(scope, "SearchIndexDLQ", {
      enforceSSL: true,
      retentionPeriod: cdk.Duration.days(14),
    });
    const searchIndexQueue = new sqs.Queue(scope, "SearchIndexQueue", {
      enforceSSL: true,
      deliveryDelay: cdk.Duration.seconds(30),
      visibilityTimeout: cdk.Duration.minutes(20),
      retentionPeriod: cdk.Duration.days(4),
      deadLetterQueue: { queue: searchIndexDlq, maxReceiveCount: 3 },
    });

    const searchIndexBuilderFunction = nodeFunction(scope, "SearchIndexBuilderFunction", {
      dir: "landing-page/ai-grant-search",
      handler: "builder.handler",
      environment: {
        ARTIFACTS_BUCKET: buckets.grantArtifactsBucket.bucketName,
        BUCKET: buckets.grantBucket.bucketName,
        NOFO_METADATA_TABLE_NAME: tables.nofoMetadataTable.tableName,
        TITAN_MODEL_ID: titanSearchProfile.attrInferenceProfileArn,
        HAIKU_MODEL_ID: haikuSearchProfile.attrInferenceProfileArn,
        QUEUE_URL: searchIndexQueue.queueUrl,
      },
      timeout: cdk.Duration.minutes(15),
      memorySize: 1024,
      retryAttempts: 1,
      description: "Rebuilds the per-grant AI search index in the grant artifacts bucket",
    });
    searchIndexBuilderFunction.addToRolePolicy(titanSearchInvoke);
    searchIndexBuilderFunction.addToRolePolicy(
      new iam.PolicyStatement({
        effect: iam.Effect.ALLOW,
        actions: ["bedrock:InvokeModel"],
        resources: haikuSearch.invokeResources,
      })
    );
    searchIndexBuilderFunction.addToRolePolicy(listArtifacts);
    searchIndexBuilderFunction.addToRolePolicy(
      new iam.PolicyStatement({
        effect: iam.Effect.ALLOW,
        actions: ["s3:GetObject"],
        resources: [buckets.grantArtifactsBucket.arnForObjects("*")],
      })
    );
    searchIndexBuilderFunction.addToRolePolicy(
      new iam.PolicyStatement({
        effect: iam.Effect.ALLOW,
        actions: ["s3:PutObject", "s3:DeleteObject"],
        resources: [buckets.grantArtifactsBucket.arnForObjects("_search/*")],
      })
    );
    // Summaries written before the artifacts bucket existed are still read from the grant bucket.
    searchIndexBuilderFunction.addToRolePolicy(
      new iam.PolicyStatement({
        effect: iam.Effect.ALLOW,
        actions: ["s3:GetObject"],
        resources: [buckets.grantBucket.arnForObjects("*/summary.json"), buckets.grantBucket.arnForObjects("*/raw-text.txt")],
      })
    );
    searchIndexBuilderFunction.addToRolePolicy(
      new iam.PolicyStatement({
        effect: iam.Effect.ALLOW,
        actions: ["s3:ListBucket"],
        resources: [buckets.grantBucket.bucketArn],
      })
    );
    searchIndexBuilderFunction.addToRolePolicy(
      new iam.PolicyStatement({
        effect: iam.Effect.ALLOW,
        actions: ["dynamodb:Scan"],
        resources: [tables.nofoMetadataTable.tableArn],
      })
    );
    searchIndexBuilderFunction.addToRolePolicy(
      new iam.PolicyStatement({
        effect: iam.Effect.ALLOW,
        actions: ["sqs:SendMessage"],
        resources: [searchIndexQueue.queueArn],
      })
    );
    searchIndexBuilderFunction.addEventSource(
      new SqsEventSource(searchIndexQueue, {
        batchSize: 100,
        maxBatchingWindow: cdk.Duration.seconds(60),
        maxConcurrency: 2,
      })
    );

    // Every grant change writes or removes <grant>/summary.json: publish, admin edits, status
    // and archive changes, rename (copy + delete), promote-copy and delete.
    for (const eventType of [s3.EventType.OBJECT_CREATED, s3.EventType.OBJECT_REMOVED]) {
      buckets.grantArtifactsBucket.addEventNotification(eventType, new s3n.SqsDestination(searchIndexQueue), { suffix: "/summary.json" });
    }

    new events.Rule(scope, "SearchIndexNightlyRule", {
      schedule: utcCron(SCHEDULES.searchIndexRebuild),
      description: "Nightly full rebuild of the AI grant search index",
      targets: [new targets.LambdaFunction(searchIndexBuilderFunction, { event: events.RuleTargetInput.fromObject({ full: true }) })],
    });

    // The first deploy queues a build so the index exists soon after; bump the key to rebuild on deploy.
    const initialBuild: cr.AwsSdkCall = {
      service: "SQS",
      action: "sendMessage",
      parameters: { QueueUrl: searchIndexQueue.queueUrl, MessageBody: JSON.stringify({ deploy: "search-index-v1" }) },
      physicalResourceId: cr.PhysicalResourceId.of("search-index-initial-build"),
    };
    const searchIndexInitialBuild = new cr.AwsCustomResource(scope, "SearchIndexInitialBuild", {
      onCreate: initialBuild,
      onUpdate: initialBuild,
      policy: cr.AwsCustomResourcePolicy.fromStatements([
        new iam.PolicyStatement({ actions: ["sqs:SendMessage"], resources: [searchIndexQueue.queueArn] }),
      ]),
      installLatestAwsSdk: false,
    });
    searchIndexInitialBuild.node.addDependency(searchIndexBuilderFunction);

    this.searchIndexBuilderFunction = searchIndexBuilderFunction;
    this.searchIndexDlq = searchIndexDlq;
    this.aiGrantSearchFunction = aiGrantSearchFunction;

    const userProfileFunction = nodeFunction(scope, "UserProfileFunction", {
      dir: "user-management/user-profile",
      sharedLayer: jsSharedLayer,
      environment: {
        ANALYTICS_TABLE_NAME: tables.analyticsTable.tableName,
        ...STATE_ENV,
        ...(regions(config).length && { REGIONS: JSON.stringify(regions(config)) }),
        ...(profileForm(config) && { PROFILE_FORM: profileFormEnv(config) }),
      },
      timeout: cdk.Duration.seconds(30),
    });
    tables.analyticsTable.grantReadWriteData(userProfileFunction);
    this.userProfileFunction = userProfileFunction;

    const analyticsFunction = nodeFunction(scope, "AnalyticsFunction", {
      dir: "analytics",
      sharedLayer: jsSharedLayer,
      environment: {
        ANALYTICS_TABLE_NAME: tables.analyticsTable.tableName,
        DRAFT_TABLE_NAME: tables.draftTable.tableName,
        USER_POOL_ID: props.userPool.userPoolId,
        ...STATE_ENV,
        US_STATES: usStatesEnv(),
      },
      timeout: cdk.Duration.seconds(60),
      memorySize: 512,
    });
    tables.analyticsTable.grantReadData(analyticsFunction);
    tables.draftTable.grantReadData(analyticsFunction);
    props.userPool.grant(analyticsFunction, "cognito-idp:ListUsers");
    this.analyticsFunction = analyticsFunction;

    // Application outcomes: users record and are reminded about them; admins read them all.
    const applicationOutcomesFunction = nodeFunction(scope, "ApplicationOutcomesFunction", {
      dir: "application-outcomes",
      sharedLayer: jsSharedLayer,
      environment: {
        OUTCOME_TABLE_NAME: tables.applicationOutcomeTable.tableName,
        DRAFT_TABLE_NAME: tables.draftTable.tableName,
        NOFO_METADATA_TABLE_NAME: tables.nofoMetadataTable.tableName,
        ANALYTICS_TABLE_NAME: tables.analyticsTable.tableName,
        USER_POOL_ID: props.userPool.userPoolId,
        ...STATE_ENV,
      },
      timeout: cdk.Duration.seconds(30),
      memorySize: 512,
    });
    tables.applicationOutcomeTable.grantReadWriteData(applicationOutcomesFunction);
    tables.draftTable.grantReadData(applicationOutcomesFunction);
    tables.nofoMetadataTable.grantReadData(applicationOutcomesFunction);
    tables.analyticsTable.grantReadData(applicationOutcomesFunction);
    props.userPool.grant(applicationOutcomesFunction, "cognito-idp:ListUsers");
    this.applicationOutcomesFunction = applicationOutcomesFunction;

    const feedbackProxyFunction = nodeFunction(scope, "FeedbackProxyFunction", {
      dir: "feedback-proxy",
      timeout: cdk.Duration.seconds(15),
      environment: {
        FEEDBACK_FORM_URL: config.feedbackFormUrl ?? "",
      },
    });

    this.feedbackProxyFunction = feedbackProxyFunction;
  }
}
