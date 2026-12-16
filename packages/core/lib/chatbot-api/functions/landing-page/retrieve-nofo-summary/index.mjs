import { S3Client } from '@aws-sdk/client-s3';
import {
  isMissingObject,
  readArtifactText,
  recordEvent,
  touchLastActive,
  withRequirementCitations,
  withSectionIds,
  REQUIREMENT_CITATIONS_FILE,
  canViewGrant,
  effectiveGrantScope,
  grantAccessDeniedBody,
  grantHeldFrom,
  isRolling,
  grantInReviewBody,
  jsonResponse,
  readGrantRow,
  readStateOverlayRow,
  resolveCallerScope,
  stateNameFromCode,
} from 'grantwell-shared';

const GRANT_FACT_FIELDS = ["grant_type", "expiration_date", "is_rolling"];

/** A state's guidance note on a federal grant, or null. */
async function readStateOverlay(tableName, grantName, stateCode) {
  const row = await readStateOverlayRow(tableName, grantName, stateCode);
  const note = typeof row?.note === "string" ? row.note.trim() : "";
  return note ? { note, updatedAt: row.updated_at || null } : null;
}

export const handler = async (event) => {
  const s3Bucket = process.env.BUCKET;
  const s3Client = new S3Client();

  try {
    const documentKey = event.queryStringParameters?.documentKey;
    if (!documentKey) {
      return jsonResponse(400, { message: "Missing 'documentKey' in query params" });
    }

    const grantName = documentKey.split('/')[0];

    const grantRow = await readGrantRow(process.env.NOFO_METADATA_TABLE_NAME, grantName, GRANT_FACT_FIELDS);
    const effectiveScope = effectiveGrantScope(grantRow);

    const callerScope = resolveCallerScope(event);
    if (!canViewGrant(callerScope, grantRow)) {
      return jsonResponse(403, grantAccessDeniedBody(callerScope, grantRow));
    }

    const inReview = grantHeldFrom(callerScope, grantRow);
    // The applicant's own application stays editable while its grant is reviewed, so the editor
    // still gets the grant's name and narrative section names; nothing else is served.
    const forApplication = event.queryStringParameters?.for === "application";
    if (inReview && !forApplication) {
      return jsonResponse(409, grantInReviewBody());
    }
    if (inReview) {
      const held = JSON.parse(await readArtifactText(s3Client, `${grantName}/summary.json`, s3Bucket));
      const sections = Array.isArray(held.ProjectNarrativeSections)
        ? withSectionIds(held.ProjectNarrativeSections).map(({ item, id }) => ({ item, id }))
        : [];
      return jsonResponse(200, {
        message: "File retrieved successfully",
        inReview: true,
        data: { GrantName: held.GrantName, ProjectNarrativeSections: sections },
        ...grantFacts(grantRow),
      });
    }

    const [fileContent, citationsFile] = await Promise.all([
      readArtifactText(s3Client, `${grantName}/summary.json`, s3Bucket),
      event.queryStringParameters?.citations === "1" ? readCitations(s3Client, grantName) : null,
    ]);
    const summary = withRequirementCitations(JSON.parse(fileContent), citationsFile);
    // Summaries written before section ids existed derive the same ids on every read.
    if (Array.isArray(summary.ProjectNarrativeSections)) {
      summary.ProjectNarrativeSections = withSectionIds(summary.ProjectNarrativeSections);
    }

    // A successful summary fetch is a user opening this grant — count it as a view. Best-effort.
    const viewerSub = event?.requestContext?.authorizer?.jwt?.claims?.sub;
    if (viewerSub) {
      await recordEvent({ eventType: "nofo_view", userId: viewerSub, state: callerScope.state, nofoName: grantName });
      await touchLastActive(viewerSub, callerScope.state);
    }

    // On a federal NOFO, merge in the viewer's own state's guidance overlay (if any). The
    // federal record is untouched; other states and stateless viewers see no overlay.
    if (effectiveScope === "federal" && callerScope.state) {
      const overlay = await readStateOverlay(
        process.env.NOFO_STATE_OVERLAY_TABLE_NAME, grantName, callerScope.state
      );
      if (overlay) {
        summary.stateGuidance = {
          state: callerScope.state,
          stateName: stateNameFromCode(callerScope.state),
          note: overlay.note,
          updatedAt: overlay.updatedAt,
        };
      }
    }

    return jsonResponse(200, {
      message: "File retrieved successfully",
      data: summary,
      ...grantFacts(grantRow),
    });

  } catch (error) {
    console.error("Error fetching file from S3:", error);

    return jsonResponse(500, {
      message: "Couldn't load this grant's requirements. Try again.",
    });
  }
};

/** The grant's type and deadline from its metadata row, as the grant list reports them. */
function grantFacts(grantRow) {
  return {
    grant_type: grantRow?.grant_type || null,
    expiration_date: grantRow?.expiration_date || null,
    is_rolling: isRolling(grantRow),
  };
}

/** The grant's requirement citations, or null; the page works without them. */
async function readCitations(s3Client, grantName) {
  try {
    return JSON.parse(await readArtifactText(s3Client, `${grantName}/${REQUIREMENT_CITATIONS_FILE}`, null));
  } catch (error) {
    if (!isMissingObject(error)) console.warn(`Could not read requirement citations for ${grantName}:`, error.message);
    return null;
  }
}
