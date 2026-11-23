/**
 * Draft Pipeline - Assemble Lambda
 *
 * Final step: merges per-section results, determines the overall job status,
 * and writes the final state to DDB. Sections are keyed by id. A section the
 * user saved after the job was created keeps the user's text: the editor is
 * read-only while generation runs, so such a save came from somewhere the lock
 * could not reach (another tab, an older page), and it is the newer work.
 *
 * The draft row also gets sections_skipped ({id: note}) and sections_trimmed ({id: {unit, max}})
 * for this run's sections. A run with nothing to write from changes no text, gives back the day's
 * application and fails with NO_MATERIAL.
 *
 * ai_swap ({id: {other_gz, current_hash, showing}}) keeps the text each AI write replaced, so the
 * editor's undo can swap it back; a slot is only valid while its section still hashes to current_hash.
 */

import { createHash } from 'node:crypto';
import { gzipSync } from 'node:zlib';
import { DynamoDBClient, UpdateItemCommand, GetItemCommand } from '@aws-sdk/client-dynamodb';
import { marshall, unmarshall } from '@aws-sdk/util-dynamodb';
import { normalizeApplicationSections } from 'grantwell-shared';

const MAX_DRAFT_WRITE_ATTEMPTS = 3;
const AI_SWAP_LIMIT_BYTES = 350 * 1024;
const NO_MATERIAL_MESSAGE = "Add your project basics or answer some questions first; GrantWell needs something to write from.";

const dynamoClient = new DynamoDBClient({ region: process.env.AWS_REGION || 'us-east-1' });

export const handler = async (event) => {
  const { jobId, sessionId, userId, totalSections, outline } = event;
  const sectionResults = [...(event.warmResults || []), ...(event.sectionResults || []), ...(event.summaryResults || [])];
  const runIds = (event.sections || []).map((s) => s.id);

  console.log(`Assemble: job ${jobId} (session ${sessionId}), ${sectionResults?.length ?? 0} results`);

  if (event.noMaterial) {
    console.log(`Assemble: job ${jobId} had nothing to write from; no section drafted`);
    await giveBackApplication(event.dailyCredit);
    await returnDraftToDocuments(userId, sessionId);
    await finalizeJob(jobId, {}, 'error', [], { error: NO_MATERIAL_MESSAGE, errorCode: 'NO_MATERIAL' });
    return { jobId, status: 'error', sectionsGenerated: 0, sectionsFailed: 0 };
  }

  // Content comes from the job row, not the Map payload (SFN 256 KB limit).
  const { sections: generatedSections, createdAt, sectionsSkipped, sectionsTrimmed } = await fetchJob(jobId);

  const sections = {};
  const failedSections = [];
  let completedCount = 0;

  for (const result of sectionResults || []) {
    const sectionId = result.sectionId || result.sectionName;
    const content = generatedSections[sectionId];
    if (result.status === 'skipped') continue;
    if (result.status === 'completed' && typeof content === 'string' && content.trim() !== '') {
      sections[sectionId] = content;
      completedCount++;
    } else {
      failedSections.push(sectionId);
    }
  }
  const notes = {
    skipped: Object.fromEntries(Object.entries(sectionsSkipped).filter(([id]) => !sections[id])),
    trimmed: Object.fromEntries(Object.entries(sectionsTrimmed).filter(([id]) => sections[id])),
    runIds,
  };

  // Determine final status
  let status;
  // A run whose only results are summaries left empty still finished.
  if (completedCount === 0 && (failedSections.length > 0 || sectionResults.length === 0)) {
    status = 'error';
  } else if (failedSections.length > 0) {
    status = 'partial';
  } else {
    status = 'completed';
  }

  console.log(`Assemble: job ${jobId} — ${completedCount}/${totalSections} sections, status=${status}`);

  // The draft row is written here rather than by the browser, so the transition
  // out of "generating_draft" does not depend on anyone watching. It lands
  // before the job is marked done, so a client that sees the job finish and
  // reads the draft gets the merged result.
  await finalizeDraft(userId, sessionId, sections, status, outline, createdAt, notes);
  await finalizeJob(jobId, sections, status, failedSections);

  return {
    jobId,
    status,
    sectionsGenerated: completedCount,
    sectionsFailed: failedSections.length,
  };
};

// ── Helpers ──────────────────────────────────────────────────────────

async function fetchJob(jobId) {
  const tableName = process.env.DRAFT_GENERATION_JOBS_TABLE_NAME;
  if (!tableName) return { sections: {}, createdAt: null, sectionsSkipped: {}, sectionsTrimmed: {} };

  const result = await dynamoClient.send(new GetItemCommand({
    TableName: tableName,
    Key: { jobId: { S: jobId } },
    ConsistentRead: true,
    ProjectionExpression: 'sections, createdAt, sectionsSkipped, sectionsTrimmed',
  }));

  const job = result.Item ? unmarshall(result.Item) : {};
  if (!job.sections) console.warn(`Assemble: job ${jobId} has no stored sections`);
  return {
    sections: job.sections || {},
    createdAt: job.createdAt || null,
    sectionsSkipped: job.sectionsSkipped || {},
    sectionsTrimmed: job.sectionsTrimmed || {},
  };
}

/** Undoes the start route's count of today's application. */
async function giveBackApplication(credit) {
  const tableName = process.env.DAILY_USAGE_TABLE_NAME;
  if (!tableName || typeof credit !== 'string' || !credit) return;
  try {
    await dynamoClient.send(new UpdateItemCommand({
      TableName: tableName,
      Key: { pk: { S: credit } },
      UpdateExpression: 'ADD #count :minus',
      ConditionExpression: '#count > :zero',
      ExpressionAttributeNames: { '#count': 'applications' },
      ExpressionAttributeValues: { ':minus': { N: '-1' }, ':zero': { N: '0' } },
    }));
  } catch (error) {
    console.warn(`Assemble: could not give back the application for ${credit}: ${error?.name}`);
  }
}

/** The applicant is sent back to the documents step, where the start was made. */
async function returnDraftToDocuments(userId, sessionId) {
  const tableName = process.env.DRAFT_TABLE_NAME;
  if (!tableName || !userId || !sessionId) return;
  try {
    await dynamoClient.send(new UpdateItemCommand({
      TableName: tableName,
      Key: { user_id: { S: userId }, session_id: { S: sessionId } },
      UpdateExpression: 'SET #st = :status, #lm = :lm, #lws = :lws, #rev = if_not_exists(#rev, :revZero) + :revOne',
      ConditionExpression: 'attribute_exists(user_id) AND #st = :generating',
      ExpressionAttributeNames: { '#st': 'status', '#lm': 'last_modified', '#lws': 'last_write_source', '#rev': 'rev' },
      ExpressionAttributeValues: marshall({
        ':status': 'uploading_documents',
        ':generating': 'generating_draft',
        ':lm': new Date().toISOString(),
        ':lws': 'status_change',
        ':revZero': 0,
        ':revOne': 1,
      }),
    }));
  } catch (error) {
    if (error?.name !== 'ConditionalCheckFailedException') {
      console.error(`Assemble: error returning draft ${userId}/${sessionId} to the documents step:`, error);
    }
  }
}

/** This run's notes replace the earlier ones for its sections; other sections keep theirs. */
function mergeNotes(prior, fresh, runIds) {
  const kept = Object.fromEntries(
    Object.entries(prior && typeof prior === 'object' ? prior : {}).filter(([id]) => !runIds.includes(id))
  );
  return { ...kept, ...fresh };
}

const textHash = (text) => createHash('sha256').update(typeof text === 'string' ? text : '', 'utf8').digest('hex');

/** Slots for the sections this run rewrote, plus earlier slots whose section still holds their text. */
function swapSlots(row, prior, merged, written) {
  const slots = {};
  for (const [sectionId, slot] of Object.entries(row?.ai_swap || {})) {
    if (!written.includes(sectionId) && slot?.current_hash === textHash(merged[sectionId])) slots[sectionId] = slot;
  }
  for (const sectionId of written) {
    const before = prior[sectionId];
    if (typeof before === 'string' && before.trim() !== '' && before !== merged[sectionId]) {
      slots[sectionId] = { other_gz: gzipSync(Buffer.from(before, 'utf8')), current_hash: textHash(merged[sectionId]), showing: 'ai' };
    }
  }
  return slots;
}

function itemBytes(row, slots) {
  const { ai_swap: _ignored, ...plain } = row || {};
  let total = Buffer.byteLength(JSON.stringify(plain), 'utf8');
  for (const [sectionId, slot] of Object.entries(slots)) total += sectionId.length + slot.other_gz.length + slot.current_hash.length + 40;
  return total;
}

function savedAfter(savedAt, startedAt) {
  const saved = Date.parse(savedAt);
  const started = Date.parse(startedAt);
  return Number.isFinite(saved) && Number.isFinite(started) && saved > started;
}

async function finalizeJob(jobId, sections, status, failedSections, extra = {}) {
  const tableName = process.env.DRAFT_GENERATION_JOBS_TABLE_NAME;
  if (!tableName) return;

  try {
    const updates = {
      sections,
      status,
      completedAt: new Date().toISOString(),
      ...extra,
    };

    if (failedSections.length > 0) {
      updates.failedSections = failedSections;
    }

    // Build dynamic update expression
    const updateExpressions = [];
    const expressionAttributeValues = {};
    const expressionAttributeNames = {};

    Object.keys(updates).forEach((key, index) => {
      const valueKey = `:val${index}`;
      const nameKey = `#name${index}`;
      updateExpressions.push(`${nameKey} = ${valueKey}`);
      expressionAttributeValues[valueKey] = updates[key];
      expressionAttributeNames[nameKey] = key;
    });

    const command = new UpdateItemCommand({
      TableName: tableName,
      Key: { jobId: { S: jobId } },
      UpdateExpression: `SET ${updateExpressions.join(', ')}`,
      ExpressionAttributeNames: expressionAttributeNames,
      ExpressionAttributeValues: marshall(expressionAttributeValues),
    });

    await dynamoClient.send(command);
    console.log(`Assemble: finalized job ${jobId} with status=${status}`);
  } catch (error) {
    console.error(`Assemble: error finalizing job ${jobId}:`, error);
    throw error;
  }
}

async function finalizeDraft(userId, sessionId, newSections, jobStatus, outline, startedAt, notes = { skipped: {}, trimmed: {}, runIds: [] }) {
  const tableName = process.env.DRAFT_TABLE_NAME;
  if (!tableName) {
    console.warn('Assemble: DRAFT_TABLE_NAME not set, skipping draft finalization');
    return;
  }
  if (!userId || !sessionId) {
    console.warn('Assemble: missing userId/sessionId, skipping draft finalization');
    return;
  }

  const draftStatus = jobStatus === 'error' ? 'questionnaire' : 'editing_sections';
  const key = { user_id: { S: userId }, session_id: { S: sessionId } };

  try {
    for (let attempt = 1; attempt <= MAX_DRAFT_WRITE_ATTEMPTS; attempt++) {
      const existing = await dynamoClient.send(new GetItemCommand({
        TableName: tableName,
        Key: key,
        ConsistentRead: true,
      }));
      const row = existing.Item ? unmarshall(existing.Item) : null;
      if (!row) {
        console.warn(`Assemble: no existing draft for ${userId}/${sessionId} — writing job results anyway`);
      }

      const { sections: prior, order } = normalizeApplicationSections(
        row?.sections, row?.section_order, outline || []
      );
      const savedAt = row?.section_saved_at || {};
      const merged = { ...prior };
      const kept = [];
      const written = [];
      for (const [sectionId, text] of Object.entries(newSections)) {
        if (savedAfter(savedAt[sectionId], startedAt)) {
          kept.push(sectionId);
          continue;
        }
        merged[sectionId] = text;
        written.push(sectionId);
      }
      let slots = swapSlots(row, prior, merged, written);
      if (itemBytes({ ...row, sections: merged }, slots) > AI_SWAP_LIMIT_BYTES) {
        console.log(`Assemble: draft ${userId}/${sessionId} is too large to keep the AI's undo text`);
        slots = {};
      }

      const names = {
        '#sec': 'sections', '#so': 'section_order', '#st': 'status', '#lm': 'last_modified', '#lws': 'last_write_source', '#rev': 'rev',
        '#skp': 'sections_skipped', '#trm': 'sections_trimmed', '#swap': 'ai_swap',
      };
      const values = {
        ':sections': merged,
        ':skipped': mergeNotes(row?.sections_skipped, notes.skipped, notes.runIds),
        ':trimmed': mergeNotes(
          row?.sections_trimmed,
          Object.fromEntries(Object.entries(notes.trimmed).filter(([id]) => !kept.includes(id))),
          notes.runIds
        ),
        ':order': order,
        ':swap': slots,
        ':status': draftStatus,
        ':lm': new Date().toISOString(),
        ':lws': 'ai_generated',
        ':revZero': 0,
        ':revOne': 1,
      };
      let condition;
      if (row) {
        if (typeof row.rev === 'number') {
          condition = '#rev = :readRev';
          values[':readRev'] = row.rev;
        } else {
          condition = 'attribute_not_exists(#rev)';
        }
      }

      try {
        // Unconditional bump so revs stay coherent across both writers.
        await dynamoClient.send(new UpdateItemCommand({
          TableName: tableName,
          Key: key,
          UpdateExpression: 'SET #sec = :sections, #so = :order, #st = :status, #lm = :lm, #lws = :lws, #skp = :skipped, #trm = :trimmed, #swap = :swap, #rev = if_not_exists(#rev, :revZero) + :revOne',
          ...(condition ? { ConditionExpression: condition } : {}),
          ExpressionAttributeNames: names,
          ExpressionAttributeValues: marshall(values),
        }));
      } catch (error) {
        if (error.name === 'ConditionalCheckFailedException' && attempt < MAX_DRAFT_WRITE_ATTEMPTS) continue;
        throw error;
      }

      if (kept.length > 0) {
        console.log(`Assemble: kept the user's text in ${kept.length} section(s) saved after generation started`);
      }
      console.log(`Assemble: finalized draft ${userId}/${sessionId} with status=${draftStatus}`);
      return;
    }
  } catch (error) {
    // Don't fail the whole step — the jobs table still has the data and the
    // frontend's polling fallback can still pick it up.
    console.error(`Assemble: error finalizing draft ${userId}/${sessionId}:`, error);
  }
}
