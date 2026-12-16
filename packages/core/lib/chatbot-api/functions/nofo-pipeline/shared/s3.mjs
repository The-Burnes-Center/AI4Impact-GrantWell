import { ListObjectsV2Command, S3Client } from "@aws-sdk/client-s3";
import { DOCUMENT_FILES, isMissingObject, readArtifactText } from "grantwell-shared";

const s3Client = new S3Client();

export function readRawText(legacyBucket, rawTextKey) {
  return readArtifactText(s3Client, rawTextKey, legacyBucket);
}

/** An artifact's text, or null when it doesn't exist. */
export async function readOptional(key) {
  try {
    return await readArtifactText(s3Client, key);
  } catch (error) {
    if (isMissingObject(error)) return null;
    throw error;
  }
}

/** The grant document's key in `folder`, or null. */
export async function findDocumentKey(bucket, folder) {
  const listed = await s3Client.send(new ListObjectsV2Command({ Bucket: bucket, Prefix: `${folder}NOFO-File-`, MaxKeys: 5 }));
  return listed.Contents?.find((obj) => DOCUMENT_FILES.some((file) => obj.Key.endsWith(file)))?.Key ?? null;
}
