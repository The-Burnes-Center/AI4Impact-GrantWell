/** The chat's Haiku meaning check, faked: `rule` gives each sentence's verdict (all supported by default). */
export function haikuJudge(rule: (sentence: string) => string = () => "supported") {
  return (input: { body?: unknown }) => {
    const prompt = JSON.parse(String(input.body)).messages[0].content.at(-1).text as string;
    const verdicts = [...prompt.matchAll(/<sentence id="(\d+)">\n<text>([^<]*)<\/text>/g)].map((m) => ({
      id: Number(m[1]),
      verdict: rule(m[2]),
      reason: "checked",
    }));
    return {
      body: new TextEncoder().encode(
        JSON.stringify({ content: [{ type: "text", text: JSON.stringify({ verdicts }) }], stop_reason: "end_turn", usage: { input_tokens: 300, output_tokens: 40 } })
      ),
    } as any;
  };
}

/** A Bedrock response stream of these events; throws `failAfter` once they run out. */
export function stream(events: object[], failAfter?: Error) {
  return {
    body: (async function* () {
      for (const e of events) yield { chunk: { bytes: new TextEncoder().encode(JSON.stringify(e)) } };
      if (failAfter) throw failAfter;
    })(),
  } as any;
}

export const text = (t: string) => ({ type: "content_block_delta", delta: { type: "text_delta", text: t } });
export const stop = (reason: string) => ({ type: "message_delta", delta: { stop_reason: reason } });
export const answer = (t: string) => stream([text(t), stop("end_turn")]);
