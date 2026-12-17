/**
 * Nested stack holding the document-conversion Lambda functions (HTML/DOCX <-> PDF)
 * and the layers used only by them. Split out of the main app stack to stay under
 * the 500-resource CloudFormation limit.
 */

import { NagSuppressions } from "cdk-nag";
import * as cdk from "aws-cdk-lib";
import { Construct } from "constructs";
import * as path from "path";

import * as iam from "aws-cdk-lib/aws-iam";
import * as lambda from "aws-cdk-lib/aws-lambda";
import * as s3 from "aws-cdk-lib/aws-s3";
import * as s3n from "aws-cdk-lib/aws-s3-notifications";
import { Table } from "aws-cdk-lib/aws-dynamodb";

import { renamedEnv } from "./node-function";
import {
  s3ListBucketPolicy,
  s3ObjectReadWriteDeletePolicy,
} from "./shared-policies";

export interface DocumentConversionStackProps extends cdk.NestedStackProps {
  /** The app stack's name, which prefixes the layer names. */
  readonly stackName: string;
  readonly grantBucket: s3.Bucket;
  readonly grantArtifactsBucket: s3.Bucket;
  readonly analyticsTable: Table;
  /** Shared with functions outside this stack, so it stays in the parent. */
  readonly jsSharedLayer: lambda.ILayerVersion;
  readonly nofoProcessingReviewTable: Table;
  readonly draftGenerationJobsTable: Table;
  readonly stateEnv: Record<string, string>;
}

export class DocumentConversionStack extends cdk.NestedStack {
  public readonly applicationPdfGeneratorFunction: lambda.Function;
  public readonly applicationDocxGeneratorFunction: lambda.Function;
  public readonly applicationExportsBucket: s3.Bucket;

  constructor(
    scope: Construct,
    id: string,
    props: DocumentConversionStackProps
  ) {
    super(scope, id, props);

    const puppeteerRuntime = lambda.Runtime.NODEJS_24_X;

    // Note: @sparticuz/chromium v131+ bundles all required dependencies, so no separate Chromium layer is needed
    const puppeteerCoreLayer = new lambda.LayerVersion(
      this,
      "PuppeteerCoreLayer",
      {
        layerVersionName: `${props.stackName}-puppeteer-core-layer`,
        compatibleRuntimes: [puppeteerRuntime],
        code: lambda.Code.fromAsset(
          path.join(__dirname, "layers/puppeteer-core-layer.zip")
        ),
        description: "Puppeteer Core and dependencies for Lambda",
      }
    );

    const htmlToPdfConverterFunction = new lambda.Function(
      this,
      "HtmlToPdfConverterFunction",
      {
        runtime: puppeteerRuntime,
        code: lambda.Code.fromAsset(
          path.join(__dirname, "landing-page/html-to-pdf-converter")),
        handler: "index.handler",
        layers: [puppeteerCoreLayer, props.jsSharedLayer],
        environment: {
          ARTIFACTS_BUCKET: props.grantArtifactsBucket.bucketName,
          REVIEW_TABLE_NAME: props.nofoProcessingReviewTable.tableName,
        },
        timeout: cdk.Duration.minutes(5),
        memorySize: 1024, // PDF conversion with Chromium can be memory-intensive
      }
    );
    props.nofoProcessingReviewTable.grantWriteData(htmlToPdfConverterFunction);

    htmlToPdfConverterFunction.addToRolePolicy(
      s3ListBucketPolicy(props.grantBucket.bucketArn)
    );
    htmlToPdfConverterFunction.addToRolePolicy(
      s3ObjectReadWriteDeletePolicy(props.grantBucket.bucketArn)
    );
    // A live grant's new version is converted into _pending/, where it waits to publish.
    htmlToPdfConverterFunction.addToRolePolicy(
      new iam.PolicyStatement({
        effect: iam.Effect.ALLOW,
        actions: ["s3:PutObject"],
        resources: [props.grantArtifactsBucket.arnForObjects("_pending/*")],
      })
    );

    props.grantBucket.addEventNotification(
      s3.EventType.OBJECT_CREATED,
      new s3n.LambdaDestination(htmlToPdfConverterFunction),
      {
        prefix: "pending-conversion/",
        suffix: ".html",
      }
    );

    const applicationExportsBucket = new s3.Bucket(this, "ApplicationExportsBucket", {
      blockPublicAccess: s3.BlockPublicAccess.BLOCK_ALL,
      encryption: s3.BucketEncryption.S3_MANAGED,
      enforceSSL: true,
      removalPolicy: cdk.RemovalPolicy.DESTROY,
      autoDeleteObjects: true,
      lifecycleRules: [{ expiration: cdk.Duration.days(1) }],
    });
    this.applicationExportsBucket = applicationExportsBucket;
    NagSuppressions.addResourceSuppressions(applicationExportsBucket, [
      { id: "AwsSolutions-S1", reason: "Holds generated exports for one day only; the export Lambdas' logs record each request." },
    ]);

    const applicationPdfGeneratorFunction = new lambda.Function(
      this,
      "ApplicationPdfGeneratorFunction",
      {
        runtime: puppeteerRuntime,
        code: lambda.Code.fromAsset(
          path.join(__dirname, "application-pdf-generator")
        ),
        handler: "index.handler",
        layers: [puppeteerCoreLayer, props.jsSharedLayer],
        environment: {
          ANALYTICS_TABLE_NAME: props.analyticsTable.tableName,
          ...props.stateEnv,
          EXPORTS_BUCKET: applicationExportsBucket.bucketName,
          ...renamedEnv("DRAFT_GENERATION_JOBS_TABLE_NAME", "EXPORT_JOBS_TABLE_NAME", props.draftGenerationJobsTable.tableName),
        },
        timeout: cdk.Duration.minutes(5),
        memorySize: 2048, // PDF conversion with Chromium can be memory-intensive
      }
    );
    props.analyticsTable.grantWriteData(applicationPdfGeneratorFunction);
    applicationExportsBucket.grantPut(applicationPdfGeneratorFunction);
    props.draftGenerationJobsTable.grantWriteData(applicationPdfGeneratorFunction);
    // Self-invoke: a start request hands the work to a second invocation. The grant sits in its own
    // policy because in the role's default policy it would point at the function while the function
    // already depends on that policy — CloudFormation rejects the loop.
    new iam.Policy(this, "ApplicationPdfGeneratorSelfInvokePolicy", {
      roles: [applicationPdfGeneratorFunction.role!],
      statements: [
        new iam.PolicyStatement({
          actions: ["lambda:InvokeFunction"],
          resources: [
            applicationPdfGeneratorFunction.functionArn,
            `${applicationPdfGeneratorFunction.functionArn}:*`,
          ],
        }),
      ],
    });

    this.applicationPdfGeneratorFunction = applicationPdfGeneratorFunction;

    const mammothLayer = new lambda.LayerVersion(this, "MammothLayer", {
      layerVersionName: `${props.stackName}-mammoth-layer`,
      compatibleRuntimes: [lambda.Runtime.NODEJS_24_X],
      code: lambda.Code.fromAsset(
        path.join(__dirname, "layers/mammoth-layer.zip")
      ),
      description: "mammoth library for DOCX text extraction",
    });

    const htmlToDocxLayer = new lambda.LayerVersion(this, "HtmlToDocxLayer", {
      layerVersionName: `${props.stackName}-html-to-docx-layer`,
      compatibleRuntimes: [lambda.Runtime.NODEJS_24_X],
      code: lambda.Code.fromAsset(
        path.join(__dirname, "layers/html-to-docx-layer.zip")
      ),
      description: "html-to-docx library for generating Word documents",
    });

    const docxToTextConverterFunction = new lambda.Function(
      this,
      "DocxToTextConverterFunction",
      {
        runtime: lambda.Runtime.NODEJS_24_X,
        code: lambda.Code.fromAsset(
          path.join(__dirname, "document-conversion/docx-to-text")
        ),
        handler: "index.handler",
        layers: [mammothLayer],
        timeout: cdk.Duration.minutes(2),
        memorySize: 512,
      }
    );

    docxToTextConverterFunction.addToRolePolicy(
      s3ListBucketPolicy(props.grantBucket.bucketArn)
    );
    docxToTextConverterFunction.addToRolePolicy(
      s3ObjectReadWriteDeletePolicy(props.grantBucket.bucketArn)
    );

    props.grantBucket.addEventNotification(
      s3.EventType.OBJECT_CREATED,
      new s3n.LambdaDestination(docxToTextConverterFunction),
      { suffix: "NOFO-File-DOCX" }
    );
    // A live grant's new version converts in place under _pending/, where it waits to publish.
    docxToTextConverterFunction.addToRolePolicy(s3ListBucketPolicy(props.grantArtifactsBucket.bucketArn));
    docxToTextConverterFunction.addToRolePolicy(
      new iam.PolicyStatement({
        effect: iam.Effect.ALLOW,
        actions: ["s3:GetObject", "s3:PutObject", "s3:DeleteObject"],
        resources: [props.grantArtifactsBucket.arnForObjects("_pending/*")],
      })
    );
    props.grantArtifactsBucket.addEventNotification(
      s3.EventType.OBJECT_CREATED,
      new s3n.LambdaDestination(docxToTextConverterFunction),
      { prefix: "_pending/", suffix: "NOFO-File-DOCX" }
    );

    const applicationDocxGeneratorFunction = new lambda.Function(
      this,
      "ApplicationDocxGeneratorFunction",
      {
        runtime: lambda.Runtime.NODEJS_24_X,
        code: lambda.Code.fromAsset(
          path.join(__dirname, "application-docx-generator")
        ),
        handler: "index.handler",
        layers: [htmlToDocxLayer, props.jsSharedLayer],
        environment: {
          ANALYTICS_TABLE_NAME: props.analyticsTable.tableName,
          ...props.stateEnv,
        },
        timeout: cdk.Duration.minutes(2),
        memorySize: 512,
      }
    );
    props.analyticsTable.grantWriteData(applicationDocxGeneratorFunction);

    this.applicationDocxGeneratorFunction = applicationDocxGeneratorFunction;
  }
}
