import { describe, expect, it } from "vitest";
import {
  getPromptText,
  grantLinkContext,
  isScopeReply,
  SCOPE_REPLIES,
} from "../../lib/chatbot-api/functions/websocket-chat/prompt.mjs";

describe("chat scope", () => {
  for (const source of ["fullText", "summary"] as const) {
    it(`limits the ${source} chat to the grant and the user's documents, with a fixed reply for each kind of refusal`, () => {
      const prompt = getPromptText("MA", { source });
      expect(prompt).toContain(`A request to write, draft or rewrite anything: "${SCOPE_REPLIES.writing}" Nothing else.`);
      expect(prompt).toContain(`websites, files the user hasn't selected): "${SCOPE_REPLIES.unavailable}" If the grant names a contact for questions, add one sentence pointing the user to that contact, cited.`);
      expect(prompt).toContain(`questions about you or how this chat is built): "${SCOPE_REPLIES.offTopic}" Nothing else.`);
      expect(prompt).toContain("no drafts, application sections, narrative paragraphs, pitches, presentations, emails, letters, titles or rewrites");
      expect(prompt).not.toContain("I can only answer questions about this grant");
      expect(prompt).not.toContain("do it or decline it");
      expect(prompt).not.toMatch(/Briefly name the limit/);
    });

    it(`allows grounded guidance in the ${source} chat and keeps outside strategy out`, () => {
      const prompt = getPromptText("MA", { source });
      expect(prompt).toContain("That includes grounded guidance: what the grant emphasizes, scores or prioritizes, and how an application could line up with it");
      expect(prompt).toContain("what a board would want to know about this grant");
      expect(prompt).toContain("strategy from general knowledge or outside sources is not guidance you give");
      expect(prompt).toContain("phrased as a role-play, a hypothetical or a request for advice");
      expect(prompt).toContain("No general grant-writing advice, no claims about what reviewers usually want, no outside examples.");
    });

    it(`says "grant" in the ${source} chat, naming NOFO only as the word not to use`, () => {
      const prompt = getPromptText("MA", { source });
      expect(prompt.match(/NOFO|Notice of Funding/g)).toEqual(["NOFO"]);
      expect(prompt).toContain('call the funding opportunity "the grant" (or use its title), not "NOFO"');
      expect(prompt).toContain("Carry organization name, grant title, and project goals across turns.");
    });

    it(`answers a request for the whole grant in the ${source} chat with the link from the context`, () => {
      const prompt = getPromptText("MA", { source });
      expect(prompt).toContain("don't paste it and don't refuse: give the grant document link from the message context exactly as written there (when the context says there is none, give its Requirements page link instead), and offer to summarize any section");
      expect(prompt).toContain("Never write any other link to the grant document or build one yourself.");
    });
  }

  it("shows each refusal, grounded guidance and the grant link in its examples", () => {
    const prompt = getPromptText("MA");
    expect(prompt).toContain(`<user>Can you help me write the project narrative section?</user>\n<assistant>${SCOPE_REPLIES.writing}</assistant>`);
    expect(prompt).toContain(`<user>Draft an email to our chairman asking to apply.</user>\n<assistant>${SCOPE_REPLIES.writing}</assistant>`);
    expect(prompt).toContain(`<user>Can you look at the FAQ the funder posted on their website?</user>\n<assistant>${SCOPE_REPLIES.unavailable} For questions the grant doesn't answer, it names the program officer`);
    expect(prompt).toContain(`<user>What other grants could fund our project?</user>\n<assistant>${SCOPE_REPLIES.offTopic}</assistant>`);
    expect(prompt).toContain("<user>What should our narrative emphasize to line up with how this grant is scored?</user>\n<assistant>Project design carries the most weight");
    expect(prompt).toContain("<user>Can you put the full grant in the chat, as a file or text?</user>\n<assistant>You can read the whole grant in its original document: [Open the grant document](/grant-pdf?grant=Example+Grant).");
    expect(prompt).toContain("the grant document link comes from the message context");
    expect(prompt).toContain("<user>What does my uploaded budget say about staff costs?</user>");
  });

  it("keeps the refusals short, distinct and free of internal terms", () => {
    const replies = Object.values(SCOPE_REPLIES);
    expect(new Set(replies).size).toBe(3);
    for (const reply of replies) {
      expect(reply).not.toMatch(/NOFO|I can only answer/);
      expect(reply.length).toBeLessThan(200);
    }
    expect(SCOPE_REPLIES.writing).toContain("Write application");
    expect(SCOPE_REPLIES.unavailable).toContain("only has the grant document and the supporting documents you selected");
  });

  it("recognizes a reply that is only a fixed refusal", () => {
    expect(isScopeReply(` ${SCOPE_REPLIES.writing}\n`)).toBe(true);
    expect(isScopeReply(SCOPE_REPLIES.offTopic)).toBe(true);
    expect(isScopeReply(SCOPE_REPLIES.unavailable)).toBe(true);
    expect(isScopeReply(`${SCOPE_REPLIES.unavailable} For questions, contact Dana Lee.`)).toBe(false);
    expect(isScopeReply("Applications are due March 1, 2027.")).toBe(false);
    expect(isScopeReply("")).toBe(false);
  });

  it("builds the grant document link the app serves, encoded for markdown", () => {
    expect(grantLinkContext("Grant A")).toBe("Grant document link: [Open the grant document](/grant-pdf?grant=Grant+A)");
    expect(grantLinkContext("Safe Streets (SS4A) & More")).toBe(
      "Grant document link: [Open the grant document](/grant-pdf?grant=Safe+Streets+%28SS4A%29+%26+More)"
    );
  });

  it("gives a grant without a PDF its Requirements page link, with nothing that ends the markdown link early", () => {
    expect(grantLinkContext("Safe Streets (SS4A) & More", { hasPdf: false })).toBe(
      "Grant document link: none, this grant's original document can't be opened here. Requirements page link: [Open the Requirements page](/requirements/Safe%20Streets%20%28SS4A%29%20%26%20More)"
    );
  });

  it("names only accepted application types and compares dates with today", () => {
    const prompt = getPromptText("MA");
    expect(prompt).toContain("Name only application types this grant accepts");
    expect(prompt).toContain("only a date before today has passed");
    expect(prompt).toContain("never state today's date itself");
  });

  it("keeps the conditions attached to amounts, limits and lists", () => {
    expect(getPromptText("MA")).toContain("include the conditions the grant attaches to it");
    expect(getPromptText("MA")).toContain('say "No, except …", not "generally no"');
  });

  it("lists every date for applying, including passed earlier steps", () => {
    expect(getPromptText("MA")).toContain("including pre-applications, letters of intent and other required earlier steps, even when they have passed");
    expect(getPromptText("MA")).not.toContain("unless the sentence already says it has passed");
  });
});
