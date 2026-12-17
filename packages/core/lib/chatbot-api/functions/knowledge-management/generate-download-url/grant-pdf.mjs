/**
 * GET /grant-pdf-url?grant=<name>: a short-lived link to a grant's published PDF, for a viewer who
 * may open that grant (the same checks as the summary). 404 when the grant can't be opened or has
 * no source document; `{available:false}` when its source is text (TXT, or a DOCX converted to it).
 *
 * Env: BUCKET, NOFO_METADATA_TABLE_NAME, SUPPORTED_STATES, SINGLE_STATE
 */

import { canViewGrant, grantHeldFrom, grantNameProblem, readGrantRow, resolveCallerScope, jsonResponse } from 'grantwell-shared';
import { headObject, signedDownloadUrl } from '../shared/s3.mjs';

const noPdf = () => jsonResponse(404, { message: 'No PDF for this grant' });

export async function grantPdfUrl(event) {
  const grant = event.queryStringParameters?.grant;
  if (!grant) return jsonResponse(400, { message: 'grant is required' });
  if (grantNameProblem(grant)) return noPdf();

  try {
    const row = await readGrantRow(process.env.NOFO_METADATA_TABLE_NAME, grant);
    const callerScope = resolveCallerScope(event);
    if (!canViewGrant(callerScope, row) || grantHeldFrom(callerScope, row)) return noPdf();

    const bucket = process.env.BUCKET || process.env.NOFO_BUCKET;
    const pdfKey = `${grant}/NOFO-File-PDF`;
    if (!(await headObject(bucket, pdfKey))) {
      return (await headObject(bucket, `${grant}/NOFO-File-TXT`)) ? jsonResponse(200, { available: false }) : noPdf();
    }

    const signedUrl = await signedDownloadUrl({
      bucket,
      key: pdfKey,
      fileName: `${grant}.pdf`,
      disposition: 'inline',
      contentType: 'application/pdf',
    });
    return jsonResponse(200, { available: true, signedUrl });
  } catch (e) {
    console.error('Error generating the grant PDF URL:', e.message);
    return jsonResponse(500, { message: 'Unable to generate download URL' });
  }
}
