/**
 * Presigned GET URLs: the caller's own supporting documents (POST), and a grant's published PDF
 * (GET /grant-pdf-url, see grant-pdf.mjs).
 *
 * Env: USER_DOCUMENTS_BUCKET
 */

import { documentOwnerId } from '../shared/auth.mjs';
import { success, unauthorized, forbidden, badRequest, serverError } from '../shared/response.mjs';
import { signedDownloadUrl, userDocumentsBucket } from '../shared/s3.mjs';
import { isOwnKey } from '../shared/keys.mjs';
import { grantPdfUrl } from './grant-pdf.mjs';

export const handler = async (event) => {
  try {
    const userId = documentOwnerId(event);
    if (!userId) return unauthorized();
    if (event.requestContext?.http?.method === 'GET') return await grantPdfUrl(event);

    const body = JSON.parse(event.body);
    const { fileName } = body;

    if (!fileName) {
      return badRequest('fileName is required');
    }

    if (!isOwnKey(fileName, userId)) {
      return forbidden('Unauthorized: Can only download your own files');
    }

    const signedUrl = await signedDownloadUrl({
      bucket: userDocumentsBucket(),
      key: fileName,
      fileName: fileName.split('/').pop(),
    });

    console.log('Generated download URL', { bucket: userDocumentsBucket(), key: fileName, userId });

    return success({ signedUrl });
  } catch (e) {
    console.error('Error generating download URL:', e.message);
    return serverError('Unable to generate download URL');
  }
};
