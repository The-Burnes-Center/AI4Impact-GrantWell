/**
 * Nested stack holding the NOFO processing pipeline: the seven Step Functions task Lambdas,
 * the state machine itself, the SQS dispatcher, the DLQ drain job and the admin review API
 * Lambda. Split out of the main app stack to stay under the 500-resource CloudFormation
 * limit.
 *
 * The processing queue and both DLQs, the NOFO bucket, the metadata/review tables and the
 * Bedrock inference profiles stay in the parent: they are shared with functions outside this stack.
 *
 * The admin Lambda comes along even though it is an API handler, because it invokes the
 * publish Lambda by name (PUBLISH_FUNCTION_NAME) — keeping the pair together keeps that
 * wiring inside one stack.
 */

import * as cdk from "aws-cdk-lib";
import { Construct } from "constructs";

import * as lambda from "aws-cdk-lib/aws-lambda";
import * as iam from "aws-cdk-lib/aws-iam";
import * as events from "aws-cdk-lib/aws-events";
import * as targets from "aws-cdk-lib/aws-events-targets";
import * as s3 from "aws-cdk-lib/aws-s3";
import * as sqs from "aws-cdk-lib/aws-sqs";
import * as sfn from "aws-cdk-lib/aws-stepfunctions";
import { SqsEventSource } from "aws-cdk-lib/aws-lambda-event-sources";
import { Table } from "aws-cdk-lib/aws-dynamodb";

import { NofoProcessingStateMachine } from "../step-functions/nofo-processing";
import { nodeFunction, NodeFunctionProps } from "./node-function";
import {
  bedrockInvokePolicy,
  metadataTableReadWritePolicy,
  reviewTableReadWritePolicy,
  s3ListBucketPolicy,
  s3ObjectReadWriteDeletePolicy,
  s3ReadOnlyPolicy,
  s3ReadWritePolicy,
  textractPolicy,
} from "./shared-policies";

export interface NofoPipelineStackProps extends cdk.NestedStackProps {
  readonly ffioNofosBucket: s3.Bucket;
  readonly grantArtifactsBucket: s3.Bucket;
  readonly nofoMetadataTable: Table;
  readonly nofoProcessingReviewTable: Table;
  /** Shared with functions outside this stack, so it stays in the parent. */
  readonly jsSharedLayer: lambda.ILayerVersion;
  /** Bedrock application inference profiles owned by the parent. */
  readonly sonnetNofoProfileArn: string;
  readonly haikuNofoProfileArn: string;
  /**
   * ARN/URL of the processing queue, which stays in the parent (the bucket notifications that
   * feed it and its DLQ are parent-owned). Imported rather than passed as the Queue object:
   * SqsEventSource binds against a concrete Queue in another stack and a nested stack may not
   * depend on its parent.
   */
  readonly nofoProcessingQueueArn: string;
  readonly nofoProcessingQueueUrl: string;
  readonly nofoProcessingDlqArn: string;
  readonly nofoProcessingDlqUrl: string;
  readonly scraperDownloadDlqArn: string;
  readonly scraperDownloadDlqUrl: string;
  readonly stateEnv: Record<string, string>;
  readonly stackName: string;
}

export function citeRequirementsFunctionName(stackName: string): string {
  return `${stackName}-citeRequirementsFunction`;
}

export function citeRequirementsFunctionArn(stackName: string, region: string, account: string): string {
  return `arn:aws:lambda:${region}:${account}:function:${citeRequirementsFunctionName(stackName)}`;
}

function swapPolicy(grantBucketArn: string, artifactsBucketArn: string): iam.PolicyStatement {
  return new iam.PolicyStatement({
    effect: iam.Effect.ALLOW,
    actions: ["s3:GetObjectVersion", "s3:DeleteObject"],
    resources: [`${grantBucketArn}/*`, `${artifactsBucketArn}/*`],
  });
}

export class NofoPipelineStack extends cdk.NestedStack {
  public readonly nofoProcessingStateMachine: sfn.StateMachine;
  public readonly nofoAdminFunction: lambda.Function;
  public readonly extractTextFunction: lambda.Function;
  public readonly extractAndAnalyzeFunction: lambda.Function;
  public readonly synthesizeFunction: lambda.Function;
  public readonly contentCheckFunction: lambda.Function;
  public readonly dispatcherFunction: lambda.Function;
  public readonly dlqProcessorFunction: lambda.Function;

  constructor(scope: Construct, id: string, props: NofoPipelineStackProps) {
    super(scope, id, props);

    const artifactsBucketArn = props.grantArtifactsBucket.bucketArn;

    const pipelineFunction = (
      id: string,
      handlerDir: string,
      fnProps: Omit<NodeFunctionProps, "dir" | "handler" | "sharedLayer">,
      { layer = true } = {}
    ) =>
      nodeFunction(this, id, {
        ...fnProps,
        dir: "nofo-pipeline",
        handler: `${handlerDir}/index.handler`,
        sharedLayer: layer ? props.jsSharedLayer : undefined,
      });

    const extractTextFunction = pipelineFunction("ExtractTextFunction", "extract-text", {
      environment: {
        ARTIFACTS_BUCKET: props.grantArtifactsBucket.bucketName,
        NOFO_METADATA_TABLE_NAME: props.nofoMetadataTable.tableName,
      },
      timeout: cdk.Duration.minutes(15),
      memorySize: 512,
    });
    extractTextFunction.addToRolePolicy(s3ReadWritePolicy(props.ffioNofosBucket.bucketArn));
    extractTextFunction.addToRolePolicy(s3ReadWritePolicy(artifactsBucketArn));
    // Reads the exact staged version its run was started for (Textract reads with these permissions).
    extractTextFunction.addToRolePolicy(
      new iam.PolicyStatement({
        effect: iam.Effect.ALLOW,
        actions: ["s3:GetObjectVersion"],
        resources: [props.grantArtifactsBucket.arnForObjects("_pending/*")],
      })
    );
    extractTextFunction.addToRolePolicy(textractPolicy());
    extractTextFunction.addToRolePolicy(metadataTableReadWritePolicy(props.nofoMetadataTable.tableArn));

    const extractAndAnalyzeFunction = pipelineFunction("ExtractAndAnalyzeFunction", "extract-and-analyze", {
      environment: {
        ARTIFACTS_BUCKET: props.grantArtifactsBucket.bucketName,
        NOFO_METADATA_TABLE_NAME: props.nofoMetadataTable.tableName,
        SONNET_MODEL_ID: props.sonnetNofoProfileArn,
      },
      timeout: cdk.Duration.minutes(15),
      memorySize: 512,
    });
    extractAndAnalyzeFunction.addToRolePolicy(s3ReadWritePolicy(props.ffioNofosBucket.bucketArn));
    extractAndAnalyzeFunction.addToRolePolicy(s3ReadOnlyPolicy(artifactsBucketArn));
    extractAndAnalyzeFunction.addToRolePolicy(bedrockInvokePolicy());
    extractAndAnalyzeFunction.addToRolePolicy(metadataTableReadWritePolicy(props.nofoMetadataTable.tableArn));

    const synthesizeFunction = pipelineFunction("SynthesizeFunction", "synthesize", {
      environment: {
        ARTIFACTS_BUCKET: props.grantArtifactsBucket.bucketName,
        NOFO_METADATA_TABLE_NAME: props.nofoMetadataTable.tableName,
        HAIKU_MODEL_ID: props.haikuNofoProfileArn,
      },
      timeout: cdk.Duration.minutes(5),
      memorySize: 512,
    });
    synthesizeFunction.addToRolePolicy(s3ReadWritePolicy(props.ffioNofosBucket.bucketArn));
    synthesizeFunction.addToRolePolicy(s3ReadOnlyPolicy(artifactsBucketArn));
    synthesizeFunction.addToRolePolicy(bedrockInvokePolicy());
    synthesizeFunction.addToRolePolicy(metadataTableReadWritePolicy(props.nofoMetadataTable.tableArn));

    const contentCheckFunction = pipelineFunction("ValidateFunction", "validate", {
      environment: {
        NOFO_METADATA_TABLE_NAME: props.nofoMetadataTable.tableName,
      },
      timeout: cdk.Duration.minutes(3),
      memorySize: 512,
    }, { layer: false });
    contentCheckFunction.addToRolePolicy(metadataTableReadWritePolicy(props.nofoMetadataTable.tableArn));

    const verifySummaryFunction = pipelineFunction("VerifySummaryFunction", "verify-summary", {
      environment: {
        ARTIFACTS_BUCKET: props.grantArtifactsBucket.bucketName,
        BUCKET: props.ffioNofosBucket.bucketName,
        HAIKU_MODEL_ID: props.haikuNofoProfileArn,
        SONNET_MODEL_ID: props.sonnetNofoProfileArn,
        NOFO_METADATA_TABLE_NAME: props.nofoMetadataTable.tableName,
      },
      timeout: cdk.Duration.minutes(15),
      memorySize: 1024,
      description: "Checks every requirement item against the grant before it can publish",
    });
    verifySummaryFunction.addToRolePolicy(metadataTableReadWritePolicy(props.nofoMetadataTable.tableArn));
    verifySummaryFunction.addToRolePolicy(s3ReadOnlyPolicy(artifactsBucketArn));
    verifySummaryFunction.addToRolePolicy(s3ReadOnlyPolicy(props.ffioNofosBucket.bucketArn));
    verifySummaryFunction.addToRolePolicy(
      new iam.PolicyStatement({
        effect: iam.Effect.ALLOW,
        actions: ["s3:PutObject"],
        resources: [props.grantArtifactsBucket.arnForObjects("*/requirements-citations.json")],
      })
    );
    verifySummaryFunction.addToRolePolicy(bedrockInvokePolicy());

    // Publish and the parent's summary editor invoke it by this name, so no stack references it.
    const citeRequirementsName = citeRequirementsFunctionName(props.stackName);
    const citeRequirementsArn = citeRequirementsFunctionArn(props.stackName, cdk.Stack.of(this).region, cdk.Stack.of(this).account);
    const citeRequirementsFunction = pipelineFunction("CiteRequirementsFunction", "cite-requirements", {
      functionName: citeRequirementsName,
      environment: {
        ARTIFACTS_BUCKET: props.grantArtifactsBucket.bucketName,
        BUCKET: props.ffioNofosBucket.bucketName,
        HAIKU_MODEL_ID: props.haikuNofoProfileArn,
        // The live check ({verifyLive}) runs the same Sonnet meaning check as VerifySummary.
        SONNET_MODEL_ID: props.sonnetNofoProfileArn,
        NOFO_METADATA_TABLE_NAME: props.nofoMetadataTable.tableName,
      },
      timeout: cdk.Duration.minutes(15),
      memorySize: 1024,
      description: "Cites the grant passage behind each requirement on the Requirements page",
    });
    citeRequirementsFunction.configureAsyncInvoke({ retryAttempts: 1, maxEventAge: cdk.Duration.hours(1) });
    citeRequirementsFunction.addToRolePolicy(s3ReadOnlyPolicy(artifactsBucketArn));
    citeRequirementsFunction.addToRolePolicy(s3ReadOnlyPolicy(props.ffioNofosBucket.bucketArn));
    citeRequirementsFunction.addToRolePolicy(
      new iam.PolicyStatement({
        effect: iam.Effect.ALLOW,
        actions: ["s3:PutObject"],
        resources: [
          props.grantArtifactsBucket.arnForObjects("*/requirements-citations.json"),
          props.grantArtifactsBucket.arnForObjects("_verification/*"),
        ],
      })
    );
    citeRequirementsFunction.addToRolePolicy(bedrockInvokePolicy());
    citeRequirementsFunction.addToRolePolicy(
      new iam.PolicyStatement({
        effect: iam.Effect.ALLOW,
        actions: ["dynamodb:GetItem", "dynamodb:Query"],
        resources: [props.nofoMetadataTable.tableArn, `${props.nofoMetadataTable.tableArn}/index/*`],
      })
    );
    citeRequirementsFunction.addToRolePolicy(
      new iam.PolicyStatement({ effect: iam.Effect.ALLOW, actions: ["lambda:InvokeFunction"], resources: [citeRequirementsArn] })
    );
    // 07:00 UTC, after the 06:30 search index rebuild. Also catches grants whose async call failed.
    new events.Rule(this, "CiteRequirementsNightlyRule", {
      schedule: events.Schedule.cron({ minute: "0", hour: "7" }),
      description: "Cites requirements for grants whose citations are missing or stale",
      targets: [new targets.LambdaFunction(citeRequirementsFunction, { event: events.RuleTargetInput.fromObject({ reconcile: true }) })],
    });

    const publishFunction = pipelineFunction("PublishFunction", "publish", {
      environment: {
        BUCKET: props.ffioNofosBucket.bucketName,
        ARTIFACTS_BUCKET: props.grantArtifactsBucket.bucketName,
        NOFO_METADATA_TABLE_NAME: props.nofoMetadataTable.tableName,
        CITE_REQUIREMENTS_FUNCTION_NAME: citeRequirementsName,
      },
      timeout: cdk.Duration.minutes(2),
      memorySize: 256,
    });
    publishFunction.addToRolePolicy(
      new iam.PolicyStatement({ effect: iam.Effect.ALLOW, actions: ["lambda:InvokeFunction"], resources: [citeRequirementsArn] })
    );
    publishFunction.addToRolePolicy(s3ReadWritePolicy(props.ffioNofosBucket.bucketArn));
    publishFunction.addToRolePolicy(s3ReadWritePolicy(artifactsBucketArn));
    // Swapping a staged version in, or putting the published one back (shared/swap.mjs).
    publishFunction.addToRolePolicy(swapPolicy(props.ffioNofosBucket.bucketArn, artifactsBucketArn));
    publishFunction.addToRolePolicy(metadataTableReadWritePolicy(props.nofoMetadataTable.tableArn));

    const quarantineFunction = pipelineFunction("QuarantineFunction", "quarantine", {
      environment: {
        ARTIFACTS_BUCKET: props.grantArtifactsBucket.bucketName,
        BUCKET: props.ffioNofosBucket.bucketName,
        REVIEW_TABLE_NAME: props.nofoProcessingReviewTable.tableName,
        NOFO_METADATA_TABLE_NAME: props.nofoMetadataTable.tableName,
      },
      timeout: cdk.Duration.minutes(1),
      memorySize: 256,
    });
    quarantineFunction.addToRolePolicy(s3ReadWritePolicy(props.ffioNofosBucket.bucketArn));
    quarantineFunction.addToRolePolicy(s3ReadOnlyPolicy(artifactsBucketArn));
    quarantineFunction.addToRolePolicy(reviewTableReadWritePolicy(props.nofoProcessingReviewTable.tableArn));
    quarantineFunction.addToRolePolicy(metadataTableReadWritePolicy(props.nofoMetadataTable.tableArn));

    // The live-grant check unpublishes through the same Quarantine Lambda a new failing grant goes to.
    citeRequirementsFunction.addEnvironment("QUARANTINE_FUNCTION_NAME", quarantineFunction.functionName);
    citeRequirementsFunction.addToRolePolicy(
      new iam.PolicyStatement({ effect: iam.Effect.ALLOW, actions: ["lambda:InvokeFunction"], resources: [quarantineFunction.functionArn] })
    );

    const nofoProcessing = new NofoProcessingStateMachine(
      this,
      "NofoProcessingPipeline",
      {
        extractTextFunction,
        extractAndAnalyzeFunction,
        synthesizeFunction,
        verifySummaryFunction,
        contentCheckFunction,
        publishFunction,
        quarantineFunction,
      }
    );

    this.nofoProcessingStateMachine = nofoProcessing.stateMachine;

    const dispatcherFunction = pipelineFunction("PipelineDispatcherFunction", "dispatcher", {
      environment: {
        STATE_MACHINE_ARN: nofoProcessing.stateMachine.stateMachineArn,
        NOFO_METADATA_TABLE_NAME: props.nofoMetadataTable.tableName,
        REVIEW_TABLE_NAME: props.nofoProcessingReviewTable.tableName,
        ARTIFACTS_BUCKET: props.grantArtifactsBucket.bucketName,
        BUCKET: props.ffioNofosBucket.bucketName,
      },
      // Only starts executions; the state machine can run 45 min.
      timeout: cdk.Duration.minutes(1),
      memorySize: 256,
    });

    dispatcherFunction.addToRolePolicy(metadataTableReadWritePolicy(props.nofoMetadataTable.tableArn));
    dispatcherFunction.addToRolePolicy(reviewTableReadWritePolicy(props.nofoProcessingReviewTable.tableArn));
    // Reads whether the grant already has a published summary.json, which keeps it live.
    dispatcherFunction.addToRolePolicy(s3ReadOnlyPolicy(artifactsBucketArn));
    dispatcherFunction.addToRolePolicy(s3ReadOnlyPolicy(props.ffioNofosBucket.bucketArn));
    // Copies a live grant's document into _pending/ for its new version's run, and clears an earlier run's files there.
    dispatcherFunction.addToRolePolicy(
      new iam.PolicyStatement({
        effect: iam.Effect.ALLOW,
        actions: ["s3:PutObject", "s3:DeleteObject"],
        resources: [props.grantArtifactsBucket.arnForObjects("_pending/*")],
      })
    );
    nofoProcessing.stateMachine.grantStartExecution(dispatcherFunction);
    dispatcherFunction.addToRolePolicy(
      new iam.PolicyStatement({
        effect: iam.Effect.ALLOW,
        actions: ["states:DescribeExecution", "states:StopExecution"],
        resources: ["*"],
      })
    );

    const nofoProcessingQueue = sqs.Queue.fromQueueAttributes(
      this,
      "NOFOProcessingQueue",
      {
        queueArn: props.nofoProcessingQueueArn,
        queueUrl: props.nofoProcessingQueueUrl,
      }
    );

    dispatcherFunction.addEventSource(
      new SqsEventSource(nofoProcessingQueue, {
        batchSize: 1,
        maxConcurrency: 5,
        reportBatchItemFailures: true,
      })
    );

    const dlqProcessorFunction = pipelineFunction("DLQProcessorFunction", "dlq-processor", {
      environment: {
        DLQ_URL: props.nofoProcessingDlqUrl,
        SCRAPER_DLQ_URL: props.scraperDownloadDlqUrl,
        REVIEW_TABLE_NAME: props.nofoProcessingReviewTable.tableName,
        NOFO_METADATA_TABLE_NAME: props.nofoMetadataTable.tableName,
        ARTIFACTS_BUCKET: props.grantArtifactsBucket.bucketName,
        BUCKET: props.ffioNofosBucket.bucketName,
      },
      timeout: cdk.Duration.minutes(5),
      memorySize: 256,
    }, { layer: false });
    dlqProcessorFunction.addToRolePolicy(reviewTableReadWritePolicy(props.nofoProcessingReviewTable.tableArn));
    dlqProcessorFunction.addToRolePolicy(metadataTableReadWritePolicy(props.nofoMetadataTable.tableArn));
    dlqProcessorFunction.addToRolePolicy(s3ReadOnlyPolicy(artifactsBucketArn));
    dlqProcessorFunction.addToRolePolicy(s3ReadOnlyPolicy(props.ffioNofosBucket.bucketArn));
    dlqProcessorFunction.addToRolePolicy(
      new iam.PolicyStatement({
        effect: iam.Effect.ALLOW,
        actions: ["sqs:ReceiveMessage", "sqs:DeleteMessage", "sqs:GetQueueAttributes"],
        resources: [props.nofoProcessingDlqArn, props.scraperDownloadDlqArn],
      })
    );

    const dlqProcessorRule = new events.Rule(this, "DLQProcessorSchedule", {
      schedule: events.Schedule.rate(cdk.Duration.minutes(15)),
      description: "Process DLQ items into review table every 15 minutes",
    });
    dlqProcessorRule.addTarget(new targets.LambdaFunction(dlqProcessorFunction));

    const nofoAdminFunction = pipelineFunction("NofoAdminFunction", "admin", {
      environment: {
        REVIEW_TABLE_NAME: props.nofoProcessingReviewTable.tableName,
        NOFO_METADATA_TABLE_NAME: props.nofoMetadataTable.tableName,
        BUCKET: props.ffioNofosBucket.bucketName,
        ARTIFACTS_BUCKET: props.grantArtifactsBucket.bucketName,
        PUBLISH_FUNCTION_NAME: publishFunction.functionName,
        HAIKU_MODEL_ID: props.haikuNofoProfileArn,
        ...props.stateEnv,
      },
      timeout: cdk.Duration.seconds(30),
      memorySize: 256,
    });
    nofoAdminFunction.addToRolePolicy(reviewTableReadWritePolicy(props.nofoProcessingReviewTable.tableArn));
    nofoAdminFunction.addToRolePolicy(metadataTableReadWritePolicy(props.nofoMetadataTable.tableArn));
    nofoAdminFunction.addToRolePolicy(bedrockInvokePolicy());
    nofoAdminFunction.addToRolePolicy(
      new iam.PolicyStatement({
        effect: iam.Effect.ALLOW,
        actions: ["lambda:InvokeFunction"],
        resources: [publishFunction.functionArn],
      })
    );
    nofoAdminFunction.addToRolePolicy(
      new iam.PolicyStatement({
        effect: iam.Effect.ALLOW,
        actions: ["s3:ListBucket", "s3:GetObject", "s3:DeleteObject", "s3:PutObject"],
        resources: [
          props.ffioNofosBucket.bucketArn,
          props.ffioNofosBucket.bucketArn + "/*",
        ],
      })
    );
    nofoAdminFunction.addToRolePolicy(s3ListBucketPolicy(artifactsBucketArn));
    nofoAdminFunction.addToRolePolicy(s3ObjectReadWriteDeletePolicy(artifactsBucketArn));
    nofoAdminFunction.addToRolePolicy(swapPolicy(props.ffioNofosBucket.bucketArn, artifactsBucketArn));
    nofoAdminFunction.addToRolePolicy(
      new iam.PolicyStatement({
        effect: iam.Effect.ALLOW,
        actions: ["dynamodb:DeleteItem"],
        resources: [props.nofoMetadataTable.tableArn],
      })
    );

    this.nofoAdminFunction = nofoAdminFunction;
    this.extractTextFunction = extractTextFunction;
    this.extractAndAnalyzeFunction = extractAndAnalyzeFunction;
    this.synthesizeFunction = synthesizeFunction;
    this.contentCheckFunction = contentCheckFunction;
    this.dispatcherFunction = dispatcherFunction;
    this.dlqProcessorFunction = dlqProcessorFunction;
  }
}
