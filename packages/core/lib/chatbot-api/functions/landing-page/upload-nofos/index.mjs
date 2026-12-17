import { S3Client, PutObjectCommand } from "@aws-sdk/client-s3";
import { getSignedUrl } from "@aws-sdk/s3-request-presigner";
import { DynamoDBClient, UpdateItemCommand } from "@aws-sdk/client-dynamodb";
import { marshall } from "@aws-sdk/util-dynamodb";
import {
  artifactsBucket,
  assertCanEditGrant,
  grantEditDenial,
  canSeeEveryState,
  grantNameProblem,
  GRANT_TYPES,
  jsonResponse,
  pendingDir,
  resolveCallerScope,
  stagesNewVersion,
  supportedStateCode,
} from "grantwell-shared";

const URL_EXPIRATION_SECONDS = 300;

// Restrict uploads to the well-known NOFO key pattern (<folder>/NOFO-File-<EXT>)
// and reject path-traversal or absolute paths. Folder names are limited to a
// safe character set to prevent injection into S3 keys or downstream pipelines.
const ALLOWED_KEY_PATTERN = /^[A-Za-z0-9 _.\-()]{1,200}\/NOFO-File-(PDF|TXT|DOCX)$/;

function isSafeKey(fileName) {
  if (typeof fileName !== "string" || fileName.length === 0) return false;
  if (fileName.startsWith("/")) return false;
  if (grantNameProblem(fileName.slice(0, fileName.indexOf("/")))) return false;
  return ALLOWED_KEY_PATTERN.test(fileName);
}

const ALLOWED_CONTENT_TYPES = new Set([
  "application/pdf",
  "text/plain",
  "application/vnd.openxmlformats-officedocument.wordprocessingml.document",
]);

const s3 = new S3Client({
  region: process.env.AWS_REGION || 'us-east-1',
  requestChecksumCalculation: "WHEN_REQUIRED",
});

const ddb = new DynamoDBClient({ region: process.env.AWS_REGION || 'us-east-1' });

/** The grant type, category, agency and rolling flag the request gives, or a 400 message. */
function grantDetails(body, scope) {
  const details = {};
  if (body.grantType !== undefined) {
    if (!GRANT_TYPES.includes(body.grantType)) {
      return { problem: "grantType must be 'federal', 'state', 'quasi' or 'philanthropic'" };
    }
    if ((body.grantType === "federal" && scope !== "federal") || (body.grantType === "state" && scope !== "state")) {
      return { problem: `A ${body.grantType} grant must be uploaded with scope '${body.grantType}'` };
    }
    details.grant_type = body.grantType;
  }
  if (body.category !== undefined) {
    if (typeof body.category !== "string" || !body.category.trim()) return { problem: "category can't be empty" };
    details.category = body.category.trim();
  }
  if (body.agency !== undefined) {
    if (body.agency !== null && typeof body.agency !== "string") return { problem: "agency must be text" };
    details.agency = body.agency?.trim() || null;
  }
  if (body.isRolling !== undefined) {
    if (typeof body.isRolling !== "boolean") return { problem: "isRolling must be true or false" };
    details.is_rolling = String(body.isRolling);
  }
  return { details };
}

// `keepScope`: an existing row's scope and state must already be the ones being written.
async function recordScopeInMetadataTable(documentIdentifier, scope, stateCode, keepScope, details = {}) {
  const tableName = process.env.NOFO_METADATA_TABLE_NAME;
  if (!tableName || !documentIdentifier) return { status: null };

  const setExprs = ["#scope = :scope", "#state = :state", "updated_at = :now"];
  const exprNames = { "#scope": "scope", "#state": "state" };
  const exprValues = {
    ":scope": { S: scope },
    ":state": scope === "state" && stateCode ? { S: stateCode } : { NULL: true },
    ":now": { S: new Date().toISOString() },
  };
  for (const [column, value] of Object.entries(details)) {
    setExprs.push(`${column} = :${column}`);
    exprValues[`:${column}`] = value === null ? { NULL: true } : { S: value };
  }
  let condition;
  if (keepScope) {
    if (scope === "state") {
      condition = "attribute_not_exists(nofo_name) OR (#scope = :scope AND #state = :state)";
    } else {
      condition =
        "attribute_not_exists(nofo_name) OR (#scope = :scope AND (attribute_not_exists(#state) OR attribute_type(#state, :nullType)))";
      exprValues[":nullType"] = { S: "NULL" };
    }
  }

  try {
    const result = await ddb.send(
      new UpdateItemCommand({
        TableName: tableName,
        Key: marshall({ nofo_name: documentIdentifier }),
        UpdateExpression: `SET ${setExprs.join(", ")}`,
        ExpressionAttributeNames: exprNames,
        ExpressionAttributeValues: exprValues,
        ...(condition ? { ConditionExpression: condition } : {}),
        ReturnValues: "ALL_OLD",
      })
    );
    return { status: result?.Attributes?.status?.S ?? null };
  } catch (err) {
    if (err?.name === "ConditionalCheckFailedException") {
      const denied = new Error("This grant already exists with a different grant type or state.");
      denied.statusCode = 403;
      throw denied;
    }
    // The pipeline refuses a grant whose row records no scope, so the upload would never process.
    console.error(`Could not record scope/state to NOFOMetadataTable for ${documentIdentifier}:`, err.message);
    const failed = new Error("The grant's type couldn't be saved. Try the upload again.");
    failed.statusCode = 503;
    throw failed;
  }
}

export const handler = async (event) => {
  try {
    const body = event.body ? JSON.parse(event.body) : {};
    const { fileName, fileType } = body;
    if (!fileName || !fileType) {
      return jsonResponse(400, { message: "fileName and fileType are required" });
    }

    if (!isSafeKey(fileName)) {
      return jsonResponse(400, {
        message:
          "Invalid fileName: must match '<folder>/NOFO-File-(PDF|TXT|DOCX)' with safe characters",
      });
    }
    if (!ALLOWED_CONTENT_TYPES.has(fileType)) {
      return jsonResponse(400, { message: "Unsupported fileType" });
    }

    const scope = String(body.scope || "").trim().toLowerCase();
    if (scope !== "federal" && scope !== "state") {
      return jsonResponse(400, {
        message: "scope must be 'federal' or 'state'",
      });
    }

    let stateCode = "";
    if (scope === "state") {
      stateCode = supportedStateCode(body.state);
      if (!stateCode) {
        return jsonResponse(400, {
          message: "state must be a supported state code when scope=state",
        });
      }
    }

    const { details, problem } = grantDetails(body, scope);
    if (problem) return jsonResponse(400, { message: problem });

    const callerScope = resolveCallerScope(event);
    assertCanEditGrant(callerScope, scope, stateCode, "upload");

    const bucket = process.env.BUCKET;

    const lastSlash = fileName.lastIndexOf("/");
    const documentIdentifier =
      lastSlash >= 0 ? fileName.substring(0, lastSlash) : fileName;
    const baseFileName =
      lastSlash >= 0 ? fileName.substring(lastSlash + 1) : fileName;

    const keepScope = !canSeeEveryState(callerScope);
    if (keepScope) {
      const denied = await grantEditDenial(
        event, process.env.NOFO_METADATA_TABLE_NAME, documentIdentifier, { allowMissingRow: true }
      );
      if (denied) return denied;
    }

    const metadataAttributes = {
      documentType: "NOFO",
      documentIdentifier,
      bucket: "nofo",
      fileName: baseFileName,
      processedAt: new Date().toISOString(),
      scope,
      ...(scope === "state" ? { state: stateCode } : {}),
    };

    const previous = await recordScopeInMetadataTable(documentIdentifier, scope, stateCode, keepScope, details);
    // A grant that may be live keeps its published files until the new version passes or is
    // approved; publish writes the sidecar then.
    const staged = stagesNewVersion(previous.status);

    if (!staged) {
      // Sidecar before PDF — once the PDF lands, create-metadata's "skip if
      // exists" guard preserves these fields instead of writing a partial sidecar.
      await s3.send(
        new PutObjectCommand({
          Bucket: bucket,
          Key: `${fileName}.metadata.json`,
          Body: JSON.stringify({ metadataAttributes }),
          ContentType: "application/json",
        })
      );
    }

    const signedUrl = await getSignedUrl(
      s3,
      new PutObjectCommand({
        Bucket: staged ? artifactsBucket() : bucket,
        Key: staged ? `${pendingDir(documentIdentifier)}${baseFileName}` : fileName,
        ContentType: fileType,
      }),
      { expiresIn: URL_EXPIRATION_SECONDS }
    );

    return jsonResponse(200, { signedUrl, ...(Object.keys(details).length && { grantDetailsSaved: true }) });
  } catch (error) {
    console.error("Error generating upload URL:", error);
    const statusCode = error?.statusCode || 500;
    return jsonResponse(statusCode, {
      message:
        statusCode === 500
          ? "An error occurred while generating the upload URL"
          : error.message,
    });
  }
};
