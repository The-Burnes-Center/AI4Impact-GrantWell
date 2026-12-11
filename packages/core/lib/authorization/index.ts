import * as cdk from 'aws-cdk-lib';
import { NagSuppressions } from "cdk-nag";
import { Construct } from 'constructs';
import { UserPool, UserPoolClient, FeaturePlan} from 'aws-cdk-lib/aws-cognito';
import * as cognito from "aws-cdk-lib/aws-cognito";
import * as lambda from 'aws-cdk-lib/aws-lambda';
import * as iam from 'aws-cdk-lib/aws-iam';
import * as ses from 'aws-cdk-lib/aws-ses';
import * as path from 'path';
import { InstanceConfig, e2eBypassParameter, sesEmail, singleState, stateSites, supportedStatesEnv } from '../config/instance-config';
import { usStatesEnv } from '../config/us-states';

export interface AuthorizationStackProps {
  readonly config: InstanceConfig;
  readonly turnstileSecretKey?: string;
}

export class AuthorizationStack extends Construct {
  public readonly lambdaAuthorizer: lambda.Function;
  /** PreSignUp, PostConfirmation and PreAuthentication share this one function. */
  public readonly signupTriggerFunction: lambda.Function;
  public readonly userPool: UserPool;
  public readonly userPoolClient: UserPoolClient;

  constructor(scope: Construct, id: string, props: AuthorizationStackProps) {
    super(scope, id);

    const { config } = props;
    const sesConfig = sesEmail(config);

    // Suppression stays off: one bounce would suppress the address and lock the user out of password reset.
    const authEmailConfigurationSet = sesConfig && new ses.ConfigurationSet(this, 'AuthEmailConfigurationSet', {
      configurationSetName: `${config.aws.environment}-auth`,
      disableSuppressionList: true,
      reputationMetrics: true,
    });

    authEmailConfigurationSet?.addEventDestination('CloudWatchMetrics', {
      destination: ses.EventDestination.cloudWatchDimensions([
        {
          source: ses.CloudWatchDimensionSource.MESSAGE_TAG,
          name: 'ses:configuration-set',
          defaultValue: `${config.aws.environment}-auth`,
        },
      ]),
      events: [
        ses.EmailSendingEvent.SEND,
        ses.EmailSendingEvent.DELIVERY,
        ses.EmailSendingEvent.BOUNCE,
        ses.EmailSendingEvent.COMPLAINT,
        ses.EmailSendingEvent.REJECT,
      ],
    });

    // withSES rejects an unresolved region, and the stack is environment-agnostic without an instance config.
    const stackRegion = cdk.Stack.of(this).region;
    const sesRegion = cdk.Token.isUnresolved(stackRegion)
      ? process.env.CDK_DEFAULT_REGION || process.env.AWS_REGION || 'us-east-1'
      : stackRegion;

    const userPool = new UserPool(this, 'UserPool', {
      removalPolicy: cdk.RemovalPolicy.RETAIN,
      selfSignUpEnabled: true,
      mfa: config.auth.mfa === 'off' ? cognito.Mfa.OFF : config.auth.mfaRequired ? cognito.Mfa.REQUIRED : cognito.Mfa.OPTIONAL,
      // No phone number is collected, so SMS would leave MFA unenrollable.
      mfaSecondFactor: { sms: false, otp: true },
      featurePlan: FeaturePlan.PLUS,
      // Cognito's own default, stated so it can't drift.
      passwordPolicy: { minLength: 8, requireLowercase: true, requireUppercase: true, requireDigits: true, requireSymbols: true },
      // Logs risky sign-ins without blocking them; switch to FULL_FUNCTION once the audit looks clean.
      standardThreatProtectionMode: cognito.StandardThreatProtectionMode.AUDIT_ONLY,
      autoVerify: { email: true },
      // A changed email counts only after it is verified, so the ID token never carries an unverified address.
      keepOriginal: { email: true },
      signInAliases: {
        email: true,
      },
      customAttributes: {
        'role': new cognito.StringAttribute({ minLen: 0, maxLen: 30, mutable: true }),
        'state': new cognito.StringAttribute({ minLen: 0, maxLen: 50, mutable: true })
      },
      userInvitation: {
        emailSubject: 'Your GrantWell account is ready',
        emailBody:
          'Hello,<br><br>' +
          'An account has been created for you on GrantWell.<br><br>' +
          '<strong>Sign in:</strong> <a href="' + config.siteUrl + '/">' + config.siteUrl + '</a><br>' +
          '<strong>Email address:</strong> {username}<br>' +
          '<strong>Temporary password:</strong> {####}<br><br>' +
          'You will be asked to choose your own password the first time you sign in. The temporary password above can only be used once.<br><br>' +
          'If you were not expecting this invitation, you can ignore this email.<br><br>' +
          'The GrantWell Team'
      },
      // Cognito uses this one template for both signup verification and password reset.
      userVerification: {
        emailSubject: 'Your GrantWell verification code',
        emailBody:
          'Hello,<br><br>' +
          'Your GrantWell verification code is <strong>{####}</strong><br><br>' +
          'Enter this code in GrantWell to confirm it was you. The code is single-use and expires shortly.<br><br>' +
          'If you did not ask for this code, you can ignore this email. Nothing changes on your account unless the code is entered.<br><br>' +
          'The GrantWell Team'
      },
      email: sesConfig && authEmailConfigurationSet
        ? cognito.UserPoolEmail.withSES({
            fromEmail: sesConfig.sender,
            fromName: 'GrantWell',
            replyTo: config.branding.supportEmail,
            sesRegion,
            sesVerifiedDomain: sesConfig.identity === 'address' ? undefined : sesConfig.sender.split('@')[1],
            configurationSetName: authEmailConfigurationSet.configurationSetName,
          })
        : cognito.UserPoolEmail.withCognito(config.branding.supportEmail),
    });
    NagSuppressions.addResourceSuppressions(userPool, [
      { id: "AwsSolutions-COG3", reason: "Threat protection runs in audit mode first; it moves to full enforcement once the audit shows no false blocks." },
    ]);
    if (!config.auth.mfaRequired) {
      NagSuppressions.addResourceSuppressions(userPool, [
        { id: "AwsSolutions-COG2", reason: "MFA is optional or off by this deployment's config.auth; deployments that need it set mfaRequired." },
      ]);
    }
    // Must come after the event destination, or metrics miss the first messages.
    if (authEmailConfigurationSet) userPool.node.addDependency(authEmailConfigurationSet);
    this.userPool = userPool;

    const signupTriggerFunction = new lambda.Function(this, 'SignUpTriggerFunction', {
      runtime: lambda.Runtime.NODEJS_24_X,
      code: lambda.Code.fromAsset(path.join(__dirname, 'signup-triggers')),
      handler: 'index.handler',
      environment: {
        SUPPORTED_STATES: supportedStatesEnv(config),
        US_STATES: usStatesEnv(),
        ...(props.turnstileSecretKey ? { TURNSTILE_SECRET_KEY: props.turnstileSecretKey } : { TURNSTILE_DISABLED: 'true' }),
        ...(singleState(config) && { SINGLE_STATE: singleState(config)!.code }),
        ...(stateSites(config).length && { STATE_SITES: JSON.stringify(stateSites(config)) }),
      },
      // Under Cognito's fixed 5 s budget, so the Lambda times out (and reports it) before Cognito gives up.
      timeout: cdk.Duration.seconds(4),
    });

    this.signupTriggerFunction = signupTriggerFunction;
    userPool.addTrigger(cognito.UserPoolOperation.PRE_SIGN_UP, signupTriggerFunction);
    userPool.addTrigger(
      cognito.UserPoolOperation.POST_CONFIRMATION,
      signupTriggerFunction
    );
    userPool.addTrigger(
      cognito.UserPoolOperation.PRE_AUTHENTICATION,
      signupTriggerFunction
    );
    // A standalone Policy, not the role's DefaultPolicy: naming the pool there makes a cycle
    // (pool -> trigger -> DefaultPolicy -> pool). Scoped to this pool, not every pool in the account.
    new iam.Policy(this, 'SignupTriggerUserPoolPolicy', {
      roles: [signupTriggerFunction.role!],
      statements: [
        new iam.PolicyStatement({
          effect: iam.Effect.ALLOW,
          actions: ['cognito-idp:AdminUpdateUserAttributes', 'cognito-idp:AdminUserGlobalSignOut'],
          resources: [userPool.userPoolArn],
        }),
      ],
    });

    if (config.e2e) {
      const parameterName = e2eBypassParameter(config);
      signupTriggerFunction.addEnvironment('E2E_BYPASS_PARAM', parameterName);
      signupTriggerFunction.addEnvironment('E2E_TEST_EMAILS', config.e2e.testEmails.join(','));
      signupTriggerFunction.addToRolePolicy(
        new iam.PolicyStatement({
          effect: iam.Effect.ALLOW,
          actions: ['ssm:GetParameter'],
          resources: [
            cdk.Stack.of(this).formatArn({
              service: 'ssm',
              resource: 'parameter',
              resourceName: parameterName.slice(1),
            }),
          ],
        })
      );
    }

    userPool.addDomain('CognitoDomain', {
      cognitoDomain: {
        domainPrefix: config.aws.cognitoDomainPrefix,
      },
    });

    const clientAttributes = new cognito.ClientAttributes()
      .withStandardAttributes({
        email: true,
        emailVerified: true,
      })
      .withCustomAttributes('role', 'state');

    const userPoolClient = new UserPoolClient(this, 'UserPoolClient', {
      userPool,
      // The UI signs in with SRP and e2e with refresh tokens; plain password auth is unused.
      authFlows: {
        userPassword: false,
        userSrp: true,
      },
      preventUserExistenceErrors: true,
      // AdminUserGlobalSignOut is inert unless the client has token revocation enabled.
      enableTokenRevocation: true,
      // The authorizers never check revocation, so a revoked session lives until its access token expires.
      accessTokenValidity: cdk.Duration.minutes(15),
      idTokenValidity: cdk.Duration.minutes(15),
      refreshTokenValidity: cdk.Duration.days(7),
      // Cognito's 3-minute default ends the sign-in before many users can find their authenticator app.
      // 15 is Cognito's maximum; the UI warns 2 minutes before and lets people keep signing in (WCAG 2.2.1).
      authSessionValidity: cdk.Duration.minutes(15),
      readAttributes: clientAttributes,
      writeAttributes: new cognito.ClientAttributes()
        .withStandardAttributes({ email: true }),
    });

    this.userPoolClient = userPoolClient;

    const authorizerHandlerFunction = new lambda.Function(this, 'AuthorizationFunction', {
      runtime: lambda.Runtime.PYTHON_3_13,
      code: lambda.Code.fromAsset(path.join(__dirname, 'websocket-api-authorizer')),
      handler: 'lambda_function.lambda_handler',
      environment: {
        "USER_POOL_ID" : userPool.userPoolId,
        "APP_CLIENT_ID" : userPoolClient.userPoolClientId
      },
      timeout: cdk.Duration.seconds(30)
    });

    this.lambdaAuthorizer = authorizerHandlerFunction;
    
    new cdk.CfnOutput(this, "UserPool ID", {
      value: userPool.userPoolId || "",
    });

    new cdk.CfnOutput(this, "UserPool Client ID", {
      value: userPoolClient.userPoolClientId || "",
    });
  }
}
