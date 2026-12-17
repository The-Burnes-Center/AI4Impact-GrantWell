import { S3Client, DeleteObjectCommand } from '@aws-sdk/client-s3';
import { DynamoDBClient, DeleteItemCommand } from '@aws-sdk/client-dynamodb';
import { marshall } from '@aws-sdk/util-dynamodb';
import { requireAdmin, grantEditDenial, deleteArtifacts, deletePending, jsonResponse, listKeys } from 'grantwell-shared';

export const handler = async (event) => {
  const s3Bucket = process.env.BUCKET;
  const s3Client = new S3Client();

  const forbidden = requireAdmin(event);
  if (forbidden) return forbidden;

  const tableName = process.env.NOFO_METADATA_TABLE_NAME;

  try {
    const requestBody = JSON.parse(event.body);
    const { nofoName } = requestBody;

    if (!nofoName) {
      return jsonResponse(400, { message: "Missing 'nofoName' in request body" });
    }

    const denied = await grantEditDenial(event, tableName, nofoName);
    if (denied) return denied;

    // DynamoDB may store names with "/" but S3 uses "-", so try both.
    let folder = nofoName;
    let keys = await listKeys(s3Client, s3Bucket, `${folder}/`);

    if (keys.length === 0 && nofoName.includes('/')) {
      folder = nofoName.replace(/\//g, '-');
      keys = await listKeys(s3Client, s3Bucket, `${folder}/`);
    }

    for (const key of keys) {
      await s3Client.send(new DeleteObjectCommand({ Bucket: s3Bucket, Key: key }));
    }

    const artifactCount = await deleteArtifacts(s3Client, folder);
    // A new version waiting for review goes with the grant.
    await deletePending(s3Client, folder);

    // Always remove the DynamoDB row even when S3 has no objects: the dashboard
    // lists NOFOs from DynamoDB, so an orphaned metadata row (S3 already gone)
    // would otherwise be undeletable — every retry 404s before reaching this step.
    let dynamoDeleted = false;
    try {
      const deleteResult = await new DynamoDBClient().send(new DeleteItemCommand({
        TableName: tableName,
        Key: marshall({ nofo_name: nofoName }),
        ReturnValues: 'ALL_OLD',
      }));
      dynamoDeleted = Boolean(deleteResult.Attributes);
      console.log(`Deleted NOFO '${nofoName}' from DynamoDB (existed: ${dynamoDeleted})`);
    } catch (dynamoError) {
      console.error(`Failed to delete from DynamoDB for '${nofoName}' (non-critical):`, dynamoError);
    }

    if (keys.length === 0 && artifactCount === 0 && !dynamoDeleted) {
      return jsonResponse(404, { message: `Grant '${nofoName}' not found or already deleted` });
    }

    return jsonResponse(200, { message: `Deleted grant '${nofoName}'` });
  } catch (error) {
    console.error("Error deleting NOFO folder:", error);

    return jsonResponse(500, {
      message: 'Failed to delete grant. Internal Server Error.',
      error: error.message,
    });
  }
}; 