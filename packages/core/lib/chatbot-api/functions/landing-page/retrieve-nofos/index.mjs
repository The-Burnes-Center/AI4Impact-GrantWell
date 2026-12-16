/** Lists grants from the metadata table, filtered to what the caller may see. */

import { canSeeEveryState, canViewGrant, isRolling, queryByStatus, resolveCallerScope } from 'grantwell-shared';

// Names of federal NOFOs this caller's state has forked via promote-copy. The fork is meant to
// replace its parent for that state, so showing both leaves users comparing two near-identical
// rows. Privileged admins keep seeing both — they administer the federal original.
function supersededFederalNames(callerScope, nofoData) {
  if (!callerScope.state) return new Set();
  const names = nofoData
    .filter(
      (nofo) =>
        nofo.scope === "state" &&
        nofo.state === callerScope.state &&
        typeof nofo.promoted_from === "string" &&
        nofo.promoted_from
    )
    .map((nofo) => nofo.promoted_from);
  return new Set(names);
}

async function fetchFromDynamoDB(tableName) {
  try {
    const activeNofos = await queryByStatus(tableName, 'active');
    const archivedNofos = await queryByStatus(tableName, 'archived');
    const processingNofos = await queryByStatus(tableName, 'processing');
    // Quarantined NOFOs: a terminal review state. Needed for the admin Grants list ("Needs review"
    // pill / attention segment); excluded from the user-facing `folders` (status !== 'active').
    const quarantinedNofos = await queryByStatus(tableName, 'quarantined');

    const allNofos = [...activeNofos, ...processingNofos, ...quarantinedNofos, ...archivedNofos];

    console.log(`Retrieved ${allNofos.length} NOFOs from DynamoDB (${activeNofos.length} active, ${archivedNofos.length} archived)`);

    return allNofos.map(nofo => ({
      name: nofo.nofo_name,
      status: nofo.status || 'active',
      processing_status: nofo.processing_status || null,
      review_flag: nofo.review_flag || null,
      isPinned: nofo.isPinned === 'true' || nofo.isPinned === true,
      is_rolling: isRolling(nofo),
      expiration_date: nofo.expiration_date || null,
      grant_type: nofo.grant_type || null,
      agency: nofo.agency || null,
      category: nofo.category || null,
      created_at: nofo.created_at || null,
      // Terminal completion stamp so the admin Processing tab can keep a just-finished grant
      // visible with its outcome ("published" | "needs_review") for a window after it completes.
      processing_completed_at: nofo.processing_completed_at || null,
      processing_outcome: nofo.processing_outcome || null,
      scope: typeof nofo.scope === 'string' ? nofo.scope : null,
      state: typeof nofo.state === 'string' ? nofo.state : null,
      // Federal NOFO this row was forked from, when created by promote-copy.
      promoted_from: typeof nofo.promoted_from === 'string' ? nofo.promoted_from : null,
    }));
  } catch (error) {
    console.error('Error fetching from DynamoDB:', error);
    throw new Error('DynamoDB query failed');
  }
}

export const handler = async (event) => {
  const tableName = process.env.NOFO_METADATA_TABLE_NAME;
  const enableDynamoDBCache = process.env.ENABLE_DYNAMODB_CACHE === 'true';

  const callerScope = resolveCallerScope(event);
  const isPrivileged = canSeeEveryState(callerScope);

  try {
    if (!enableDynamoDBCache || !tableName) {
      throw new Error('DynamoDB is not enabled or table name is missing');
    }
    // An empty table is a new deployment with no grants yet, not an error.
    let nofoData = await fetchFromDynamoDB(tableName);
    console.log('Successfully retrieved NOFOs from DynamoDB');

    nofoData = nofoData.filter(nofo => isPrivileged || canViewGrant(callerScope, nofo));

    if (!isPrivileged) {
      const superseded = supersededFederalNames(callerScope, nofoData);
      if (superseded.size > 0) {
        nofoData = nofoData.filter(
          nofo => !((nofo.scope || 'federal') === 'federal' && superseded.has(nofo.name))
        );
      }
    }

    // A live grant stays active while a new version is processed (processing_status set), so the
    // status alone decides; new and held grants are `processing` or `quarantined`.
    const activeNofos = nofoData.filter(nofo => nofo.status === 'active');
    console.log(`Active NOFOs: ${activeNofos.length}, Archived NOFOs: ${nofoData.filter(n => n.status === 'archived').length}, Processing/Quarantined: ${nofoData.filter(n => n.processing_status).length}`);

    return {
      statusCode: 200,
      headers: {
        'Access-Control-Allow-Origin': '*',
      },
      body: JSON.stringify({
        folders: activeNofos.map(nofo => nofo.name),
        nofoData: nofoData,
      }),
    };

  } catch (error) {
    console.error('Error fetching NOFO data:', error);

    return {
      statusCode: 500,
      headers: {
        'Access-Control-Allow-Origin': '*',
      },
      body: JSON.stringify({
        message: 'Failed to retrieve grant data. Internal Server Error.',
        error: error.message,
      }),
    };
  }
};
