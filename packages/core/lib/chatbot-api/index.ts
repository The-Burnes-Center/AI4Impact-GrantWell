import { NagSuppressions } from "cdk-nag";
import * as cdk from "aws-cdk-lib";
import { Authorization } from "../authorization";
import { WebsocketBackendAPI } from "./gateway/websocket-api";
import { HttpBackendApi } from "./gateway/rest-api";
import { LambdaFunctions } from "./functions/functions";
import { nodeFunction } from "./functions/node-function";
import { TableStack } from "./tables/tables";
import { Buckets } from "./buckets/buckets";
import {
  WebSocketLambdaIntegration,
  HttpLambdaIntegration,
} from "aws-cdk-lib/aws-apigatewayv2-integrations";
import {
  WebSocketLambdaAuthorizer,
  HttpJwtAuthorizer,
} from "aws-cdk-lib/aws-apigatewayv2-authorizers";
import { aws_apigatewayv2 as apigwv2 } from "aws-cdk-lib";
import { Construct } from "constructs";
import * as iam from "aws-cdk-lib/aws-iam";
import * as lambda from "aws-cdk-lib/aws-lambda";
import * as logs from "aws-cdk-lib/aws-logs";
import { usStatesEnv } from "../config/us-states";
import { InstanceConfig, allowedOrigins, limits, profileForm, regions, stateEnv } from "../config/instance-config";

export interface ChatbotAPIProps {
  readonly config: InstanceConfig;
  readonly authentication: Authorization;
  readonly grantsGovApiKey: string;
  /** Email header logo width at 28 px high. */
  readonly digestLogoWidth: number;
}

export class ChatBotApi extends Construct {
  public readonly httpAPI: HttpBackendApi;
  public readonly wsAPI: WebsocketBackendAPI;
  public readonly lambdaFunctions: LambdaFunctions;
  public readonly draftGeneratorAPILogGroup: logs.LogGroup;

  constructor(scope: Construct, id: string, props: ChatbotAPIProps) {
    super(scope, id);

    const STATE_ENV = stateEnv(props.config);
    const tables = new TableStack(this, "TableStack");
    const origins = allowedOrigins(props.config);
    const buckets = new Buckets(this, { allowedOrigins: origins });

    const instanceLimits = limits(props.config);
    const restBackend = new HttpBackendApi(this, "RestBackend", { throttle: instanceLimits.httpApiThrottle, allowedOrigins: origins });
    this.httpAPI = restBackend;
    const httpApi = restBackend.httpApi;
    const websocketBackend = new WebsocketBackendAPI(
      this,
      "WebsocketBackend",
      { throttle: instanceLimits.websocketThrottle }
    );
    this.wsAPI = websocketBackend;

    const lambdaFunctions = new LambdaFunctions(this, {
      config: props.config,
      wsApiEndpoint: websocketBackend.wsAPIStage.url,
      tables,
      buckets,
      grantsGovApiKey: props.grantsGovApiKey,
      digestLogoWidth: props.digestLogoWidth,
      userPool: props.authentication.userPool,
    });
    this.lambdaFunctions = lambdaFunctions;

    const wsAuthorizer = new WebSocketLambdaAuthorizer(
      "WebSocketAuthorizer",
      props.authentication.websocketAuthorizerFunction,
      {
        identitySource: ["route.request.querystring.Authorization"],
      }
    );

    const chatRoute = websocketBackend.wsAPI.addRoute("getChatbotResponse", {
      integration: new WebSocketLambdaIntegration(
        "chatbotResponseIntegration",
        lambdaFunctions.chatFunction
      ),
    });

    websocketBackend.wsAPI.addRoute("$connect", {
      integration: new WebSocketLambdaIntegration(
        "chatbotConnectionIntegration",
        lambdaFunctions.chatFunction
      ),
      authorizer: wsAuthorizer,
    });
    const defaultRoute = websocketBackend.wsAPI.addRoute("$default", {
      integration: new WebSocketLambdaIntegration(
        "chatbotConnectionIntegration",
        lambdaFunctions.chatFunction
      ),
    });
    const disconnectRoute = websocketBackend.wsAPI.addRoute("$disconnect", {
      integration: new WebSocketLambdaIntegration(
        "chatbotDisconnectionIntegration",
        lambdaFunctions.chatFunction
      ),
    });

    NagSuppressions.addResourceSuppressions([chatRoute, defaultRoute, disconnectRoute], [
      { id: "AwsSolutions-APIG4", reason: "API Gateway authorizes a WebSocket connection on $connect only; later routes run on that authorized connection." },
    ]);

    websocketBackend.wsAPI.grantManageConnections(lambdaFunctions.chatFunction);

    const httpAuthorizer = new HttpJwtAuthorizer(
      "HTTPAuthorizer",
      props.authentication.userPool.userPoolProviderUrl,
      {
        jwtAudience: [props.authentication.userPoolClient.userPoolClientId],
      }
    );

    const { GET, POST, PUT, PATCH, DELETE } = apigwv2.HttpMethod;
    // The integration ID names the Lambda permission, so it is part of the logical ID.
    const routes = (integrationId: string, handler: lambda.IFunction, paths: [string, apigwv2.HttpMethod[]][]) => {
      const integration = new HttpLambdaIntegration(integrationId, handler);
      for (const [routePath, methods] of paths) {
        httpApi.addRoutes({ path: routePath, methods, integration, authorizer: httpAuthorizer });
      }
    };

    routes("SessionAPIIntegration", lambdaFunctions.sessionFunction, [["/user-session", [GET, POST, DELETE]]]);
    routes("DraftAPIIntegration", lambdaFunctions.draftFunction, [["/user-draft", [GET, POST, DELETE]]]);
    routes("S3GetAPIIntegration", lambdaFunctions.listDocumentsFunction, [["/user-documents/list", [POST]]]);
    routes("S3GetNofosAPIIntegration", lambdaFunctions.nofoListFunction, [["/s3-nofo-bucket-data", [GET]]]);
    routes("S3GetNofoSummaryAPIIntegration", lambdaFunctions.nofoSummaryFunction, [["/s3-nofo-summary", [GET]]]);
    routes("NofoSummaryUpdateAPIIntegration", lambdaFunctions.nofoSummaryUpdateFunction, [["/s3-nofo-summary-update", [POST]]]);
    routes("NofoStateOverlayIntegration", lambdaFunctions.nofoStateOverlayFunction, [["/nofo-overlay", [GET, PUT, DELETE]]]);
    routes("NofoPromoteCopyIntegration", lambdaFunctions.nofoPromoteCopyFunction, [["/nofo-promote-copy", [POST]]]);
    routes("S3DeleteAPIIntegration", lambdaFunctions.deleteDocumentFunction, [["/user-documents/delete", [POST]]]);
    routes("S3UploadAPIIntegration", lambdaFunctions.documentUploadUrlFunction, [["/user-documents/upload-url", [POST]]]);
    routes("S3DownloadAPIIntegration", lambdaFunctions.documentDownloadUrlFunction, [
      ["/user-documents/download-url", [POST]],
      ["/grant-pdf-url", [GET]],
    ]);
    routes("DocumentSafeguardsIntegration", lambdaFunctions.documentSafeguardsFunction, [
      ["/user-documents/type", [POST]],
      ["/user-documents/relevance", [POST]],
      ["/user-documents/relevance/review", [POST]],
      ["/admin/document-reviews", [GET, POST]],
    ]);
    // /test-url is the old path, kept for one release so a page loaded before the deploy still uploads.
    routes("nofoUploadS3APIHandlerFunction", lambdaFunctions.nofoUploadUrlFunction, [
      ["/test-url", [POST]],
      ["/admin/grant-upload-url", [POST]],
    ]);
    routes("AIGrantSearchAPIIntegration", lambdaFunctions.aiGrantSearchFunction, [["/ai-grant-search", [POST]]]);
    routes("NofoStatusAPIIntegration", lambdaFunctions.nofoStatusFunction, [["/s3-nofo-status", [POST]]]);
    routes("NofoQuestionsAPIIntegration", lambdaFunctions.nofoQuestionsFunction, [["/s3-nofo-questions", [GET]]]);
    routes("NofoRenameAPIIntegration", lambdaFunctions.nofoRenameFunction, [["/s3-nofo-rename", [POST]]]);
    routes("NofoDeleteAPIIntegration", lambdaFunctions.nofoDeleteFunction, [["/s3-nofo-delete", [DELETE]]]);

    const draftGeneratorAPILogGroup = new logs.LogGroup(this, "DraftGeneratorAPIFunctionLogGroup", {
      retention: logs.RetentionDays.THREE_MONTHS,
    });
    this.draftGeneratorAPILogGroup = draftGeneratorAPILogGroup;
    const draftGeneratorAPIFunction = nodeFunction(this, "DraftGeneratorAPIFunction", {
      dir: "draft-generation-api",
      sharedLayer: lambdaFunctions.jsSharedLayer,
      environment: {
        DRAFT_GENERATION_STATE_MACHINE_ARN: lambdaFunctions.draftGenerationStateMachine.stateMachineArn,
        DRAFT_GENERATION_JOBS_TABLE_NAME: tables.draftGenerationJobsTable.tableName,
        NOFO_METADATA_TABLE_NAME: tables.nofoMetadataTable.tableName,
        ...STATE_ENV,
        DAILY_USAGE_TABLE_NAME: tables.dailyUsageTable.tableName,
        APPLICATIONS_PER_DAY: String(instanceLimits.applicationsPerDay),
      },
      timeout: cdk.Duration.seconds(30), // Max allowed by API Gateway HTTP API
      logGroup: draftGeneratorAPILogGroup,
    });

    lambdaFunctions.draftGenerationStateMachine.grantStartExecution(draftGeneratorAPIFunction);
    tables.draftGenerationJobsTable.grantWriteData(draftGeneratorAPIFunction);
    // Read access to NOFOMetadataTable for the per-NOFO state gate.
    tables.nofoMetadataTable.grantReadData(draftGeneratorAPIFunction);
    tables.dailyUsageTable.grant(draftGeneratorAPIFunction, "dynamodb:UpdateItem");

    routes("DraftGeneratorAPIIntegration", draftGeneratorAPIFunction, [["/draft-generation", [POST]]]);

    const draftJobStatusFunction = nodeFunction(this, "DraftJobStatusFunction", {
      dir: "draft-job-status",
      environment: {
        DRAFT_GENERATION_JOBS_TABLE_NAME: tables.draftGenerationJobsTable.tableName,
        EXPORTS_BUCKET: lambdaFunctions.applicationExportsBucket.bucketName,
      },
      timeout: cdk.Duration.seconds(10),
      logGroup: new logs.LogGroup(this, "DraftJobStatusFunctionLogGroup", {
        retention: logs.RetentionDays.THREE_MONTHS,
      }),
    });
    tables.draftGenerationJobsTable.grantReadData(draftJobStatusFunction);
    lambdaFunctions.applicationExportsBucket.grantRead(draftJobStatusFunction);

    routes("DraftJobStatusAPIIntegration", draftJobStatusFunction, [["/draft-generation-jobs/{jobId}", [GET]]]);

    const manageUsersFunction = nodeFunction(this, "ManageUsersFunction", {
      dir: "user-management/users",
      sharedLayer: lambdaFunctions.jsSharedLayer,
      environment: {
        USER_POOL_ID: props.authentication.userPool.userPoolId,
        ...STATE_ENV,
        US_STATES: usStatesEnv(),
        ...(regions(props.config).length && { REGIONS_ENABLED: "true" }),
        ...(profileForm(props.config) && { PROFILE_FORM_ENABLED: "true" }),
        CHAT_HISTORY_TABLE_NAME: tables.chatHistoryTable.tableName,
        DRAFT_TABLE_NAME: tables.draftTable.tableName,
        DRAFT_VERSION_TABLE_NAME: tables.draftVersionTable.tableName,
        ANALYTICS_TABLE_NAME: tables.analyticsTable.tableName,
        USER_NOTIFICATION_PREFS_TABLE_NAME: tables.userNotificationPrefsTable.tableName,
        USER_DOCUMENTS_BUCKET: buckets.userDocumentsBucket.bucketName,
        OUTCOME_TABLE_NAME: tables.applicationOutcomeTable.tableName,
        USER_DOCUMENT_TABLE_NAME: tables.userDocumentTable.tableName,
      },
      timeout: cdk.Duration.seconds(30),
    });

    // Account deletion re-keys recorded outcomes (Put + Delete in one transaction) and drops snoozes.
    manageUsersFunction.addToRolePolicy(
      new iam.PolicyStatement({
        actions: ["dynamodb:Query", "dynamodb:PutItem", "dynamodb:DeleteItem", "dynamodb:BatchWriteItem"],
        resources: [tables.applicationOutcomeTable.tableArn],
      })
    );
    manageUsersFunction.addToRolePolicy(
      new iam.PolicyStatement({
        actions: ["dynamodb:Query", "dynamodb:BatchWriteItem"],
        resources: [
          tables.chatHistoryTable.tableArn,
          tables.draftTable.tableArn,
          tables.draftVersionTable.tableArn,
          tables.userDocumentTable.tableArn,
        ],
      })
    );
    manageUsersFunction.addToRolePolicy(
      new iam.PolicyStatement({
        actions: ["dynamodb:Query", "dynamodb:UpdateItem", "dynamodb:DeleteItem", ...(regions(props.config).length || profileForm(props.config) ? ["dynamodb:BatchGetItem"] : [])],
        resources: [tables.analyticsTable.tableArn],
      })
    );
    manageUsersFunction.addToRolePolicy(
      new iam.PolicyStatement({
        actions: ["dynamodb:DeleteItem"],
        resources: [tables.userNotificationPrefsTable.tableArn],
      })
    );
    manageUsersFunction.addToRolePolicy(
      new iam.PolicyStatement({
        actions: ["s3:ListBucketVersions"],
        resources: [buckets.userDocumentsBucket.bucketArn],
      })
    );
    manageUsersFunction.addToRolePolicy(
      new iam.PolicyStatement({
        actions: ["s3:DeleteObjectVersion"],
        resources: [buckets.userDocumentsBucket.arnForObjects("*")],
      })
    );

    props.authentication.userPool.grant(
      manageUsersFunction,
      "cognito-idp:ListUsers",
      "cognito-idp:AdminGetUser",
      "cognito-idp:AdminCreateUser",
      "cognito-idp:AdminUpdateUserAttributes",
      "cognito-idp:AdminDeleteUser",
      "cognito-idp:AdminDeleteSoftwareToken",
      "cognito-idp:AdminUserGlobalSignOut"
    );

    routes("ManageUsersIntegration", manageUsersFunction, [
      ["/user-management/users", [GET, POST]],
      ["/user-management/users/{username}", [DELETE]],
      ["/user-management/users/{username}/roles", [PATCH]],
      ["/user-management/users/{username}/mfa-reset", [POST]],
    ]);

    const featureRolloutFunction = nodeFunction(this, "FeatureRolloutFunction", {
      dir: "user-management/feature-rollouts",
      sharedLayer: lambdaFunctions.jsSharedLayer,
      environment: {
        FEATURE_ROLLOUT_TABLE_NAME: tables.featureRolloutTable.tableName,
        USER_POOL_ID: props.authentication.userPool.userPoolId,
      },
      timeout: cdk.Duration.seconds(30),
    });

    tables.featureRolloutTable.grantReadWriteData(featureRolloutFunction);
    props.authentication.userPool.grant(featureRolloutFunction, "cognito-idp:ListUsers");

    routes("FeatureRolloutIntegration", featureRolloutFunction, [
      ["/feature-rollouts/me", [GET]],
      ["/feature-rollouts/{featureKey}", [GET, PATCH]],
      ["/feature-rollouts/{featureKey}/users", [GET]],
      ["/feature-rollouts/{featureKey}/users/{email}", [PUT, DELETE]],
    ]);

    // Per-user notification preferences (self-service; scoped to the caller by JWT sub).
    const notificationPrefsFunction = nodeFunction(this, "NotificationPrefsFunction", {
      dir: "user-management/notification-prefs",
      sharedLayer: lambdaFunctions.jsSharedLayer,
      environment: {
        USER_NOTIFICATION_PREFS_TABLE_NAME: tables.userNotificationPrefsTable.tableName,
        ...STATE_ENV,
      },
      timeout: cdk.Duration.seconds(30),
    });

    tables.userNotificationPrefsTable.grantReadWriteData(notificationPrefsFunction);

    routes("NotificationPrefsIntegration", notificationPrefsFunction, [["/notification-prefs", [GET, PUT]]]);

    // Self-service user profile (agency/org/title) — drives the profile-completion gate and
    // last-activity tracking for the analytics dashboard.
    routes("UserProfileIntegration", lambdaFunctions.userProfileFunction, [
      ["/user-profile", [GET, PUT]],
      ["/user-profile/recently-viewed", [GET, PUT]],
    ]);

    // Admin analytics dashboard (read-only aggregations). Admin-gated inside the Lambda.
    routes("AnalyticsIntegration", lambdaFunctions.analyticsFunction, [["/admin/analytics", [GET]]]);

    routes("ApplicationOutcomesIntegration", lambdaFunctions.applicationOutcomesFunction, [
      ["/application-outcomes", [GET]],
      ["/application-outcomes/due", [GET]],
      ["/application-outcomes/snooze", [POST]],
      ["/application-outcomes/{sessionId}", [PUT]],
      ["/admin/application-outcomes", [GET]],
    ]);

    const notificationUnsubscribeIntegration = new HttpLambdaIntegration(
      "NotificationUnsubscribeIntegration",
      lambdaFunctions.notificationUnsubscribeFunction
    );
    const unsubscribeRoutes = httpApi.addRoutes({
      path: "/unsubscribe",
      methods: [GET, POST],
      integration: notificationUnsubscribeIntegration,
    });
    NagSuppressions.addResourceSuppressions(unsubscribeRoutes, [
      { id: "AwsSolutions-APIG4", reason: "One-click unsubscribe from an email must work signed out; the handler verifies an HMAC token in the link." },
    ]);

    // Still the raw execute-api host, which doesn't match the From domain. Branding it needs a
    // `/unsubscribe*` behavior on the app's CloudFront distribution, but that is built by
    // UserInterface after (and from) ChatBotApi and exposes no handle upward, so it has to be added
    // in lib/user-interface/website.ts before this can use config.siteUrl.
    lambdaFunctions.notificationDigestFunction.addEnvironment(
      "UNSUBSCRIBE_URL_BASE",
      `${httpApi.apiEndpoint}/unsubscribe`
    );

    routes("NofoAdminAPIIntegration", lambdaFunctions.nofoAdminFunction, [
      ["/admin/processing-reviews", [GET]],
      ["/admin/processing-reviews/close-expired", [POST]],
      ["/admin/processing-reviews/{nofoName}", [GET]],
      ["/admin/processing-reviews/{nofoName}/approve", [POST]],
      ["/admin/processing-reviews/{nofoName}/reject", [POST]],
      ["/admin/processing-reviews/{nofoName}/needs-reupload", [POST]],
      ["/admin/reupload-nofo", [POST]],
      ["/admin/processing-metrics", [GET]],
    ]);
    routes("NofoReprocessAPIIntegration", lambdaFunctions.nofoReprocessFunction, [["/admin/reprocess-nofo", [POST]]]);
    routes("AutomatedNofoScraperAPIIntegration", lambdaFunctions.scraperCoordinatorFunction, [["/automated-nofo-scraper", [POST]]]);
    routes("ApplicationPdfGeneratorAPIIntegration", lambdaFunctions.applicationPdfGeneratorFunction, [["/generate-pdf", [POST]]]);
    routes("ApplicationDocxGeneratorAPIIntegration", lambdaFunctions.applicationDocxGeneratorFunction, [["/generate-docx", [POST]]]);
    routes("FeedbackProxyAPIIntegration", lambdaFunctions.feedbackProxyFunction, [["/submit-feedback", [POST]]]);

    new cdk.CfnOutput(this, "WS-API - apiEndpoint", {
      value: websocketBackend.wsAPI.apiEndpoint || "",
    });
    new cdk.CfnOutput(this, "HTTP-API - apiEndpoint", {
      value: httpApi.apiEndpoint || "",
    });
  }
}
