import { GetObjectCommand, HeadObjectCommand, S3Client } from '@aws-sdk/client-s3';
import { getSignedUrl } from '@aws-sdk/s3-request-presigner';

export const URL_EXPIRATION_SECONDS = 300;

let _client;

export function getS3Client() {
  if (!_client) {
    _client = new S3Client({
      region: process.env.AWS_REGION || 'us-east-1',
      requestChecksumCalculation: "WHEN_REQUIRED",
    });
  }
  return _client;
}

export function userDocumentsBucket() {
  return process.env.USER_DOCUMENTS_BUCKET;
}

/** The object's HeadObject result, or null when it doesn't exist. */
export async function headObject(bucket, key) {
  try {
    return await getS3Client().send(new HeadObjectCommand({ Bucket: bucket, Key: key }));
  } catch (error) {
    if (error?.name === 'NotFound' || error?.name === 'NoSuchKey' || error?.$metadata?.httpStatusCode === 404) return null;
    throw error;
  }
}

/**
 * A short-lived GET link that names the file. "attachment" makes a browser save it; without one it
 * opens text and PDFs in the tab.
 */
export function signedDownloadUrl({ bucket, key, fileName, disposition = 'attachment', contentType }) {
  const asciiName = fileName.replace(/[^\x20-\x7e]|["\\]/g, '_');
  return getSignedUrl(
    getS3Client(),
    new GetObjectCommand({
      Bucket: bucket,
      Key: key,
      ...(contentType && { ResponseContentType: contentType }),
      ResponseContentDisposition: `${disposition}; filename="${asciiName}"; filename*=UTF-8''${encodeURIComponent(fileName)}`,
    }),
    { expiresIn: URL_EXPIRATION_SECONDS }
  );
}
