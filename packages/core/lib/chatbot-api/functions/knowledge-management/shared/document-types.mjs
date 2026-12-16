import { PutItemCommand } from '@aws-sdk/client-dynamodb';
import { marshall } from '@aws-sdk/util-dynamodb';
import { docSortKey } from '../document-safeguards/document-relevance.mjs';

export function putDocumentType(ddb, table, userId, key, { type, description }) {
  return ddb.send(
    new PutItemCommand({
      TableName: table,
      Item: marshall(
        {
          user_id: userId,
          sk: docSortKey(key),
          document_key: key,
          doc_type: type,
          description: description ?? undefined,
          updated_at: new Date().toISOString(),
        },
        { removeUndefinedValues: true }
      ),
    })
  );
}
