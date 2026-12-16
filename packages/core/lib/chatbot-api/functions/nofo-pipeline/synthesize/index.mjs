import { DEADLINE_EXTRACTION_PROMPT } from "./prompts.mjs";
import { readMetadataRow, updateProcessingStatus } from "../shared/status.mjs";
import { readRawText } from "../shared/s3.mjs";
import { invokeModelJson } from "../shared/bedrock.mjs";
import { countItems } from "../shared/json.mjs";
import { documentSampleOf, generateQuestionsWithRetry } from "../shared/questions.mjs";
import { grantDeadline } from "grantwell-shared";

const HAIKU_MODEL = process.env.HAIKU_MODEL_ID;

export const handler = async (event) => {
  const { s3Bucket, rawTextKey, nofoName, mergedSummary } = event;

  await updateProcessingStatus(nofoName, "synthesizing");

  let agency = null;
  let category = null;
  let existingExpirationDate = null;
  let isRolling;

  try {
    const item = await readMetadataRow(nofoName);
    if (item) {
      agency = item.agency || null;
      category = item.category || null;
      existingExpirationDate = item.expiration_date || null;
      isRolling = item.is_rolling;
    }
  } catch (error) {
    console.warn(`Could not fetch metadata for ${nofoName}:`, error.message);
  }

  const documentSample = documentSampleOf(await readRawText(s3Bucket, rawTextKey));

  // An expired stored deadline may belong to the version this one replaces, so the new
  // version's own deadline is read, and replaces it only when it is still ahead.
  const isAhead = (date) => {
    const { urgency } = grantDeadline({ expiration_date: date, is_rolling: isRolling });
    return urgency !== null && urgency !== "expired";
  };
  const storedExpired = Boolean(existingExpirationDate) && grantDeadline({ expiration_date: existingExpirationDate, is_rolling: isRolling }).urgency === "expired";
  const needsDeadline = (!existingExpirationDate || storedExpired) && mergedSummary.KeyDeadlines?.length > 0;
  const [extractedDeadline, questionsData] = await Promise.all([
    needsDeadline ? extractDeadline(mergedSummary.KeyDeadlines) : Promise.resolve(null),
    generateQuestionsWithRetry(mergedSummary, documentSample),
  ]);
  const applicationDeadline = !existingExpirationDate || isAhead(extractedDeadline) ? extractedDeadline : null;
  if (applicationDeadline) existingExpirationDate = null;

  mergedSummary.GrantName = nofoName;
  if (agency) mergedSummary.Agency = agency;
  if (category) mergedSummary.Category = category;
  if (applicationDeadline) mergedSummary.application_deadline = applicationDeadline;

  mergedSummary._processingMeta = {
    processedAt: new Date().toISOString(),
    pipelineVersion: "3.1-content-check",
  };

  console.log(`Synthesized ${nofoName}: items=${countItems(mergedSummary)}`);

  return {
    ...event,
    mergedSummary,
    questionsData,
    applicationDeadline,
    agency,
    category,
    existingExpirationDate,
  };
};

async function extractDeadline(keyDeadlines) {
  try {
    const deadlineText = keyDeadlines
      .map((d) => `${d.item}: ${d.description}`)
      .join("\n");

    const body = await invokeModelJson(HAIKU_MODEL, {
      anthropic_version: "bedrock-2023-05-31",
      messages: [
        { role: "user", content: `${DEADLINE_EXTRACTION_PROMPT}\n\n${deadlineText}` },
      ],
      max_tokens: 2048,
      output_config: { effort: "low" },
    });
    if (body.stop_reason === "refusal" || body.stop_reason === "max_tokens") {
      console.warn(
        `Deadline extraction stopped with ${body.stop_reason}` +
          (body.stop_details?.category ? ` (category: ${body.stop_details.category})` : "")
      );
      return null;
    }
    // The model sometimes explains before answering; the answer is the last line.
    const content = (body.content?.find((b) => b.type === "text")?.text ?? "").trim().split("\n").at(-1).trim();

    if (content.toLowerCase() === "null" || !content) return null;

    // A leading date is the deadline's own calendar date; converting a full timestamp would shift it.
    const isoMatch = content.match(/^(\d{4}-\d{2}-\d{2})(?:$|T)/);
    let found = isoMatch?.[1];
    if (!found) {
      const date = new Date(content);
      if (isNaN(date.getTime())) return null;
      const m = String(date.getUTCMonth() + 1).padStart(2, "0");
      const d = String(date.getUTCDate()).padStart(2, "0");
      found = `${date.getUTCFullYear()}-${m}-${d}`;
    }
    // A deadline whose year the grant never gives ("due September 1") is a guess.
    return deadlineText.includes(found.slice(0, 4)) ? found : null;
  } catch (error) {
    console.error("Error extracting deadline:", error);
    return null;
  }
}
