import { S3Client, DeleteObjectCommand } from '@aws-sdk/client-s3';
import { DynamoDBClient, DeleteItemCommand, GetItemCommand } from '@aws-sdk/client-dynamodb';
import { marshall, unmarshall } from '@aws-sdk/util-dynamodb';
import { requireAdmin, nofoEditDenial, deleteArtifacts, deletePending, listKeys } from 'grantwell-shared';

const scopeDeps = { client: new DynamoDBClient(), GetItemCommand, marshall, unmarshall };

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
      return {
        statusCode: 400,
        headers: { 'Access-Control-Allow-Origin': '*' },
        body: JSON.stringify({ message: "Missing 'nofoName' in request body" }),
      };
    }

    const denied = await nofoEditDenial(event, scopeDeps, tableName, nofoName);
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
    const enableDynamoDBCache = process.env.ENABLE_DYNAMODB_CACHE === 'true';
    let dynamoDeleted = false;

    if (enableDynamoDBCache && tableName) {
      try {
        const dynamoClient = new DynamoDBClient();
        const deleteCommand = new DeleteItemCommand({
          TableName: tableName,
          Key: marshall({
            nofo_name: nofoName,
          }),
          ReturnValues: 'ALL_OLD',
        });

        const deleteResult = await dynamoClient.send(deleteCommand);
        dynamoDeleted = Boolean(deleteResult.Attributes);
        console.log(`Deleted NOFO '${nofoName}' from DynamoDB (existed: ${dynamoDeleted})`);
      } catch (dynamoError) {
        console.error(`Failed to delete from DynamoDB for '${nofoName}' (non-critical):`, dynamoError);
      }
    }

    if (keys.length === 0 && artifactCount === 0 && !dynamoDeleted) {
      return {
        statusCode: 404,
        headers: { 'Access-Control-Allow-Origin': '*' },
        body: JSON.stringify({ message: `Folder '${nofoName}' not found or already deleted` }),
      };
    }

    return {
      statusCode: 200,
      headers: { 'Access-Control-Allow-Origin': '*' },
      body: JSON.stringify({
        message: `Successfully deleted folder '${nofoName}' and all its contents (${keys.length} objects)`,
      }),
    };
  } catch (error) {
    console.error("Error deleting NOFO folder:", error);

    return {
      statusCode: 500,
      headers: { 'Access-Control-Allow-Origin': '*' },
      body: JSON.stringify({
        message: 'Failed to delete grant. Internal Server Error.',
        error: error.message,
      }),
    };
  }
}; 