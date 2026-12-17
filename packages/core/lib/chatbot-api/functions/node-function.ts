import * as path from "path";
import { Construct } from "constructs";
import * as lambda from "aws-cdk-lib/aws-lambda";

export interface NodeFunctionProps extends Omit<lambda.FunctionProps, "runtime" | "code" | "handler" | "layers"> {
  /** The handler's asset folder, relative to lib/chatbot-api/functions. */
  readonly dir: string;
  readonly handler?: string;
  readonly sharedLayer?: lambda.ILayerVersion;
}

export function nodeFunction(
  scope: Construct,
  id: string,
  { dir, handler = "index.handler", sharedLayer, ...props }: NodeFunctionProps,
): lambda.Function {
  return new lambda.Function(scope, id, {
    ...props,
    runtime: lambda.Runtime.NODEJS_24_X,
    code: lambda.Code.fromAsset(path.join(__dirname, dir)),
    handler,
    ...(sharedLayer && { layers: [sharedLayer] }),
  });
}

/**
 * An env var under its new name and the name it replaced. CloudFormation updates a function's
 * configuration before its code, so until the update ends the old code reads the old name.
 * Drop the old name one release after the rename.
 */
export function renamedEnv(name: string, oldName: string, value: string): Record<string, string> {
  return { [name]: value, [oldName]: value };
}
