/** Daily: archives active grants whose deadline passed more than GRACE_PERIOD_DAYS ago (timezones, late processing). */

import { DynamoDBClient, UpdateItemCommand } from '@aws-sdk/client-dynamodb';
import { S3Client } from '@aws-sdk/client-s3';
import { marshall } from '@aws-sdk/util-dynamodb';
import { isRolling, putArtifact, queryByStatus, readArtifactText } from 'grantwell-shared';

async function archiveNofoInDynamoDB(dynamoClient, tableName, nofoName) {
  const now = new Date().toISOString();
  
  const updateCommand = new UpdateItemCommand({
    TableName: tableName,
    Key: marshall({
      nofo_name: nofoName,
    }),
    UpdateExpression: 'SET #status = :status, #updated_at = :updated_at',
    ExpressionAttributeNames: {
      '#status': 'status',
      '#updated_at': 'updated_at',
    },
    ExpressionAttributeValues: marshall({
      ':status': 'archived',
      ':updated_at': now,
    }),
  });

  await dynamoClient.send(updateCommand);
  console.log(`Archived ${nofoName} in DynamoDB`);
}

async function archiveNofoInS3(s3Client, bucket, nofoName) {
  const summaryKey = `${nofoName}/summary.json`;
  
  try {
    const summary = JSON.parse(await readArtifactText(s3Client, summaryKey, bucket));
    summary.status = 'archived';
    await putArtifact(s3Client, summaryKey, JSON.stringify(summary, null, 2), 'application/json');
    console.log(`Archived ${nofoName} in S3`);
  } catch (error) {
    console.error(`Error archiving ${nofoName} in S3:`, error);
    throw error;
  }
}

export const handler = async (event) => {
  const tableName = process.env.NOFO_METADATA_TABLE_NAME;
  const s3Bucket = process.env.BUCKET;
  const gracePeriodDays = parseInt(process.env.GRACE_PERIOD_DAYS || '1', 10);
  const dryRun = process.env.DRY_RUN === 'true';
  
  const dynamoClient = new DynamoDBClient();
  const s3Client = new S3Client();
  
  const stats = {
    totalChecked: 0,
    archived: 0,
    skippedNoDate: 0,
    skippedRolling: 0,
    skippedNotExpired: 0,
    errors: 0,
    errorList: [],
  };

  try {
    if (!tableName) {
      throw new Error('NOFO_METADATA_TABLE_NAME environment variable is not set');
    }

    console.log(`Starting auto-archive process (dryRun: ${dryRun}, gracePeriod: ${gracePeriodDays} days)...`);

    const now = new Date();
    const cutoffDate = new Date(now);
    cutoffDate.setDate(cutoffDate.getDate() - gracePeriodDays);
    const cutoffDateISO = cutoffDate.toISOString();

    console.log(`Cutoff date: ${cutoffDateISO} (NOFOs with expiration_date before this will be archived)`);

    const allActiveNofos = await queryByStatus(tableName, 'active');

    console.log(`Found ${allActiveNofos.length} active NOFOs to check`);

    for (const nofo of allActiveNofos) {
      stats.totalChecked++;

      try {
        if (isRolling(nofo)) {
          stats.skippedRolling++;
          continue;
        }

        if (!nofo.expiration_date) {
          stats.skippedNoDate++;
          console.log(`Skipping ${nofo.nofo_name}: No expiration_date`);
          continue;
        }

        let expirationDate;
        if (/^\d{4}-\d{2}-\d{2}$/.test(nofo.expiration_date)) {
          expirationDate = new Date(`${nofo.expiration_date}T23:59:59Z`);
        } else {
          expirationDate = new Date(nofo.expiration_date);
        }
        
        if (isNaN(expirationDate.getTime())) {
          stats.errors++;
          console.error(`Invalid expiration_date for ${nofo.nofo_name}: ${nofo.expiration_date}`);
          continue;
        }
        if (expirationDate >= cutoffDate) {
          stats.skippedNotExpired++;
          console.log(`Skipping ${nofo.nofo_name}: Not expired yet (expires: ${nofo.expiration_date})`);
          continue;
        }

        console.log(`Archiving ${nofo.nofo_name} (expired: ${nofo.expiration_date})`);
        
        if (!dryRun) {
          await archiveNofoInDynamoDB(dynamoClient, tableName, nofo.nofo_name);
          await archiveNofoInS3(s3Client, s3Bucket, nofo.nofo_name);
          stats.archived++;
        } else {
          console.log(`[DRY RUN] Would archive ${nofo.nofo_name}`);
          stats.archived++;
        }
      } catch (error) {
        stats.errors++;
        stats.errorList.push({
          nofo: nofo.nofo_name,
          error: error.message,
        });
        console.error(`Error processing ${nofo.nofo_name}:`, error);
      }
    }

    console.log('Auto-archive completed:', stats);

    return {
      statusCode: 200,
      headers: {
        'Access-Control-Allow-Origin': '*',
      },
      body: JSON.stringify({
        message: dryRun ? 'Dry run completed' : 'Auto-archive completed',
        stats,
        cutoffDate: cutoffDateISO,
        gracePeriodDays,
      }),
    };

  } catch (error) {
    console.error('Error during auto-archive:', error);

    return {
      statusCode: 500,
      headers: {
        'Access-Control-Allow-Origin': '*',
      },
      body: JSON.stringify({
        message: 'Failed to auto-archive expired NOFOs',
        error: error.message,
        stats,
      }),
    };
  }
};
