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

import { CopyObjectCommand, DeleteObjectsCommand, GetObjectCommand, HeadObjectCommand, PutObjectCommand, S3Client } from "@aws-sdk/client-s3";
import { DeleteItemCommand, DynamoDBClient, PutItemCommand, UpdateItemCommand } from "@aws-sdk/client-dynamodb";
import { marshall } from "@aws-sdk/util-dynamodb";
import { createHash } from "node:crypto";
import {
  COPIED_DOCUMENT_ETAGS,
  DOCUMENT_FILES,
  requireAdmin,
  resolveCallerScope,
  jsonResponse,
  stateNameFromCode,
  artifactsBucket,
  copySource,
  grantNameProblem,
  isMissingObject,
  listKeys,
  movedKey,
  normalizeEtag,
  readGrantMetadataRow,
} from "grantwell-shared";

const s3Client = new S3Client({ requestChecksumCalculation: "WHEN_REQUIRED" });
const dynamoClient = new DynamoDBClient();

const BUCKET = process.env.BUCKET;
const METADATA_TABLE = process.env.NOFO_METADATA_TABLE_NAME;
// Time kept back for the rollback when a copy runs long; the function times out at 60 s.
const ROLLBACK_RESERVE_MS = 10_000;

export const handler = async (event, context) => {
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
    if (!(await writeStateCopyRow(newName, targetState, sourceRow, documents.flatMap((d) => d.etags)))) {
      return jsonResponse(409, { message: `A copy named "${newName}" already exists.` });
    }
    // Documents go last, so a failure before them leaves no S3 event for the dispatcher; summary.json
    // after them, so the search index only hears of a complete copy.
    const run = {
      written: [],
      outOfTime: () => (context?.getRemainingTimeInMillis?.() ?? Infinity) < ROLLBACK_RESERVE_MS,
    };
    try {
      const artifactKeys = await grantFolderKeys(artifactsBucket(), nofoName);
      const summaryKey = `${nofoName}/summary.json`;
      for (const key of artifactKeys.filter((k) => k !== summaryKey)) {
        await copyKey(artifactsBucket(), key, movedKey(key, nofoName, newName), run);
      }
      await copyGrantFiles(nofoName, newName, targetState, documents, run);
      if (artifactKeys.includes(summaryKey)) {
        await copyKey(artifactsBucket(), summaryKey, movedKey(summaryKey, nofoName, newName), run);
      }
    } catch (error) {
      // The row goes first: files removed under a row that stays would leave an empty live grant.
      if (await removeStateCopyRow(newName, nofoName)) await removeWrittenFiles(newName, run.written);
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

/**
 * The grant's published documents, each with the ETags its copy may get: the source's, and for a
 * multipart source (whose ETag has a "-") the MD5 of its bytes, which an SSE-S3 copy gets instead.
 */
async function documentEtags(nofoName) {
  const documents = [];
  for (const file of DOCUMENT_FILES) {
    const head = await headDocument(`${nofoName}/${file}`);
    const etag = normalizeEtag(head?.ETag);
    if (!etag) continue;
    const etags = etag.includes("-") ? [etag, await md5Of(`${nofoName}/${file}`)] : [etag];
    documents.push({ file, etags });
  }
  return documents;
}

async function md5Of(key) {
  const { Body } = await s3Client.send(new GetObjectCommand({ Bucket: BUCKET, Key: key }));
  const hash = createHash("md5");
  for await (const chunk of Body) hash.update(chunk);
  return hash.digest("hex");
}

/** Keys directly in the grant's folder; a deeper folder belongs to an old grant whose name holds "/". */
async function grantFolderKeys(bucket, nofoName) {
  const prefix = `${nofoName}/`;
  return (await listKeys(s3Client, bucket, prefix)).filter((key) => !key.slice(prefix.length).includes("/"));
}

/**
 * Copies the grant's folder in the grant bucket, documents last. Each sidecar is rewritten for the
 * copy, since no pipeline run will publish one.
 */
async function copyGrantFiles(nofoName, newName, state, documents, run) {
  const documentKeys = new Set(documents.map(({ file }) => `${nofoName}/${file}`));
  for (const key of await grantFolderKeys(BUCKET, nofoName)) {
    if (documentKeys.has(key)) continue;
    const to = movedKey(key, nofoName, newName);
    if (key.endsWith(".metadata.json")) await writeCopySidecar(key, to, newName, state, run);
    else await copyKey(BUCKET, key, to, run);
  }
  for (const { file, etags } of documents) {
    const copied = await copyKey(BUCKET, `${nofoName}/${file}`, `${newName}/${file}`, run);
    await settleRecordedEtags(newName, etags, normalizeEtag(copied?.CopyObjectResult?.ETag));
  }
}

function copyKey(bucket, from, to, run) {
  return recordedWrite(run, bucket, to, () =>
    s3Client.send(new CopyObjectCommand({ Bucket: bucket, CopySource: copySource(bucket, from), Key: to }))
  );
}

/**
 * Writes one key, listing it in `run.written` for the rollback once it is written, or when the
 * write failed in a way that may still have written it (a timeout or a 5xx). A 4xx wrote nothing, so
 * whatever is already at that key stays.
 */
async function recordedWrite(run, bucket, key, write) {
  if (run.outOfTime()) throw new Error("The copy ran out of time. Try again.");
  try {
    const result = await write();
    run.written.push({ bucket, key });
    return result;
  } catch (error) {
    const status = error?.$metadata?.httpStatusCode;
    if (!(status >= 400 && status < 500)) run.written.push({ bucket, key });
    throw error;
  }
}

async function removeWrittenFiles(newName, written) {
  for (const bucket of new Set(written.map((w) => w.bucket))) {
    const keys = written.filter((w) => w.bucket === bucket).map((w) => ({ Key: w.key }));
    for (let i = 0; i < keys.length; i += 1000) {
      try {
        const result = await s3Client.send(
          new DeleteObjectsCommand({ Bucket: bucket, Delete: { Objects: keys.slice(i, i + 1000), Quiet: true } })
        );
        if (result?.Errors?.length) {
          console.error(`Could not remove ${result.Errors.length} file(s) of the failed copy "${newName}" from ${bucket}:`, result.Errors);
        }
      } catch (error) {
        console.error(`Could not remove the files of the failed copy "${newName}" from ${bucket}:`, error);
      }
    }
  }
}

/** The copy's sidecar: the source's with the copy's name, scope and state, or a fresh one when it can't be read. */
async function writeCopySidecar(from, to, newName, state, run) {
  let metadata = null;
  try {
    const stored = await s3Client.send(new GetObjectCommand({ Bucket: BUCKET, Key: from }));
    metadata = JSON.parse(await stored.Body.transformToString());
  } catch (error) {
    console.warn(`Could not read the sidecar ${from}; writing a fresh one for "${newName}":`, error.message);
  }
  if (!metadata?.metadataAttributes || typeof metadata.metadataAttributes !== "object") {
    metadata = { metadataAttributes: { documentType: "NOFO", bucket: "nofo" } };
  }
  Object.assign(metadata.metadataAttributes, { documentIdentifier: newName, nofoName: newName, scope: "state", state });
  await recordedWrite(run, BUCKET, to, () =>
    s3Client.send(
      new PutObjectCommand({ Bucket: BUCKET, Key: to, Body: JSON.stringify(metadata), ContentType: "application/json" })
    )
  );
}

/** Keeps only the copy's actual ETag on the row; adds it if neither prediction matched. */
async function settleRecordedEtags(newName, etags, copiedEtag) {
  if (!copiedEtag) return;
  const update = (expression, values) =>
    dynamoClient.send(
      new UpdateItemCommand({
        TableName: METADATA_TABLE,
        Key: marshall({ nofo_name: newName }),
        UpdateExpression: `${expression} ${COPIED_DOCUMENT_ETAGS} :etags`,
        ExpressionAttributeValues: { ":etags": { SS: values } },
      })
    );
  if (!etags.includes(copiedEtag)) await update("ADD", [copiedEtag]);
  const unused = etags.filter((etag) => etag !== copiedEtag);
  if (!unused.length) return;
  try {
    await update("DELETE", unused);
  } catch (error) {
    console.warn(`Could not forget the unused document ETags on "${newName}":`, error.message);
  }
}

/** True once the row is gone. */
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
    return true;
  } catch (error) {
    console.error(`Could not remove the state copy row "${newName}" after a failed copy; its files stay:`, error);
    return false;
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
