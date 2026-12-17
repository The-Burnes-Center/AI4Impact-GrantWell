import { S3Client } from "@aws-sdk/client-s3";
import {
  isMissingObject,
  readArtifactText,
  canViewGrant,
  effectiveGrantScope,
  grantAccessDeniedBody,
  grantHeldFrom,
  grantInReviewBody,
  jsonResponse,
  readGrantRow,
  readStateOverlayRow,
  resolveCallerScope,
} from "grantwell-shared";

// Admin-authored questions layered onto a state NOFO, from the (nofo_name, state) overlay row.
async function readCustomQuestions(tableName, grantName, stateCode) {
  const row = await readStateOverlayRow(tableName, grantName, stateCode);
  return Array.isArray(row?.customQuestions) ? row.customQuestions : [];
}

export const handler = async (event) => {
  const s3Bucket = process.env.BUCKET;
  const s3Client = new S3Client();

  try {
    const documentKey = event.queryStringParameters?.documentKey;
    if (!documentKey) {
      return jsonResponse(400, {
        message: "Missing 'documentKey' in query parameters",
      });
    }

    const grantName = documentKey.split("/")[0];

    const grantRow = await readGrantRow(process.env.NOFO_METADATA_TABLE_NAME, grantName);
    const effectiveScope = effectiveGrantScope(grantRow);
    const effectiveState = grantRow?.state || null;

    const callerScope = resolveCallerScope(event);
    if (!canViewGrant(callerScope, grantRow)) {
      return jsonResponse(403, grantAccessDeniedBody(callerScope, grantRow));
    }

    const inReview = grantHeldFrom(callerScope, grantRow);
    // As with the summary, an application on a grant in review keeps the questions its answers
    // belong to, without their help text.
    if (inReview && event.queryStringParameters?.for !== "application") {
      return jsonResponse(409, grantInReviewBody());
    }

    // Load the parsed questions from S3. A state NOFO whose document had no questions has no
    // questions.json — treat that one case as "no parsed questions" so any admin-authored custom
    // questions can still be returned; any other S3 error is a genuine failure.
    let data = { questions: [] };
    try {
      data = JSON.parse(await readArtifactText(s3Client, `${grantName}/questions.json`, s3Bucket));
    } catch (s3Error) {
      if (!isMissingObject(s3Error)) throw s3Error;
    }
    if (!Array.isArray(data.questions)) data.questions = [];

    // Layer in admin-authored custom questions for a state NOFO (keyed by the NOFO's own state).
    if (effectiveScope === "state" && effectiveState) {
      const custom = await readCustomQuestions(
        process.env.NOFO_STATE_OVERLAY_TABLE_NAME, grantName, effectiveState
      );
      for (const q of custom) {
        if (q && typeof q.question === "string") {
          data.questions.push({ id: q.id, question: q.question, helpText: q.helpText, source: "custom" });
        }
      }
    }

    if (inReview) {
      return jsonResponse(200, {
        message: "Questions file retrieved successfully",
        inReview: true,
        data: {
          questions: data.questions
            .filter((q) => q && typeof q.question === "string")
            .map((q) => ({ id: q.id, question: q.question, ...(q.source === "custom" ? { source: "custom" } : {}) })),
        },
      });
    }

    return jsonResponse(200, {
      message: "Questions file retrieved successfully",
      data,
    });
  } catch (error) {
    console.error("Error fetching questions file from S3:", error);

    return jsonResponse(500, { message: "Couldn't load this grant's questions. Try again." });
  }
};
