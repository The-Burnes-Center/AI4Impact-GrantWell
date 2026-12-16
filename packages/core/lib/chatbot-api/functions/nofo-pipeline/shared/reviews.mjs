import { DynamoDBClient, QueryCommand, UpdateItemCommand } from "@aws-sdk/client-dynamodb";
import { marshall, unmarshall } from "@aws-sdk/util-dynamodb";
import { OPEN_REVIEW_STATUSES } from "grantwell-shared";

const client = new DynamoDBClient();

/** Every review row recorded for the grant. */
export async function reviewsOf(nofoName) {
  const reviews = [];
  let lastKey;
  do {
    const page = await client.send(
      new QueryCommand({
        TableName: process.env.REVIEW_TABLE_NAME,
        KeyConditionExpression: "nofo_name = :name",
        ExpressionAttributeValues: marshall({ ":name": nofoName }),
        ExclusiveStartKey: lastKey,
      })
    );
    reviews.push(...(page.Items || []).map((item) => unmarshall(item)));
    lastKey = page.LastEvaluatedKey;
  } while (lastKey);
  return reviews;
}

/** Closes the grant's open reviews as superseded; `notes` is stored as admin_notes. Returns how many. */
export async function supersedeOpenReviews(nofoName, { notes, supersededBy } = {}) {
  if (!process.env.REVIEW_TABLE_NAME) return 0;
  const open = (await reviewsOf(nofoName)).filter((r) => OPEN_REVIEW_STATUSES.includes(r.status));
  for (const review of open) {
    await client.send(
      new UpdateItemCommand({
        TableName: process.env.REVIEW_TABLE_NAME,
        Key: marshall({ nofo_name: nofoName, review_id: review.review_id }),
        UpdateExpression: `SET #s = :status, admin_notes = :notes${supersededBy ? ", superseded_by = :newId" : ""}`,
        ExpressionAttributeNames: { "#s": "status" },
        ExpressionAttributeValues: marshall({
          ":status": "superseded",
          ":notes": notes,
          ...(supersededBy && { ":newId": supersededBy }),
        }),
      })
    );
  }
  return open.length;
}
