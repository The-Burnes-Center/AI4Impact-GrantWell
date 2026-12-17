import { Readable } from "node:stream";
import { GetObjectCommand, PutObjectCommand } from "@aws-sdk/client-s3";

export const body = (text: string) => ({ Body: Readable.from([Buffer.from(text)]) }) as any;
export const missing = () => Object.assign(new Error("missing"), { name: "NoSuchKey", $metadata: { httpStatusCode: 404 } });

/** Serves `objects` from the artifacts bucket, read at call time; anything else is missing. */
export function serveArtifacts(s3: any, objects: Record<string, string>) {
  s3.on(GetObjectCommand).callsFake((input: { Bucket?: string; Key?: string }) => {
    const text = objects[input.Key!];
    if (text === undefined || input.Bucket !== "grant-artifacts") throw missing();
    return body(text);
  });
}

export const modelReply = (content: object[], stop = "end_turn") => ({
  body: new TextEncoder().encode(JSON.stringify({ stop_reason: stop, content })) as any,
});

/** A citation of `text` at its place in `raw`. */
export const charCiteIn = (raw: string) => (text: string) => ({
  type: "char_location",
  cited_text: text,
  document_index: 0,
  start_char_index: raw.indexOf(text),
  end_char_index: raw.indexOf(text) + text.length,
});

export const putsOf = (s3: any) => s3.commandCalls(PutObjectCommand).map((c: any) => c.args[0].input);
