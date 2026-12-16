/** Lets admins correct a grant's extracted summary.json fields without re-running the pipeline. */

import { S3Client } from '@aws-sdk/client-s3';
import { LambdaClient, InvokeCommand } from '@aws-sdk/client-lambda';
import { DynamoDBClient, UpdateItemCommand, GetItemCommand } from '@aws-sdk/client-dynamodb';
import { marshall, unmarshall } from '@aws-sdk/util-dynamodb';
import {
  requireAdmin,
  nofoEditDenial,
  withSectionIds,
  isMissingObject,
  putArtifact,
  readArtifactText,
  readGrantMetadataRow,
} from 'grantwell-shared';

const scopeDeps = { client: new DynamoDBClient(), GetItemCommand, marshall, unmarshall };

const EDITABLE_ARRAY_FIELDS = [
  'EligibilityCriteria',
  'RequiredDocuments',
  'ProjectNarrativeSections',
  'KeyDeadlines',
];

const EDITABLE_SCALAR_FIELDS = ['GrantName', 'Agency', 'Category'];

const hasItems = (items) =>
  Array.isArray(items) && items.some((entry) => String(entry?.item ?? '').trim() !== '');

// The pipeline only clears review_flag on republish, so an admin filling in the flagged
// sections here would otherwise leave "Review suggested" showing forever.
export function reviewFlagResolved(reviewFlag, summary) {
  if (!reviewFlag) return false;
  const missing = Array.isArray(reviewFlag.missingCategories) ? reviewFlag.missingCategories : [];
  return missing.length > 0 && missing.every((field) => hasItems(summary[field]));
}

async function syncMetadataToDynamoDB(tableName, nofoName, summary) {
  const dynamoClient = new DynamoDBClient();
  const now = new Date().toISOString();

  try {
    const existingRow = await readGrantMetadataRow(tableName, nofoName);
    if (!existingRow) return;

    const updateExpression = ['#updated_at = :updated_at'];
    const expressionAttributeNames = { '#updated_at': 'updated_at' };
    const expressionAttributeValues = { ':updated_at': now };

    if (summary.Agency !== undefined) {
      updateExpression.push('agency = :agency');
      expressionAttributeValues[':agency'] = summary.Agency || null;
    }
    if (summary.Category !== undefined) {
      updateExpression.push('category = :category');
      expressionAttributeValues[':category'] = summary.Category || null;
    }

    const removeFlag = reviewFlagResolved(existingRow.review_flag, summary) ? ' REMOVE review_flag' : '';

    const updateCommand = new UpdateItemCommand({
      TableName: tableName,
      Key: marshall({ nofo_name: nofoName }),
      UpdateExpression: `SET ${updateExpression.join(', ')}${removeFlag}`,
      ExpressionAttributeNames: expressionAttributeNames,
      ExpressionAttributeValues: marshall(expressionAttributeValues),
    });

    await dynamoClient.send(updateCommand);
    console.log(`Synced metadata to DynamoDB for ${nofoName}`);
  } catch (error) {
    console.warn(`DynamoDB metadata sync failed for ${nofoName}: ${error.message}`);
  }
}

export const handler = async (event) => {
  const s3Bucket = process.env.BUCKET;
  const tableName = process.env.NOFO_METADATA_TABLE_NAME;
  const enableDynamoDBCache = process.env.ENABLE_DYNAMODB_CACHE === 'true';
  const s3Client = new S3Client();

  const forbidden = requireAdmin(event);
  if (forbidden) return forbidden;

  try {
    const requestBody = JSON.parse(event.body);
    const { nofoName, summary } = requestBody;

    if (!nofoName) {
      return {
        statusCode: 400,
        headers: { 'Access-Control-Allow-Origin': '*' },
        body: JSON.stringify({ message: "Missing 'nofoName' in request body" }),
      };
    }

    const denied = await nofoEditDenial(event, scopeDeps, tableName, nofoName);
    if (denied) return denied;

    if (!summary || typeof summary !== 'object') {
      return {
        statusCode: 400,
        headers: { 'Access-Control-Allow-Origin': '*' },
        body: JSON.stringify({ message: "Missing or invalid 'summary' in request body" }),
      };
    }

    const summaryKey = `${nofoName}/summary.json`;

    let existingSummary;
    try {
      existingSummary = JSON.parse(await readArtifactText(s3Client, summaryKey, s3Bucket));
    } catch (error) {
      if (isMissingObject(error)) {
        return {
          statusCode: 404,
          headers: { 'Access-Control-Allow-Origin': '*' },
          body: JSON.stringify({ message: `No requirements found for '${nofoName}'` }),
        };
      }
      throw error;
    }

    for (const field of EDITABLE_SCALAR_FIELDS) {
      if (summary[field] !== undefined) {
        existingSummary[field] = summary[field];
      }
    }

    for (const field of EDITABLE_ARRAY_FIELDS) {
      if (Array.isArray(summary[field])) {
        existingSummary[field] = summary[field]
          .filter((item) => !item.removed)
          .map(({ removed, citations, ...rest }) => rest);
      }
    }
    if (Array.isArray(existingSummary.ProjectNarrativeSections)) {
      existingSummary.ProjectNarrativeSections = withSectionIds(existingSummary.ProjectNarrativeSections);
    }

    await putArtifact(s3Client, summaryKey, JSON.stringify(existingSummary, null, 2), 'application/json');
    console.log(`Updated summary.json content for ${nofoName}`);

    if (enableDynamoDBCache && tableName) {
      await syncMetadataToDynamoDB(tableName, nofoName, existingSummary);
    }

    if (process.env.CITE_REQUIREMENTS_FUNCTION_NAME) {
      try {
        await new LambdaClient().send(new InvokeCommand({
          FunctionName: process.env.CITE_REQUIREMENTS_FUNCTION_NAME,
          InvocationType: 'Event',
          Payload: JSON.stringify({ nofoName }),
        }));
      } catch (error) {
        console.error('Failed to start requirement citations (the nightly run will retry):', error.message);
      }
    }

    return {
      statusCode: 200,
      headers: { 'Access-Control-Allow-Origin': '*' },
      body: JSON.stringify({
        message: `Requirements for '${nofoName}' updated successfully`,
        data: existingSummary,
      }),
    };
  } catch (error) {
    console.error('Error updating NOFO summary:', error);

    return {
      statusCode: 500,
      headers: { 'Access-Control-Allow-Origin': '*' },
      body: JSON.stringify({
        message: 'Failed to update grant requirements. Internal Server Error.',
        error: error.message,
      }),
    };
  }
};
