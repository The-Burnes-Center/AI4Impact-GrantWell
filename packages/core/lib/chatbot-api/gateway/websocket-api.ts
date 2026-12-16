import { NagSuppressions } from "cdk-nag";
import { aws_apigatewayv2 as apigwv2 } from "aws-cdk-lib";
import { Construct } from "constructs";
import type { Throttle } from "../../config/instance-config";

export class WebsocketBackendAPI extends Construct {
  public readonly wsAPI: apigwv2.WebSocketApi;
  public readonly wsAPIStage: apigwv2.WebSocketStage;

  constructor(scope: Construct, id: string, props: { throttle: Throttle }) {
    super(scope, id);

    const webSocketApi = new apigwv2.WebSocketApi(this, 'WS-API');

    const webSocketApiStage = new apigwv2.WebSocketStage(this, 'WS-API-prod', {
      webSocketApi,
      stageName: 'prod',
      autoDeploy: true,
      throttle: props.throttle,
    });

    this.wsAPI = webSocketApi;
    this.wsAPIStage = webSocketApiStage;
    NagSuppressions.addResourceSuppressions(webSocketApiStage, [
      { id: "AwsSolutions-APIG1", reason: "WebSocket access logs need an account-level API Gateway CloudWatch role, which GrantWell doesn't own yet; the chat Lambda logs every message." },
    ]);
  }
}
