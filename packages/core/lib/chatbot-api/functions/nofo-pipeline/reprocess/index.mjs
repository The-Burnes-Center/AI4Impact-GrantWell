import { SQSClient, SendMessageCommand } from "@aws-sdk/client-sqs";
import { DynamoDBClient, UpdateItemCommand, QueryCommand, GetItemCommand } from "@aws-sdk/client-dynamodb";
import { marshall, unmarshall } from "@aws-sdk/util-dynamodb";
import { OPEN_REVIEW_STATUSES, jsonResponse, requireAdmin, nofoEditDenial, artifactsBucket, pendingDir } from "grantwell-shared";
import { findDocumentKey } from "../shared/s3.mjs";
import { updateProcessingStatus } from "../shared/status.mjs";

const sqsClient = new SQSClient();
const dynamoClient = new DynamoDBClient();

const scopeDeps = { client: dynamoClient, GetItemCommand, marshall, unmarshall };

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
  const denied = await nofoEditDenial(event, scopeDeps, metadataTable, nofoName);
  if (denied) return denied;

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

  const reviewTable = process.env.REVIEW_TABLE_NAME;
  if (reviewTable) {
    try {
      const existing = [];
      let lastKey;
      do {
        const page = await dynamoClient.send(
          new QueryCommand({
            TableName: reviewTable,
            KeyConditionExpression: "nofo_name = :name",
            ExpressionAttributeValues: marshall({ ":name": nofoName }),
            ExclusiveStartKey: lastKey,
          })
        );
        existing.push(...(page.Items || []).map((i) => unmarshall(i)));
        lastKey = page.LastEvaluatedKey;
      } while (lastKey);
      const pendingReviews = existing.filter((r) => OPEN_REVIEW_STATUSES.includes(r.status));

      for (const review of pendingReviews) {
        await dynamoClient.send(
          new UpdateItemCommand({
            TableName: reviewTable,
            Key: marshall({ nofo_name: nofoName, review_id: review.review_id }),
            UpdateExpression: "SET #s = :status, admin_notes = :notes",
            ExpressionAttributeNames: { "#s": "status" },
            ExpressionAttributeValues: marshall({
              ":status": "superseded",
              ":notes": "Superseded by reprocessing",
            }),
          })
        );
      }
    } catch (error) {
      console.warn("Could not update old reviews:", error.message);
    }
  }

  await sqsClient.send(
    new SendMessageCommand({
      QueueUrl: queueUrl,
      MessageBody: JSON.stringify(s3Event),
    })
  );

  await updateProcessingStatus(nofoName, "reprocessing");

  console.log(`Reprocessing triggered for ${nofoName}`);

  return jsonResponse(200, {
    message: `Reprocessing triggered for "${nofoName}"`,
    documentKey: found.key,
  });
};
