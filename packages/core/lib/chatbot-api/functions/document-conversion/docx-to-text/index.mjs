/**
 * Converts an uploaded NOFO-File-DOCX to NOFO-File-TXT beside it and deletes the DOCX.
 * The TXT upload starts the processing pipeline.
 */

import { createRequire } from 'module';
const require = createRequire(import.meta.url);
const mammoth = require('mammoth');

import {
  S3Client,
  GetObjectCommand,
  PutObjectCommand,
  DeleteObjectCommand,
} from '@aws-sdk/client-s3';

const s3Client = new S3Client({ region: process.env.AWS_REGION || 'us-east-1' });

export const handler = async (event) => {
  for (const record of event.Records || []) {
    try {
      const s3Event = record.s3 || {};
      const bucket = s3Event.bucket?.name;
      // Decode key — S3 URL-encodes object keys in event notifications
      const docxKey = decodeURIComponent(
        (s3Event.object?.key || '').replace(/\+/g, ' ')
      );

      if (!docxKey.endsWith('NOFO-File-DOCX')) {
        console.log(`Skipping ${docxKey}: not a NOFO-File-DOCX key`);
        continue;
      }

      console.log(`Processing DOCX: ${docxKey}`);

      const response = await s3Client.send(
        new GetObjectCommand({ Bucket: bucket, Key: docxKey })
      );
      const chunks = [];
      for await (const chunk of response.Body) {
        chunks.push(chunk);
      }
      const docxBuffer = Buffer.concat(chunks);
      console.log(`Downloaded DOCX, size: ${docxBuffer.length} bytes`);

      const { value: text, messages } = await mammoth.extractRawText({
        buffer: docxBuffer,
      });
      if (messages && messages.length > 0) {
        console.log('mammoth messages:', JSON.stringify(messages));
      }
      console.log(`Extracted text length: ${text.length} characters`);

      if (!text || text.trim().length === 0) {
        console.warn(`Empty text extracted from ${docxKey} — skipping`);
        continue;
      }

      const txtKey = docxKey.replace('NOFO-File-DOCX', 'NOFO-File-TXT');
      await s3Client.send(
        new PutObjectCommand({
          Bucket: bucket,
          Key: txtKey,
          Body: text,
          ContentType: 'text/plain',
        })
      );
      console.log(`Written TXT: ${txtKey}`);

      await s3Client.send(
        new DeleteObjectCommand({ Bucket: bucket, Key: docxKey })
      );
      console.log(`Deleted DOCX: ${docxKey}`);
    } catch (error) {
      console.error(`Error processing record: ${error.message}`, error);
    }
  }

  return {
    statusCode: 200,
    body: JSON.stringify({ message: 'DOCX to text conversion completed' }),
  };
};
