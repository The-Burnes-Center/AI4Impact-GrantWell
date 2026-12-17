import { S3Client } from '@aws-sdk/client-s3';
import { DynamoDBClient, PutItemCommand, UpdateItemCommand } from '@aws-sdk/client-dynamodb';
import { marshall } from '@aws-sdk/util-dynamodb';
import {
  requireAdmin,
  grantEditDenial,
  isMissingObject,
  jsonResponse,
  putArtifact,
  readArtifactText,
  readGrantMetadataRow,
  GRANT_TYPES,
} from 'grantwell-shared';

/**
 * Updates the grant's metadata row, or creates it. A row is never created without a category:
 * then `{ skipped: 'no-category' }`.
 */
async function writeMetadataRow(tableName, nofoName, { status, isPinned, expirationDate, grantType, category, agency, isRolling }) {
  const dynamoClient = new DynamoDBClient();
  const now = new Date().toISOString();

  try {
    if (await readGrantMetadataRow(tableName, nofoName)) {
      const updateExpression = [];
      const expressionAttributeNames = {};
      const expressionAttributeValues = {};

      if (status !== undefined) {
        updateExpression.push('#status = :status');
        expressionAttributeNames['#status'] = 'status';
        expressionAttributeValues[':status'] = status;
      }

      if (isPinned !== undefined) {
        updateExpression.push('#isPinned = :isPinned');
        expressionAttributeNames['#isPinned'] = 'isPinned';
        expressionAttributeValues[':isPinned'] = String(isPinned); // DynamoDB GSI requires string
      }

      if (expirationDate !== undefined) {
        updateExpression.push('expiration_date = :expiration_date');
        expressionAttributeValues[':expiration_date'] = expirationDate || null;
      }

      if (grantType !== undefined) {
        updateExpression.push('grant_type = :grant_type');
        expressionAttributeValues[':grant_type'] = grantType || null;
      }

      if (category !== undefined) {
        if (!category) return { skipped: 'no-category' };
        updateExpression.push('category = :category');
        expressionAttributeValues[':category'] = category;
      }

      if (agency !== undefined) {
        updateExpression.push('agency = :agency');
        expressionAttributeValues[':agency'] = agency || null;
      }

      if (isRolling !== undefined) {
        updateExpression.push('is_rolling = :is_rolling');
        expressionAttributeValues[':is_rolling'] = String(isRolling);
      }

      updateExpression.push('#updated_at = :updated_at');
      expressionAttributeNames['#updated_at'] = 'updated_at';
      expressionAttributeValues[':updated_at'] = now;

      const updateCommand = new UpdateItemCommand({
        TableName: tableName,
        Key: marshall({
          nofo_name: nofoName,
        }),
        UpdateExpression: `SET ${updateExpression.join(', ')}`,
        ExpressionAttributeNames: expressionAttributeNames,
        ExpressionAttributeValues: marshall(expressionAttributeValues),
      });

      await dynamoClient.send(updateCommand);
      console.log(`Updated DynamoDB entry for ${nofoName}`);
    } else {
      if (!category) return { skipped: 'no-category' };

      const item = {
        nofo_name: nofoName,
        status: status || 'active',
        isPinned: String(isPinned !== undefined ? isPinned : false),
        is_rolling: String(isRolling !== undefined ? isRolling : false),
        expiration_date: expirationDate || null,
        grant_type: grantType || null,
        category: category,
        agency: agency || null,
        created_at: now,
        updated_at: now,
      };

      const putCommand = new PutItemCommand({
        TableName: tableName,
        Item: marshall(item),
      });

      await dynamoClient.send(putCommand);
      console.log(`Created DynamoDB entry for ${nofoName}`);
    }

    return { success: true };
  } catch (error) {
    console.error(`Error updating DynamoDB for ${nofoName}:`, error);
    return { success: false, error: error.message };
  }
}

export const handler = async (event) => {
  const s3Bucket = process.env.BUCKET;
  const tableName = process.env.NOFO_METADATA_TABLE_NAME;
  const s3Client = new S3Client();

  const forbidden = requireAdmin(event);
  if (forbidden) return forbidden;

  try {
    const requestBody = JSON.parse(event.body);
    const { nofoName, status, isPinned, expirationDate, grantType, category, agency, isRolling } = requestBody;

    if (!nofoName) {
      return jsonResponse(400, { message: "Missing 'nofoName' in request body" });
    }

    if (status && status !== 'active' && status !== 'archived') {
      return jsonResponse(400, { message: "Status must be 'active' or 'archived'" });
    }

    if (grantType && !GRANT_TYPES.includes(grantType)) {
      return jsonResponse(400, { message: "Grant type must be 'federal', 'state', 'quasi', or 'philanthropic'" });
    }

    const denied = await grantEditDenial(event, tableName, nofoName);
    if (denied) return denied;

    const summaryKey = `${nofoName}/summary.json`;

    let summaryObject;
    try {
      summaryObject = JSON.parse(await readArtifactText(s3Client, summaryKey, s3Bucket));
    } catch (error) {
      if (isMissingObject(error)) {
        console.log(`No existing summary.json found for ${nofoName}, creating new one`);
        summaryObject = {};
      } else {
        throw error;
      }
    }

    if (status) {
      summaryObject.status = status;
    }

    if (typeof isPinned === 'boolean') {
      summaryObject.isPinned = isPinned;
    }

    if (expirationDate !== undefined) {
      summaryObject.application_deadline = expirationDate || null;
    }

    if (grantType !== undefined) {
      summaryObject.grant_type = grantType || null;
    }

    if (category !== undefined) {
      if (!category) {
        return jsonResponse(400, { message: "Category is required and cannot be empty" });
      }
      summaryObject.Category = category;
      delete summaryObject.category;
    }

    if (agency !== undefined) {
      summaryObject.Agency = agency || null;
      delete summaryObject.agency;
    }

    if (isRolling !== undefined) {
      summaryObject.is_rolling = isRolling;
    }

    if (!summaryObject.status) {
      summaryObject.status = 'active';
    }
    if (summaryObject.isPinned === undefined) {
      summaryObject.isPinned = false;
    }

    await putArtifact(s3Client, summaryKey, JSON.stringify(summaryObject, null, 2), 'application/json');
    console.log(`Updated S3 summary.json for ${nofoName}`);

    const result = await writeMetadataRow(tableName, nofoName, {
      status: summaryObject.status,
      isPinned: summaryObject.isPinned,
      expirationDate: summaryObject.application_deadline,
      grantType: summaryObject.grant_type,
      category: category !== undefined ? category : (summaryObject.Category || summaryObject.category || undefined),
      agency: agency !== undefined ? agency : (summaryObject.Agency || summaryObject.agency || undefined),
      isRolling: summaryObject.is_rolling,
    });

    if (result.skipped === 'no-category') {
      console.log(`Skipping DynamoDB entry creation for ${nofoName} - category not provided. S3 update succeeded.`);
    } else if (!result.success) {
      console.warn(`DynamoDB update failed for ${nofoName}, but S3 update succeeded: ${result.error}`);
    }

    return jsonResponse(200, {
      message: `Grant '${nofoName}' updated successfully`,
      status: summaryObject.status,
      isPinned: summaryObject.isPinned,
      grantType: summaryObject.grant_type,
    });
  } catch (error) {
    console.error('Error updating NOFO:', error);

    return jsonResponse(500, {
      message: 'Failed to update grant. Internal Server Error.',
      error: error.message,
    });
  }
};
