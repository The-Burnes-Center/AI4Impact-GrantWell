/**
 * Reads the grant's summary.json and splits its narrative sections into Map items; each section
 * reads the grant's full text itself. `sectionIds` limits the run to those sections (a retry of the
 * ones that failed); the outline every writer sees stays the whole application. The plan step that
 * follows decides which sections are drafted and records the section list on the job; this step
 * only resets the job's counters and per-section maps.
 */

import { S3Client } from '@aws-sdk/client-s3';
import { DynamoDBClient, UpdateItemCommand } from '@aws-sdk/client-dynamodb';
import { marshall } from '@aws-sdk/util-dynamodb';
import { getArtifact, withSectionIds } from 'grantwell-shared';

const s3Client = new S3Client({ region: process.env.AWS_REGION || 'us-east-1' });
const dynamoClient = new DynamoDBClient({ region: process.env.AWS_REGION || 'us-east-1' });

export const handler = async (event) => {
  const {
    jobId, query, documentIdentifier, projectBasics, questionnaire, questionnaireAnswers,
    additionalInfo, sessionId, userId, userState, sectionIds, documentOwner, documentKeys,
    questions, dailyCredit,
  } = event;

  console.log(`Prepare: job ${jobId} for "${documentIdentifier}" (session ${sessionId})`);

  const summary = await readGrantSummary(documentIdentifier);
  if (!summary || !summary.ProjectNarrativeSections || summary.ProjectNarrativeSections.length === 0) {
    throw new Error('Failed to get grant sections from requirements — ProjectNarrativeSections missing or empty');
  }

  // `item` stays beside `name` for executions started before the deploy: their error fallback reads $.sectionItem.item.
  const outline = withSectionIds(summary.ProjectNarrativeSections).map((section, index) => ({
    id: section.id,
    name: section.item,
    item: section.item,
    description: section.description,
    index,
  }));
  const wanted = Array.isArray(sectionIds) && sectionIds.length > 0 ? new Set(sectionIds) : null;
  const sections = wanted ? outline.filter((s) => wanted.has(s.id)) : outline;
  if (sections.length === 0) {
    throw new Error('None of the requested sections are in this grant\'s requirements');
  }

  const outlineRefs = outline.map((s) => ({ id: s.id, name: s.name }));
  const totalSections = sections.length;

  await resetJob(jobId);

  return {
    jobId,
    query,
    documentIdentifier,
    projectBasics: projectBasics || {},
    questionnaire: questionnaire || {},
    questionnaireAnswers: Array.isArray(questionnaireAnswers) ? questionnaireAnswers : [],
    questions: Array.isArray(questions) ? questions : [],
    additionalInfo: typeof additionalInfo === "string" ? additionalInfo : "",
    sessionId,
    userId,
    documentOwner: typeof documentOwner === "string" && documentOwner ? documentOwner : userId,
    documentKeys: Array.isArray(documentKeys) ? documentKeys : null,
    userState: typeof userState === "string" ? userState : "",
    totalSections,
    sections,
    // Replaced by the plan step; kept so the writers still run if it fails.
    warmSections: sections.slice(0, 1),
    remainingSections: sections.slice(1),
    summarySections: [],
    ...(typeof dailyCredit === 'string' && dailyCredit ? { dailyCredit } : {}),
    // Only for executions started before the deploy, whose Map itemSelector reads $.sectionNames; writers use `outline`.
    sectionNames: outlineRefs.map((s) => s.name),
    outline: outlineRefs,
  };
};

async function readGrantSummary(documentIdentifier) {
  try {
    const response = await getArtifact(s3Client, `${documentIdentifier}summary.json`);
    return JSON.parse(await response.Body.transformToString());
  } catch (error) {
    console.error('Error getting summary file:', error);
    return null;
  }
}

async function resetJob(jobId) {
  const tableName = process.env.DRAFT_GENERATION_JOBS_TABLE_NAME;
  if (!tableName) return;

  try {
    await dynamoClient.send(new UpdateItemCommand({
      TableName: tableName,
      Key: { jobId: { S: jobId } },
      UpdateExpression: 'SET #cc = :zero, #sk = :empty, #tr = :empty',
      ExpressionAttributeNames: {
        '#cc': 'completedSectionCount',
        '#sk': 'sectionsSkipped',
        '#tr': 'sectionsTrimmed',
      },
      ExpressionAttributeValues: marshall({ ':zero': 0, ':empty': {} }),
    }));
  } catch (error) {
    console.error(`Prepare: error resetting job ${jobId}:`, error);
  }
}
