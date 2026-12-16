import { DynamoDBClient, PutItemCommand } from "@aws-sdk/client-dynamodb";
import { marshall } from "@aws-sdk/util-dynamodb";
import { randomUUID } from "crypto";
import { setProcessingStage, setGrantStatus, markProcessingComplete, readMetadataRow } from "../shared/status.mjs";
import { readRawText } from "../shared/s3.mjs";
import { liveStatusOf } from "../shared/live.mjs";
import { keptLiveGuidance } from "../shared/unverified-guidance.mjs";
import { isStaleRun } from "../shared/swap.mjs";
import { newReviewItem } from "grantwell-shared";
import { supersedeOpenReviews } from "../shared/reviews.mjs";

const dynamoClient = new DynamoDBClient();

export const handler = async (event) => {
  const {
    nofoName,
    s3Bucket,
    rawTextKey,
    documentKey,
    documentVersionId,
    mergedSummary,
    questionsData,
    validationResult,
    qualityScore,
    retryCount,
    errorMessage,
    source,
    adminGuidance,
    previousStatus,
    unpublish,
  } = event;

  // A newer upload restarted processing; this run's review would describe a document that's gone.
  if (await isStaleRun(documentKey, documentVersionId)) {
    console.log(`${documentKey} was replaced after this run started; not holding it for review.`);
    return { statusCode: 200, nofoName, quarantined: false, superseded: true };
  }

  const row = await readRowOrUndefined(nofoName);
  // A live grant's failing new version waits here while its published version stays up. Only a
  // grant with no published version, or one the live check unpublishes, is marked `quarantined`.
  const liveStatus = unpublish === true ? null : await liveStatusOf(nofoName, row, { unknownIsLive: true });
  const heldFrom = typeof previousStatus === "string" ? previousStatus : typeof row?.previous_status === "string" ? row.previous_status : undefined;
  // An unreadable row leaves the status alone: a new grant is already `processing`, which is held too.
  if (!liveStatus && (row !== undefined || unpublish === true)) await setGrantStatus(nofoName, "quarantined", { previousStatus: heldFrom });
  await setProcessingStage(nofoName, "quarantined");
  await markProcessingComplete(nofoName, "needs_review");

  const tableName = process.env.REVIEW_TABLE_NAME;
  const reviewId = randomUUID();

  try {
    const superseded = await supersedeOpenReviews(nofoName, { notes: "Superseded by new pipeline run", supersededBy: reviewId });
    if (superseded > 0) {
      console.log(`Superseded ${superseded} old review(s) for ${nofoName}`);
    }
  } catch (error) {
    console.warn(`Could not supersede old reviews for ${nofoName}:`, error.message);
  }

  let documentTextPreview = "";
  if (rawTextKey) {
    try {
      const fullText = await readRawText(s3Bucket, rawTextKey);
      documentTextPreview = fullText.substring(0, 2000);
    } catch (error) {
      console.warn(`Could not read source text for preview: ${error.message}`);
    }
  }

  const item = newReviewItem({
    nofo_name: nofoName,
    review_id: reviewId,
    status: "pending_review",
    extractedSummary: mergedSummary ? JSON.stringify(mergedSummary) : null,
    extractedQuestions: questionsData ? JSON.stringify(questionsData) : null,
    validationResult: validationResult ? JSON.stringify(validationResult) : null,
    qualityScore: qualityScore || 0,
    retryCount: retryCount || 0,
    s3DocumentKey: documentKey || "",
    s3DocumentVersionId: documentVersionId || undefined,
    s3RawTextKey: rawTextKey || "",
    documentTextPreview,
    source: source || "pipeline",
    errorMessage: errorMessage || null,
    adminGuidance: adminGuidance ? JSON.stringify(liveStatus ? keptLiveGuidance(adminGuidance, nofoName, liveStatus) : adminGuidance) : null,
    // Approving restores the status the grant had before it was held.
    previous_status: liveStatus ? undefined : heldFrom,
    // Set when the grant's published version stays live; rejecting then keeps it.
    live_status: liveStatus ?? undefined,
  });

  await dynamoClient.send(
    new PutItemCommand({
      TableName: tableName,
      Item: marshall(item, { removeUndefinedValues: true }),
    })
  );

  console.log(
    `Quarantined NOFO ${nofoName} for review (reviewId=${reviewId}, ` +
    `score=${qualityScore}, verdict=${validationResult?.overallVerdict || "N/A"})`
  );

  return {
    statusCode: 200,
    nofoName,
    reviewId,
    quarantined: true,
  };
};

async function readRowOrUndefined(nofoName) {
  try {
    return await readMetadataRow(nofoName);
  } catch (error) {
    console.warn(`Could not read metadata for ${nofoName}:`, error.message);
    return undefined;
  }
}
