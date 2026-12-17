import { SQSClient, SendMessageCommand } from "@aws-sdk/client-sqs";
import { jsonResponse, requireAdmin, grantEditDenial, artifactsBucket, pendingDir } from "grantwell-shared";
import { findDocumentKey } from "../shared/s3.mjs";
import { UNSCOPED_GRANT_MESSAGE, lacksScope, readMetadataRow, setProcessingStage } from "../shared/status.mjs";

const sqsClient = new SQSClient();

export const handler = async (event) => {
  const forbidden = requireAdmin(event);
  if (forbidden) return forbidden;

  const body = JSON.parse(event.body || "{}");
  const { nofoName } = body;

  if (!nofoName) {
    return jsonResponse(400, { error: "nofoName is required" });
  }

  const metadataTable = process.env.NOFO_METADATA_TABLE_NAME;

  // Reprocessing re-runs the pipeline for this NOFO; state admins may only reprocess their own.
  const denied = await grantEditDenial(event, metadataTable, nofoName);
  if (denied) return denied;
  let row;
  try {
    row = await readMetadataRow(nofoName);
  } catch (error) {
    console.error(`Could not read the grant row of ${nofoName}:`, error);
    const transient = Boolean(error?.$retryable) || (error?.$metadata?.httpStatusCode ?? 0) >= 500;
    return transient
      ? jsonResponse(503, { error: "The grant couldn't be read. Try again." })
      : jsonResponse(500, { error: "The grant couldn't be read." });
  }
  if (lacksScope(row)) return jsonResponse(409, { error: UNSCOPED_GRANT_MESSAGE });

  const bucket = process.env.BUCKET;
  const queueUrl = process.env.QUEUE_URL;

  // A live grant's new version waiting for review is the one to reprocess, not the published one.
  const staged = await findDocumentKey(artifactsBucket(), pendingDir(nofoName));
  const found = staged ? { bucket: artifactsBucket(), key: staged } : { bucket, key: await findDocumentKey(bucket, `${nofoName}/`) };

  if (!found.key) {
    return jsonResponse(404, { error: `No grant document found for "${nofoName}"` });
  }

  // Send message to the processing queue (mimics S3 event format)
  const s3Event = {
    Records: [
      {
        s3: {
          bucket: { name: found.bucket },
          object: { key: found.key },
        },
      },
    ],
  };

  await sqsClient.send(
    new SendMessageCommand({
      QueueUrl: queueUrl,
      MessageBody: JSON.stringify(s3Event),
    })
  );

  await setProcessingStage(nofoName, "reprocessing");

  console.log(`Reprocessing triggered for ${nofoName}`);

  return jsonResponse(200, {
    message: `Reprocessing triggered for "${nofoName}"`,
    documentKey: found.key,
  });
};
