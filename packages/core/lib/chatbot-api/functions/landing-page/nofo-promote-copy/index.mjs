/**
 * "Promote to state copy" — fork a federal NOFO into a state-owned copy.
 *
 * A state admin who needs to change more than an overlay note can clone a federal NOFO into a
 * new `scope: "state"` record their state fully owns and edits via the normal handlers. This
 * copies the S3 folder and the metadata row (grant_type/agency/category/dates), stamping the new
 * row `scope: "state"`, `state: <caller's state>`, `status: "active"`. The federal original is
 * untouched. The copy does NOT track later federal edits — it's an independent record from here.
 *
 *   POST /nofo-promote-copy { nofoName }  -> { newName }
 */

import { HeadObjectCommand, S3Client } from "@aws-sdk/client-s3";
import { DeleteItemCommand, DynamoDBClient, PutItemCommand, UpdateItemCommand } from "@aws-sdk/client-dynamodb";
import { marshall } from "@aws-sdk/util-dynamodb";
import {
  COPIED_DOCUMENT_ETAGS,
  DOCUMENT_FILES,
  requireAdmin,
  resolveCallerScope,
  jsonResponse,
  stateNameFromCode,
  copyArtifacts,
  copyFolder,
  grantNameProblem,
  isMissingObject,
  normalizeEtag,
  readGrantMetadataRow,
} from "grantwell-shared";

const s3Client = new S3Client({ requestChecksumCalculation: "WHEN_REQUIRED" });
const dynamoClient = new DynamoDBClient();

const BUCKET = process.env.BUCKET;
const METADATA_TABLE = process.env.NOFO_METADATA_TABLE_NAME;

export const handler = async (event) => {
  const forbidden = requireAdmin(event);
  if (forbidden) return forbidden;

  try {
    const { nofoName } = JSON.parse(event.body || "{}");
    if (!nofoName) return jsonResponse(400, { message: "Missing 'nofoName'" });
    const nameProblem = grantNameProblem(nofoName, { allowSlash: true });
    if (nameProblem) return jsonResponse(400, { message: nameProblem });

    const callerScope = resolveCallerScope(event);
    // The copy is owned by a state, so the caller must have one. A developer or moderator has
    // no single target state — they should create state NOFOs through the normal upload flow.
    if (callerScope.role !== "stateAdmin") {
      return jsonResponse(400, {
        message: "Only a state admin can promote a federal grant to their state's copy.",
      });
    }
    const targetState = callerScope.state;

    const sourceRow = await readGrantMetadataRow(METADATA_TABLE, nofoName);
    if (!sourceRow) return jsonResponse(404, { message: `Grant "${nofoName}" not found.` });
    if (sourceRow.scope && sourceRow.scope !== "federal") {
      return jsonResponse(400, { message: "Only federal grants can be promoted to a state copy." });
    }
    // The copy is written active, so a grant still held for review would go live through it.
    if (sourceRow.status !== "active" && sourceRow.status !== "archived") {
      return jsonResponse(409, { message: "Only a published grant can be promoted to a state copy." });
    }

    // Suffix the copy so it's distinguishable and won't collide with the federal original.
    const newName = `${nofoName} (${stateNameFromCode(targetState)})`;
    if (await readGrantMetadataRow(METADATA_TABLE, newName)) {
      return jsonResponse(409, { message: `A copy named "${newName}" already exists.` });
    }

    const documents = await documentEtags(nofoName);
    if (documents.length === 0) return jsonResponse(404, { message: `Source grant "${nofoName}" has no files to copy.` });

    // The row comes first: the dispatcher refuses a document whose grant row records no scope, and
    // skips one whose ETag the row lists, since the copy is already live.
    if (!(await writeStateCopyRow(newName, targetState, sourceRow, documents.map((d) => d.etag)))) {
      return jsonResponse(409, { message: `A copy named "${newName}" already exists.` });
    }
    try {
      await copyFolder(s3Client, BUCKET, nofoName, newName);
      await recordChangedEtags(newName, documents);
      await copyArtifacts(s3Client, nofoName, newName);
    } catch (error) {
      await removeStateCopyRow(newName, nofoName);
      throw error;
    }

    return jsonResponse(200, { newName, state: targetState });
  } catch (error) {
    console.error("Promote-copy error:", error);
    return jsonResponse(500, { message: error?.message || "Failed to promote grant." });
  }
};

async function headDocument(key) {
  try {
    return await s3Client.send(new HeadObjectCommand({ Bucket: BUCKET, Key: key }));
  } catch (error) {
    if (isMissingObject(error) || error?.name === "NotFound") return null;
    throw error;
  }
}

/** The grant's published documents and their ETags. */
async function documentEtags(nofoName) {
  const documents = [];
  for (const file of DOCUMENT_FILES) {
    const head = await headDocument(`${nofoName}/${file}`);
    if (head?.ETag) documents.push({ file, etag: normalizeEtag(head.ETag) });
  }
  return documents;
}

/** A copy whose ETag differs from its source's would otherwise run the pipeline. */
async function recordChangedEtags(newName, documents) {
  const changed = [];
  for (const { file, etag } of documents) {
    const copied = normalizeEtag((await headDocument(`${newName}/${file}`))?.ETag);
    if (copied && copied !== etag) changed.push(copied);
  }
  if (!changed.length) return;
  await dynamoClient.send(
    new UpdateItemCommand({
      TableName: METADATA_TABLE,
      Key: marshall({ nofo_name: newName }),
      UpdateExpression: `ADD ${COPIED_DOCUMENT_ETAGS} :etags`,
      ExpressionAttributeValues: { ":etags": { SS: changed } },
    })
  );
}

async function removeStateCopyRow(newName, sourceName) {
  try {
    await dynamoClient.send(
      new DeleteItemCommand({
        TableName: METADATA_TABLE,
        Key: marshall({ nofo_name: newName }),
        ConditionExpression: "promoted_from = :source",
        ExpressionAttributeValues: marshall({ ":source": sourceName }),
      })
    );
  } catch (error) {
    console.error(`Could not remove the state copy row "${newName}" after a failed copy:`, error);
  }
}

/** False when a row with the new name already exists. */
async function writeStateCopyRow(newName, state, sourceRow, documentEtags) {
  const now = new Date().toISOString();
  try {
    await dynamoClient.send(
      new PutItemCommand({
        TableName: METADATA_TABLE,
        ConditionExpression: "attribute_not_exists(nofo_name)",
        Item: marshall(
          {
            nofo_name: newName,
            scope: "state",
            state,
            status: "active",
            // Lets the list endpoint hide the federal original from this state, so its users see one
            // row instead of the copy sitting next to its parent.
            promoted_from: sourceRow.nofo_name,
            // Carry over display metadata; drop processing/review fields — the copy is already live.
            grant_type: sourceRow.grant_type ?? null,
            agency: sourceRow.agency ?? null,
            category: sourceRow.category ?? null,
            expiration_date: sourceRow.expiration_date ?? null,
            is_rolling: sourceRow.is_rolling ?? "false",
            isPinned: "false",
            // Inherit the original's age: forking is not a new grant reaching the state, and a fresh
            // stamp would light up the "New" badge on a grant users may have seen for weeks.
            created_at: sourceRow.created_at ?? now,
            updated_at: now,
            [COPIED_DOCUMENT_ETAGS]: new Set(documentEtags),
          },
          { removeUndefinedValues: true }
        ),
      })
    );
    return true;
  } catch (error) {
    if (error?.name === "ConditionalCheckFailedException") return false;
    throw error;
  }
}
