import { NagSuppressions } from 'cdk-nag';
import * as cdk from 'aws-cdk-lib';
import * as s3 from 'aws-cdk-lib/aws-s3';
import * as iam from 'aws-cdk-lib/aws-iam';
import { Construct } from "constructs";

export class S3BucketStack extends cdk.Stack {
  public readonly ffioNofosBucket: s3.Bucket;
  public readonly userDocumentsBucket: s3.Bucket;
  public readonly grantArtifactsBucket: s3.Bucket;

  constructor(scope: Construct, id: string, props: cdk.StackProps & { allowedOrigins: string[] }) {
    super(scope, id, props);

    const accessLogsBucket = new s3.Bucket(scope, 'S3AccessLogsBucket', {
      enforceSSL: true,
      blockPublicAccess: s3.BlockPublicAccess.BLOCK_ALL,
      encryption: s3.BucketEncryption.S3_MANAGED,
      removalPolicy: cdk.RemovalPolicy.RETAIN,
      lifecycleRules: [{ expiration: cdk.Duration.days(90) }],
    });
    NagSuppressions.addResourceSuppressions(accessLogsBucket, [
      { id: 'AwsSolutions-S1', reason: 'This is the access-logs bucket for the other buckets; logging it to itself would loop.' },
    ]);

    this.ffioNofosBucket = new s3.Bucket(scope, 'ffioNofosDownloadBucket', {
      enforceSSL: true,
      blockPublicAccess: s3.BlockPublicAccess.BLOCK_ALL,
      serverAccessLogsBucket: accessLogsBucket,
      serverAccessLogsPrefix: 'nofos/',
      versioned: true,
      removalPolicy: cdk.RemovalPolicy.RETAIN,
      autoDeleteObjects: false,
      cors: [{
        allowedMethods: [s3.HttpMethods.GET,s3.HttpMethods.POST,s3.HttpMethods.PUT,s3.HttpMethods.DELETE],
        allowedOrigins: props.allowedOrigins,
        allowedHeaders: ["*"]     
      }]
    });
    
    // Bucket for user-uploaded documents (organized by userId/nofoName/)
    this.userDocumentsBucket = new s3.Bucket(scope, 'UserDocumentsBucket', {
      enforceSSL: true,
      blockPublicAccess: s3.BlockPublicAccess.BLOCK_ALL,
      // A user's delete leaves a noncurrent version behind; remove it after 30 days.
      lifecycleRules: [{ noncurrentVersionExpiration: cdk.Duration.days(30) }],
      serverAccessLogsBucket: accessLogsBucket,
      serverAccessLogsPrefix: 'user-documents/',
      versioned: true,
      removalPolicy: cdk.RemovalPolicy.RETAIN,
      autoDeleteObjects: false,
      cors: [{
        allowedMethods: [s3.HttpMethods.GET, s3.HttpMethods.POST, s3.HttpMethods.PUT, s3.HttpMethods.DELETE],
        allowedOrigins: props.allowedOrigins,
        allowedHeaders: ["*"]
      }]
    });

    // raw-text.txt, summary.json and questions.json per grant; kept out of the grant bucket, whose objects trigger processing.
    this.grantArtifactsBucket = new s3.Bucket(scope, 'GrantArtifactsBucket', {
      enforceSSL: true,
      blockPublicAccess: s3.BlockPublicAccess.BLOCK_ALL,
      serverAccessLogsBucket: accessLogsBucket,
      serverAccessLogsPrefix: 'grant-artifacts/',
      versioned: true,
      removalPolicy: cdk.RemovalPolicy.RETAIN,
      autoDeleteObjects: false,
      // Admins' browsers upload a live grant's new version straight to _pending/ with a presigned PUT.
      cors: [{
        allowedMethods: [s3.HttpMethods.PUT],
        allowedOrigins: props.allowedOrigins,
        allowedHeaders: ["*"]
      }],
      // The search index builder rewrites _search/ on every grant change; old versions are useless.
      lifecycleRules: [{
        id: 'ExpireOldSearchIndexVersions',
        prefix: '_search/',
        noncurrentVersionExpiration: cdk.Duration.days(1),
        expiredObjectDeleteMarker: true,
      }],
    });

    // Lets same-account Lambdas (CDK's notifications handler) configure bucket notifications.
    const createNotificationPolicy = (bucketArn: string) => {
      return new iam.PolicyStatement({
        effect: iam.Effect.ALLOW,
        principals: [new iam.ServicePrincipal('lambda.amazonaws.com')],
        actions: ['s3:PutBucketNotification', 's3:GetBucketNotification'],
        resources: [bucketArn],
        conditions: {
          StringEquals: {
            'aws:SourceAccount': cdk.Stack.of(this).account,
          },
        },
      });
    };

    this.userDocumentsBucket.addToResourcePolicy(
      createNotificationPolicy(this.userDocumentsBucket.bucketArn)
    );

    this.ffioNofosBucket.addToResourcePolicy(
      createNotificationPolicy(this.ffioNofosBucket.bucketArn)
    );
  }
}
