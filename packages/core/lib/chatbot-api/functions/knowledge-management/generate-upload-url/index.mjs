/**
 * Generates a presigned PUT URL for uploading a document to S3. A library upload
 * ("<userId>/documents/<file>") must say what kind of document it is; that is stored first.
 *
 * Env: USER_DOCUMENTS_BUCKET, USER_DOCUMENT_TABLE_NAME
 */

import { PutObjectCommand } from '@aws-sdk/client-s3';
import { DynamoDBClient } from '@aws-sdk/client-dynamodb';
import { getSignedUrl } from '@aws-sdk/s3-request-presigner';
import { cleanDocumentType } from '../document-safeguards/document-relevance.mjs';
import { documentOwnerId } from '../shared/auth.mjs';
import { putDocumentType } from '../shared/document-types.mjs';
import { success, unauthorized, forbidden, badRequest, serverError } from '../shared/response.mjs';
import { getS3Client, userDocumentsBucket, URL_EXPIRATION_SECONDS } from '../shared/s3.mjs';
import { isOwnKey, hasCleanSegments } from '../shared/keys.mjs';

const MAX_FILE_SIZE_BYTES = 100 * 1024 * 1024; // 100 MB

// Mirrors the client allowlist in UploadDocuments.tsx. Keep in sync.
const ALLOWED_MIME_TYPES = new Set([
  'application/pdf',
  'application/msword',
  'application/vnd.openxmlformats-officedocument.wordprocessingml.document',
  'application/vnd.ms-excel',
  'application/vnd.openxmlformats-officedocument.spreadsheetml.sheet',
  'application/vnd.ms-powerpoint',
  'application/vnd.openxmlformats-officedocument.presentationml.presentation',
  'text/plain',
  'text/csv',
  'text/html',
  'application/json',
  'application/xml',
  'text/markdown',
  'application/rtf',
  'application/epub+zip',
  'application/vnd.oasis.opendocument.text',
  'text/tab-separated-values',
  'message/rfc822',
  'application/vnd.ms-outlook',
]);

const ALLOWED_EXTENSIONS = new Set([
  'pdf', 'doc', 'docx', 'xls', 'xlsx', 'ppt', 'pptx',
  'txt', 'csv', 'html', 'json', 'xml', 'md', 'rtf',
  'epub', 'odt', 'tsv', 'eml', 'msg',
]);

let ddb;

export const handler = async (event) => {
  try {
    const userId = documentOwnerId(event);
    if (!userId) return unauthorized();

    const body = JSON.parse(event.body);
    const { fileName, fileType, fileSize } = body;

    if (!fileName || !fileType) {
      return badRequest('fileName and fileType are required');
    }

    if (!isOwnKey(fileName, userId)) {
      return forbidden('Unauthorized: Can only upload to your own folder');
    }

    if (!hasCleanSegments(fileName)) {
      return badRequest('fileName must not contain empty, "." or ".." path segments');
    }

    if (!ALLOWED_MIME_TYPES.has(fileType)) {
      return badRequest(`Unsupported file type: ${fileType}`);
    }

    const ext = fileName.split('.').pop()?.toLowerCase();
    if (!ext || !ALLOWED_EXTENSIONS.has(ext)) {
      return badRequest(`Unsupported file extension: .${ext}`);
    }

    if (typeof fileSize !== 'number' || !Number.isFinite(fileSize) || fileSize <= 0) {
      return badRequest('fileSize is required and must be a positive number');
    }
    if (fileSize > MAX_FILE_SIZE_BYTES) {
      return badRequest(`File exceeds maximum size of ${MAX_FILE_SIZE_BYTES} bytes`);
    }

    const libraryUpload = fileName.startsWith(`${userId}/documents/`);
    const documentType = libraryUpload || body.documentType ? cleanDocumentType(body.documentType, body.description) : null;
    if (documentType?.error) return badRequest(documentType.error);
    if (documentType && process.env.USER_DOCUMENT_TABLE_NAME) {
      ddb ??= new DynamoDBClient({ region: process.env.AWS_REGION || 'us-east-1' });
      await putDocumentType(ddb, process.env.USER_DOCUMENT_TABLE_NAME, userId, fileName, documentType);
    }

    // ContentLength makes S3 enforce exact byte match — a client that lied
    // about fileSize cannot upload more than declared.
    const command = new PutObjectCommand({
      Bucket: userDocumentsBucket(),
      Key: fileName,
      ContentType: fileType,
      ContentLength: fileSize,
    });

    const signedUrl = await getSignedUrl(getS3Client(), command, {
      expiresIn: URL_EXPIRATION_SECONDS,
      unhoistableHeaders: new Set(['content-length']),
    });

    console.log('Generated upload URL', { bucket: userDocumentsBucket(), key: fileName, userId, fileSize });

    return success({ signedUrl });
  } catch (e) {
    console.error('Error generating upload URL:', e.message);
    return serverError('Unable to generate upload URL');
  }
};
