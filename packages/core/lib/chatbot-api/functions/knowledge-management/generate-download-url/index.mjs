/**
 * Presigned GET URLs: the caller's own supporting documents (POST), and a grant's published PDF
 * (GET /grant-pdf-url, see grant-pdf.mjs).
 *
 * Env: USER_DOCUMENTS_BUCKET
 */

import { jsonResponse } from 'grantwell-shared';
import { documentOwnerId } from '../shared/auth.mjs';
import { signedDownloadUrl, userDocumentsBucket } from '../shared/s3.mjs';
import { isOwnKey } from '../shared/keys.mjs';
import { grantPdfUrl } from './grant-pdf.mjs';

export const handler = async (event) => {
  try {
    const userId = documentOwnerId(event);
    if (!userId) return jsonResponse(401, { message: 'User not authenticated' });
    if (event.requestContext?.http?.method === 'GET') return await grantPdfUrl(event);

    const body = JSON.parse(event.body);
    const { fileName } = body;

    if (!fileName) {
      return jsonResponse(400, { message: 'fileName is required' });
    }

    if (!isOwnKey(fileName, userId)) {
      return jsonResponse(403, { message: 'Unauthorized: Can only download your own files' });
    }

    const signedUrl = await signedDownloadUrl({
      bucket: userDocumentsBucket(),
      key: fileName,
      fileName: fileName.split('/').pop(),
    });

    console.log('Generated download URL', { bucket: userDocumentsBucket(), key: fileName, userId });

    return jsonResponse(200, { signedUrl });
  } catch (e) {
    console.error('Error generating download URL:', e.message);
    return jsonResponse(500, { message: 'Unable to generate download URL' });
  }
};
