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

import {
  s3ListBucketPolicy,
  s3ObjectReadWriteDeletePolicy,
} from "./shared-policies";

export interface DocumentConversionStackProps extends cdk.NestedStackProps {
  readonly ffioNofosBucket: s3.Bucket;
  readonly grantArtifactsBucket: s3.Bucket;
  readonly analyticsTable: Table;
  /** Shared with functions outside this stack, so it stays in the parent. */
  readonly jsSharedLayer: lambda.ILayerVersion;
  readonly nofoProcessingReviewTable: Table;
  readonly draftGenerationJobsTable: Table;
  /** Read by the exports' analytics events, so they record only a supported state. */
  readonly supportedStatesEnv: string;
  readonly singleStateEnv: Record<string, string>;
}

export class DocumentConversionStack extends cdk.NestedStack {
  public readonly htmlToPdfConverterFunction: lambda.Function;
  public readonly applicationPdfGeneratorFunction: lambda.Function;
  public readonly docxToTextConverterFunction: lambda.Function;
  public readonly applicationDocxGeneratorFunction: lambda.Function;
  public readonly applicationExportsBucket: s3.Bucket;

  constructor(
    scope: Construct,
    id: string,
    props: DocumentConversionStackProps
  ) {
    super(scope, id, props);

    const puppeteerRuntime = lambda.Runtime.NODEJS_24_X;

    // Create Puppeteer Core Lambda Layer for HTML to PDF conversion
    // Note: @sparticuz/chromium v131+ bundles all required dependencies, so no separate Chromium layer is needed
    const puppeteerCoreLayer = new lambda.LayerVersion(
      this,
      "PuppeteerCoreLayer",
      {
        layerVersionName: "PuppeteerCoreLayer",
        compatibleRuntimes: [puppeteerRuntime],
        code: lambda.Code.fromAsset(
          path.join(__dirname, "layers/puppeteer-core-layer.zip")
        ),
        description: "Puppeteer Core and dependencies for Lambda",
      }
    );

    // Add HTML to PDF converter Lambda function
    const htmlToPdfConverterFunction = new lambda.Function(
      this,
      "HtmlToPdfConverterFunction",
      {
        runtime: puppeteerRuntime,
        code: lambda.Code.fromAsset(
          path.join(__dirname, "landing-page/html-to-pdf-converter")),
        handler: "index.handler",
        layers: [puppeteerCoreLayer],
        environment: {
          BUCKET: props.ffioNofosBucket.bucketName,
          ARTIFACTS_BUCKET: props.grantArtifactsBucket.bucketName,
          REVIEW_TABLE_NAME: props.nofoProcessingReviewTable.tableName,
        },
        timeout: cdk.Duration.minutes(5),
        memorySize: 1024, // PDF conversion with Chromium can be memory-intensive
      }
    );
    props.nofoProcessingReviewTable.grantWriteData(htmlToPdfConverterFunction);

    // S3 permissions for HTML to PDF converter
    // ListBucket permission on the bucket itself
    htmlToPdfConverterFunction.addToRolePolicy(
      s3ListBucketPolicy(props.ffioNofosBucket.bucketArn)
    );
    // Object-level permissions on bucket contents
    htmlToPdfConverterFunction.addToRolePolicy(
      s3ObjectReadWriteDeletePolicy(props.ffioNofosBucket.bucketArn)
    );
    // A live grant's new version is converted into _pending/, where it waits to publish.
    htmlToPdfConverterFunction.addToRolePolicy(
      new iam.PolicyStatement({
        effect: iam.Effect.ALLOW,
        actions: ["s3:PutObject"],
        resources: [props.grantArtifactsBucket.arnForObjects("_pending/*")],
      })
    );

    // Add S3 event notification to trigger HTML-to-PDF conversion
    props.ffioNofosBucket.addEventNotification(
      s3.EventType.OBJECT_CREATED,
      new s3n.LambdaDestination(htmlToPdfConverterFunction),
      {
        prefix: "pending-conversion/",
        suffix: ".html",
      }
    );

    this.htmlToPdfConverterFunction = htmlToPdfConverterFunction;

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

    // Application PDF Generator Lambda Function (using Puppeteer for tagged PDFs)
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
          SUPPORTED_STATES: props.supportedStatesEnv,
          ...props.singleStateEnv,
          EXPORTS_BUCKET: applicationExportsBucket.bucketName,
          EXPORT_JOBS_TABLE_NAME: props.draftGenerationJobsTable.tableName,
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

    // --- DOCX Support ---

    // Lambda Layer: mammoth (DOCX text extraction, pure JS)
    const mammothLayer = new lambda.LayerVersion(this, "MammothLayer", {
      layerVersionName: "MammothLayer",
      compatibleRuntimes: [lambda.Runtime.NODEJS_24_X],
      code: lambda.Code.fromAsset(
        path.join(__dirname, "layers/mammoth-layer.zip")
      ),
      description: "mammoth library for DOCX text extraction",
    });

    // Lambda Layer: html-to-docx (HTML → DOCX conversion)
    const htmlToDocxLayer = new lambda.LayerVersion(this, "HtmlToDocxLayer", {
      layerVersionName: "HtmlToDocxLayer",
      compatibleRuntimes: [lambda.Runtime.NODEJS_24_X],
      code: lambda.Code.fromAsset(
        path.join(__dirname, "layers/html-to-docx-layer.zip")
      ),
      description: "html-to-docx library for generating Word documents",
    });

    // DOCX to Text Converter — triggered by S3 NOFO-File-DOCX uploads
    const docxToTextConverterFunction = new lambda.Function(
      this,
      "DocxToTextConverterFunction",
      {
        runtime: lambda.Runtime.NODEJS_24_X,
        code: lambda.Code.fromAsset(
          path.join(__dirname, "nofo-pipeline/docx-to-text-converter")
        ),
        handler: "index.handler",
        layers: [mammothLayer],
        timeout: cdk.Duration.minutes(2),
        memorySize: 512,
      }
    );

    // S3 permissions for DOCX converter
    docxToTextConverterFunction.addToRolePolicy(
      s3ListBucketPolicy(props.ffioNofosBucket.bucketArn)
    );
    docxToTextConverterFunction.addToRolePolicy(
      s3ObjectReadWriteDeletePolicy(props.ffioNofosBucket.bucketArn)
    );

    // S3 event: NOFO-File-DOCX upload → docx-to-text-converter Lambda
    props.ffioNofosBucket.addEventNotification(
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

    this.docxToTextConverterFunction = docxToTextConverterFunction;

    // Application DOCX Generator — REST API endpoint for draft export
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
          SUPPORTED_STATES: props.supportedStatesEnv,
          ...props.singleStateEnv,
        },
        timeout: cdk.Duration.minutes(2),
        memorySize: 512,
      }
    );
    props.analyticsTable.grantWriteData(applicationDocxGeneratorFunction);

    this.applicationDocxGeneratorFunction = applicationDocxGeneratorFunction;
  }
}
