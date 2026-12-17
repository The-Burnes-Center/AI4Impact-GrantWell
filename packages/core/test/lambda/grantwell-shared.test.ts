import { createHmac } from "node:crypto";
import { mockClient } from "aws-sdk-client-mock";
import { CognitoIdentityProviderClient, ListUsersCommand } from "@aws-sdk/client-cognito-identity-provider";
import { DynamoDBClient, GetItemCommand, UpdateItemCommand } from "@aws-sdk/client-dynamodb";
import { marshall } from "@aws-sdk/util-dynamodb";
import { beforeAll, beforeEach, describe, expect, it, vi } from "vitest";

let shared: any;
beforeAll(async () => {
  vi.stubEnv("SUPPORTED_STATES", JSON.stringify([{ code: "MA", name: "Massachusetts" }, { code: "RI", name: "Rhode Island" }]));
  vi.stubEnv("US_STATES", JSON.stringify([{ code: "MA", name: "Massachusetts" }, { code: "RI", name: "Rhode Island" }, { code: "TX", name: "Texas" }]));
  vi.resetModules();
  shared = await import("grantwell-shared");
});

const http = (claims: Record<string, unknown>) => ({ requestContext: { authorizer: { jwt: { claims } } } });
const roles = (...r: string[]) => JSON.stringify(r);

describe("requireAdmin", () => {
  it("lets a state's Admin, a Developer and a Moderator through", () => {
    for (const role of ["Admin", "Developer", "Moderator"]) {
      expect(shared.requireAdmin(http({ "custom:role": roles("User", role), "custom:state": "MA" })), role).toBeNull();
    }
  });

  it("answers 403 for an Admin with no state or an unknown one", () => {
    for (const state of [undefined, "", "TX", "Massachusetts"]) {
      expect(shared.requireAdmin(http({ "custom:role": roles("Admin"), "custom:state": state }))?.statusCode, String(state)).toBe(403);
    }
  });

  it("answers 403 for a user, a missing claim or an unparseable claim", () => {
    for (const claim of [roles("User"), undefined, "Admin", "not json"]) {
      const res = shared.requireAdmin(http({ "custom:role": claim }));
      expect(res?.statusCode, String(claim)).toBe(403);
      expect(JSON.parse(res.body)).toEqual({ message: "Forbidden: Admin role required" });
    }
  });

  it("passes scheduled invocations, which carry no requestContext", () => {
    expect(shared.requireAdmin({ source: "aws.events" })).toBeNull();
  });
});

describe("parseRoles", () => {
  it("reads a JSON list, takes a bare claim as one role, and drops anything else", () => {
    expect(shared.parseRoles(roles("Admin", "User"))).toEqual(["Admin", "User"]);
    expect(shared.parseRoles(["Admin", 3, null])).toEqual(["Admin"]);
    expect(shared.parseRoles("Admin")).toEqual(["Admin"]);
    for (const raw of [undefined, null, "", "  ", '{"role":"Admin"}', "42", 42]) {
      expect(shared.parseRoles(raw), String(raw)).toEqual([]);
    }
  });
});

describe("resolveCallerScope", () => {
  it("makes an Admin with a supported state a state admin", () => {
    expect(shared.resolveCallerScope(http({ "custom:role": roles("Admin"), "custom:state": " ma " }))).toEqual({
      role: "stateAdmin",
      state: "MA",
    });
  });

  it("never treats an unsupported state as a scope", () => {
    expect(shared.resolveCallerScope(http({ "custom:role": roles("User"), "custom:state": "TX" }))).toEqual({
      role: "user",
      state: "",
    });
  });

  it("gives a Moderator every state, even with a state claim", () => {
    expect(shared.resolveCallerScope(http({ "custom:role": roles("Moderator"), "custom:state": "MA" }))).toEqual({
      role: "moderator",
      state: "",
    });
  });

  it("gives an Admin with no state, or an unknown one, no authority", () => {
    for (const state of [undefined, "", "TX"]) {
      expect(shared.resolveCallerScope(http({ "custom:role": roles("Admin"), "custom:state": state }))).toEqual({ role: "user", state: "" });
    }
  });
});

describe("assertCanEditGrant", () => {
  const stateAdmin = { role: "stateAdmin", state: "MA" };

  it("lets a state admin change only their own state's grants", () => {
    expect(() => shared.assertCanEditGrant(stateAdmin, "state", "MA")).not.toThrow();
    expect(() => shared.assertCanEditGrant(stateAdmin, "state", "RI")).toThrow(/own state/);
    expect(() => shared.assertCanEditGrant(stateAdmin, "federal", null)).toThrow("State admins can't change federal grants.");
  });

  it("names the action it was asked about", () => {
    expect(() => shared.assertCanEditGrant(stateAdmin, "federal", null, "upload")).toThrow("State admins can't upload federal grants.");
    expect(() => shared.assertCanEditGrant(stateAdmin, "state", "RI", "upload")).toThrow("State admins can only upload grants for their own state.");
  });

  it("denies users with a 403", () => {
    try {
      shared.assertCanEditGrant({ role: "user", state: "" }, "federal", null);
      expect.unreachable("user");
    } catch (err: any) {
      expect(err.statusCode).toBe(403);
      expect(err.message).toBe("Not authorized to change grants.");
    }
  });
});

describe("grantEditDenial", () => {
  const ddb = mockClient(DynamoDBClient);
  const stateAdmin = http({ "custom:role": roles("Admin"), "custom:state": "MA" });

  beforeEach(() => ddb.reset());

  it("allows a state admin on their state's grant, read from the metadata table", async () => {
    ddb.on(GetItemCommand, { TableName: "nofos", Key: marshall({ nofo_name: "Ma Grant" }) }).resolves({
      Item: marshall({ nofo_name: "Ma Grant", scope: "state", state: "MA" }),
    });
    await expect(shared.grantEditDenial(stateAdmin, "nofos", "Ma Grant")).resolves.toBeNull();
  });

  it("fails closed for a state admin when the grant's scope can't be read", async () => {
    ddb.on(GetItemCommand).rejects(Object.assign(new Error("throttled"), { name: "ThrottlingException" }));
    vi.spyOn(console, "warn").mockImplementation(() => {});
    const res = await shared.grantEditDenial(stateAdmin, "nofos", "Ma Grant");
    expect(res.statusCode).toBe(403);
    expect(JSON.parse(res.body).message).toBe("This grant's state can't be confirmed, so state admins can't change it.");
  });

  it("fails closed for a state admin when there is no table to read", async () => {
    expect((await shared.grantEditDenial(stateAdmin, undefined, "New", { allowMissingRow: true }))?.statusCode).toBe(403);
    expect(ddb.calls()).toHaveLength(0);
  });

  it("lets the create path through on a missing row only when asked", async () => {
    ddb.on(GetItemCommand).resolves({});
    expect((await shared.grantEditDenial(stateAdmin, "nofos", "New"))?.statusCode).toBe(403);
    await expect(
      shared.grantEditDenial(stateAdmin, "nofos", "New", { allowMissingRow: true })
    ).resolves.toBeNull();
  });

  it("still denies a state admin an existing row with no scope, or an unreadable one, on the create path", async () => {
    ddb.on(GetItemCommand).resolves({ Item: marshall({ nofo_name: "Old" }) });
    const opts = { allowMissingRow: true };
    expect((await shared.grantEditDenial(stateAdmin, "nofos", "Old", opts))?.statusCode).toBe(403);
    ddb.on(GetItemCommand).rejects(new Error("throttled"));
    vi.spyOn(console, "warn").mockImplementation(() => {});
    expect((await shared.grantEditDenial(stateAdmin, "nofos", "Old", opts))?.statusCode).toBe(403);
  });
});

describe("readGrantScope", () => {
  const ddb = mockClient(DynamoDBClient);
  beforeEach(() => ddb.reset());

  it("tells a missing row from an unreadable one", async () => {
    ddb.on(GetItemCommand).resolves({});
    expect(await shared.readGrantScope("nofos", "New")).toMatchObject({ scope: null, resolved: true, exists: false });
    expect(await shared.readGrantRow("nofos", "New")).toBeNull();
    ddb.on(GetItemCommand).rejects(new Error("throttled"));
    vi.spyOn(console, "warn").mockImplementation(() => {});
    expect(await shared.readGrantScope("nofos", "New")).toMatchObject({ resolved: false });
    expect(await shared.readGrantScope("", "New")).toMatchObject({ resolved: false });
  });

  it("reads scope, state and status, and readGrantRow gives the same row", async () => {
    ddb.on(GetItemCommand).resolves({ Item: marshall({ nofo_name: "G", scope: "state", state: "MA", status: "active" }) });
    expect(await shared.readGrantScope("nofos", "G")).toEqual({ scope: "state", state: "MA", status: "active", resolved: true, exists: true });
    expect(await shared.readGrantRow("nofos", "G")).toEqual({ scope: "state", state: "MA", status: "active" });
  });
});

describe("grantAccessDeniedBody", () => {
  it("offers the same home link as every other access page", () => {
    expect(shared.grantAccessDeniedBody({ role: "user", state: "MA" }, { scope: "state", state: "RI" }).cta).toEqual({ label: "Go to home", target: "/home" });
  });
});

describe("brandEnv", () => {
  it("reads BRAND_* first and falls back to the DIGEST_* names", () => {
    expect(shared.brandEnv({ BRAND_APP_NAME: "New", DIGEST_APP_NAME: "Old", DIGEST_BRAND_COLOR: "#123456", DIGEST_LOGO_URL: "https://l", BRAND_LOGO_WIDTH: "90" })).toEqual({
      appName: "New",
      brandColor: "#123456",
      logoUrl: "https://l",
      logoWidth: "90",
    });
    expect(shared.brandEnv({})).toEqual({ appName: "", brandColor: "", logoUrl: "", logoWidth: "" });
  });
});

describe("listCognitoUsers", () => {
  const cognito = mockClient(CognitoIdentityProviderClient);
  const pool = Array.from({ length: 5 }, (_, i) => ({ Username: `u${i}` }));
  beforeEach(() => {
    cognito.reset();
    cognito.on(ListUsersCommand).callsFake((input) => {
      const start = Number(input.PaginationToken ?? 0);
      return { Users: pool.slice(start, start + 2), PaginationToken: start + 2 < pool.length ? String(start + 2) : undefined };
    });
  });

  it("reads every page, passing the filter on each", async () => {
    const res = await shared.listCognitoUsers(new CognitoIdentityProviderClient({}), "pool", { filter: 'email ^= "a"' });
    expect(res).toMatchObject({ pages: 3, truncated: false });
    expect(res.users.map((u: any) => u.Username)).toEqual(["u0", "u1", "u2", "u3", "u4"]);
    expect(cognito.commandCalls(ListUsersCommand).map((c) => c.args[0].input)).toEqual([
      { UserPoolId: "pool", Limit: 60, Filter: 'email ^= "a"' },
      { UserPoolId: "pool", Limit: 60, Filter: 'email ^= "a"', PaginationToken: "2" },
      { UserPoolId: "pool", Limit: 60, Filter: 'email ^= "a"', PaginationToken: "4" },
    ]);
  });

  it("stops at the page cap or when told to, and says users were left", async () => {
    const client = new CognitoIdentityProviderClient({});
    expect(await shared.listCognitoUsers(client, "pool", { maxPages: 2 })).toMatchObject({ pages: 2, truncated: true });
    expect(await shared.listCognitoUsers(client, "pool", { stopWhen: () => true })).toMatchObject({ pages: 1, truncated: true });
  });
});

describe("daily usage", () => {
  const ddb = mockClient(DynamoDBClient);
  beforeEach(() => ddb.reset());

  it("counts a use under the cap and returns the row's key, or false at the cap", async () => {
    ddb.on(UpdateItemCommand).resolves({});
    const key = await shared.takeDailyUsage(new DynamoDBClient({}), "usage", "user-1", "applications", 3);
    expect(key).toMatch(/^user-1#\d{4}-\d{2}-\d{2}$/);
    const input = ddb.commandCalls(UpdateItemCommand)[0].args[0].input;
    expect(input).toMatchObject({
      Key: { pk: { S: key } },
      ConditionExpression: "attribute_not_exists(#count) OR #count < :cap",
      ExpressionAttributeNames: { "#count": "applications", "#ttl": "ttl" },
    });
    expect(input.ExpressionAttributeValues[":cap"]).toEqual({ N: "3" });
    ddb.on(UpdateItemCommand).rejects(Object.assign(new Error("cap"), { name: "ConditionalCheckFailedException" }));
    expect(await shared.takeDailyUsage(new DynamoDBClient({}), "usage", "user-1", "applications", 3)).toBe(false);
  });

  it("gives a use back, quietly at zero, and throws anything else", async () => {
    const client = new DynamoDBClient({});
    ddb.on(UpdateItemCommand).rejects(Object.assign(new Error("zero"), { name: "ConditionalCheckFailedException" }));
    await expect(shared.giveBackDailyUsage(client, "usage", "user-1#2026-12-16", "chat_messages")).resolves.toBeUndefined();
    ddb.on(UpdateItemCommand).rejects(Object.assign(new Error("down"), { name: "InternalServerError" }));
    await expect(shared.giveBackDailyUsage(client, "usage", "user-1#2026-12-16", "chat_messages")).rejects.toThrow("down");
  });
});

describe("accountStateProblem", () => {
  it("needs a US state for a user, one of this deployment's for an admin, none for a moderator", () => {
    const problem = (r: string[], state?: string) => shared.accountStateProblem(r, state);
    expect(problem([], "TX")).toBeNull();
    expect(problem(["User"], "ri")).toBeNull();
    expect(problem([], undefined)).toBe("Choose a state for this user.");
    expect(problem(["User"], "Massachusetts")).toBe("Choose a state for this user.");
    expect(problem(["Admin"], "MA")).toBeNull();
    expect(problem(["Admin"], "TX")).toBe("Choose a state for an admin.");
    expect(problem(["Admin"], "")).toBe("Choose a state for an admin.");
    expect(problem(["Moderator"], "")).toBeNull();
    expect(problem(["Moderator", "PlatformAdmin"], undefined)).toBeNull();
    expect(problem(["Moderator"], "MA")).toBe("Moderators can't have a state.");
    expect(problem(["Developer"], "")).toBeNull();
    expect(problem(["Developer"], "TX")).toBeNull();
    expect(problem(["Developer"], "Texas")).toBe("Choose a state for this user.");
  });
});

describe("US states", () => {
  it("names any US state, and gives no scope for one this deployment doesn't serve", () => {
    expect(shared.usStateCode(" tx ")).toBe("TX");
    expect(shared.usStateCode("Texas")).toBe("");
    expect(shared.stateNameFromCode("TX")).toBe("Texas");
    expect(shared.effectiveStateCode("TX")).toBe("");
    expect(shared.resolveCallerScope(http({ "custom:role": roles("User"), "custom:state": "TX" }))).toEqual({ role: "user", state: "" });
  });
});

describe("single-state deployment", () => {
  const ddb = mockClient(DynamoDBClient);
  let single: any;
  beforeAll(async () => {
    vi.stubEnv("SINGLE_STATE", "MA");
    vi.resetModules();
    single = await import("grantwell-shared");
    vi.unstubAllEnvs();
  });
  beforeEach(() => ddb.reset());

  it("lets the state's admin edit every grant, federal and unscoped ones included", async () => {
    const maAdmin = { role: "stateAdmin", state: "MA" };
    expect(single.canEditAnyGrant(maAdmin)).toBe(true);
    expect(() => single.assertCanEditGrant(maAdmin, "federal", null)).not.toThrow();
    ddb.on(GetItemCommand).resolves({ Item: marshall({ nofo_name: "Old Grant" }) });
    const event = http({ "custom:role": roles("Admin"), "custom:state": "MA" });
    await expect(single.grantEditDenial(event, "nofos", "Old Grant")).resolves.toBeNull();
  });

  it("still denies users, and changes nothing on a multi-state deployment", () => {
    expect(single.canEditAnyGrant({ role: "user", state: "MA" })).toBe(false);
    expect(shared.canEditAnyGrant({ role: "stateAdmin", state: "MA" })).toBe(false);
  });

  it("needs no stored state, and allows no moderator", () => {
    expect(single.accountStateProblem([], "")).toBeNull();
    expect(single.accountStateProblem(["Admin"], undefined)).toBeNull();
    expect(single.accountStateProblem(["Moderator"], "")).toBe("Moderator isn't available on a single-state deployment.");
  });

  it("puts everyone in the state, whatever their stored state says", () => {
    for (const stored of [undefined, "", "Massachusetts", "RI"]) expect(single.effectiveStateCode(stored)).toBe("MA");
    expect(single.resolveCallerScope(http({ "custom:role": roles("Admin") }))).toEqual({ role: "stateAdmin", state: "MA" });
    expect(single.resolveCallerScope(http({ "custom:role": roles("User") }))).toEqual({ role: "user", state: "MA" });
    expect(shared.effectiveStateCode("Massachusetts")).toBe("");
  });
});

describe("getAuthenticatedUserId", () => {
  it("reads the sub from either authorizer shape, else null", () => {
    expect(shared.getAuthenticatedUserId(http({ sub: "u1" }))).toBe("u1");
    expect(shared.getAuthenticatedUserId({ requestContext: { authorizer: { claims: { sub: "u2" } } } })).toBe("u2");
    expect(shared.getAuthenticatedUserId({ body: JSON.stringify({ sub: "spoofed" }) })).toBeNull();
  });
});

describe("unsubscribe tokens", () => {
  const SECRET = "s3cret";
  const now = () => Math.floor(Date.now() / 1000);

  it("round-trips a fresh token", () => {
    expect(shared.verifyUnsubscribeToken(shared.makeUnsubscribeToken("user-1", SECRET), SECRET)).toBe("user-1");
  });

  it("rejects a token signed with another secret or for another user", () => {
    const token = shared.makeUnsubscribeToken("user-1", SECRET);
    expect(shared.verifyUnsubscribeToken(token, "other")).toBeNull();
    const [, ts, sig] = token.split(".");
    const forged = `${Buffer.from("user-2").toString("base64url")}.${ts}.${sig}`;
    expect(shared.verifyUnsubscribeToken(forged, SECRET)).toBeNull();
  });

  it("expires after 90 days and refuses one dated more than a day ahead", () => {
    const day = 86400;
    expect(shared.verifyUnsubscribeToken(shared.makeUnsubscribeToken("u", SECRET, now() - 89 * day), SECRET)).toBe("u");
    expect(shared.verifyUnsubscribeToken(shared.makeUnsubscribeToken("u", SECRET, now() - 91 * day), SECRET)).toBeNull();
    expect(shared.verifyUnsubscribeToken(shared.makeUnsubscribeToken("u", SECRET, now() + 2 * day), SECRET)).toBeNull();
  });

  it("still honours the two-part links already sitting in delivered mail", () => {
    const legacySig = createHmac("sha256", SECRET).update("user-1").digest("base64url");
    expect(shared.verifyUnsubscribeToken(`${Buffer.from("user-1").toString("base64url")}.${legacySig}`, SECRET)).toBe(
      "user-1"
    );
  });

  it("makes no token at all without a secret", () => {
    expect(shared.makeUnsubscribeToken("u", "")).toBe("");
    expect(shared.verifyUnsubscribeToken("a.b.c", "")).toBeNull();
  });
});

describe("sanitizeContentHtml", () => {
  it("drops scripts, iframes, event handlers and unknown tags but keeps formatting", () => {
    const dirty =
      '<p onclick="steal()">Hi <strong>there</strong></p><script>alert(1)</script>' +
      '<iframe src="https://evil"></iframe><img src=x onerror=alert(1)><a href="javascript:x">link</a><!-- c -->';
    expect(shared.sanitizeContentHtml(dirty)).toBe("<p>Hi <strong>there</strong></p>link");
  });

  it("returns an empty string for null input", () => {
    expect(shared.sanitizeContentHtml(null)).toBe("");
  });
});

describe("markdownToContentHtml", () => {
  it("nests the editor's ### and #### headings under the section's h2, and keeps older levels at h3", () => {
    expect(shared.markdownToContentHtml("### Goal\n\nText.\n\n#### Measures")).toBe(
      "<h3>Goal</h3><p>Text.</p><h4>Measures</h4>"
    );
    expect(shared.markdownToContentHtml("# Top\n\n## Second")).toBe("<h3>Top</h3><h3>Second</h3>");
  });

  it("converts the editor's lists, links and tables", () => {
    const html = shared.markdownToContentHtml(
      [
        "- one",
        "- two with [plan](https://example.org/plan)",
        "",
        "1. first",
        "2. second",
        "",
        "| Item  | Cost      |",
        "| ----- | --------- |",
        "| Boats | **$4,000** |",
      ].join("\n")
    );
    expect(html).toBe(
      '<ul><li>one</li><li>two with <a href="https://example.org/plan">plan</a></li></ul>' +
        "<ol><li>first</li><li>second</li></ol>" +
        "<table><thead><tr><th>Item</th><th>Cost</th></tr></thead>" +
        "<tbody><tr><td>Boats</td><td><strong>$4,000</strong></td></tr></tbody></table>"
    );
  });
});

describe("markdownToContentHtml exports", () => {
  it("makes http(s) and mailto links real links and leaves other targets as their text", () => {
    expect(
      shared.markdownToContentHtml(
        "See [the plan](https://example.org/a_b_c?x=1&y=2), [mail](mailto:a@b.org), [bad](javascript:x) and [rel](/local)."
      )
    ).toBe(
      '<p>See <a href="https://example.org/a_b_c?x=1&amp;y=2">the plan</a>, <a href="mailto:a@b.org">mail</a>, bad and rel.</p>'
    );
    expect(shared.markdownToContentHtml("[**Bold** link](https://example.org)")).toBe(
      '<p><a href="https://example.org"><strong>Bold</strong> link</a></p>'
    );
  });

  it("keeps nested lists nested, whatever their kind and indent", () => {
    expect(
      shared.markdownToContentHtml(
        ["- one", "  - inner a", "  - inner b", "    1. deep", "- two", "", "1. first", "   - sub", "2. second"].join("\n")
      )
    ).toBe(
      "<ul><li>one<ul><li>inner a</li><li>inner b<ol><li>deep</li></ol></li></ul></li><li>two</li></ul>" +
        "<ol><li>first<ul><li>sub</li></ul></li><li>second</li></ol>"
    );
  });

  it("keeps a continuation line in its item and still ends the list at a blank line", () => {
    expect(shared.markdownToContentHtml("- item\n  more text\n\nAfter")).toBe("<ul><li>item more text</li></ul><p>After</p>");
  });

  it("does not split a table cell at an escaped pipe", () => {
    expect(shared.markdownToContentHtml("| A | B |\n| --- | --- |\n| x \\| y | z \\| |")).toBe(
      "<table><thead><tr><th>A</th><th>B</th></tr></thead><tbody><tr><td>x | y</td><td>z |</td></tr></tbody></table>"
    );
  });
});

describe("sanitizeContentHtml links", () => {
  it("keeps <a> only for the exporters, with only an http(s) or mailto href", () => {
    const html =
      '<a href="https://example.org/?a=1&amp;b=2" target="_blank" onclick="x()">ok</a>' +
      "<a href='mailto:a@b.org'>mail</a><a href=\"javascript:alert(1)\">js</a><a href=\" jav&#x61;script:x\">enc</a><a>bare</a>";
    expect(shared.sanitizeContentHtml(html, { links: true })).toBe(
      '<a href="https://example.org/?a=1&amp;b=2">ok</a><a href="mailto:a@b.org">mail</a><a>js</a><a>enc</a><a>bare</a>'
    );
    expect(shared.sanitizeContentHtml(html)).toBe("okmailjsencbare");
  });
});
