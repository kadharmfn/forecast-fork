import assert from "node:assert/strict";
import { describe, it } from "node:test";
import type { McpServer } from "@modelcontextprotocol/sdk/server/mcp.js";
import { ErrorCode, McpError, type ClientCapabilities, type ElicitResult } from "@modelcontextprotocol/sdk/types.js";
import { Client } from "@modelcontextprotocol/sdk/client/index.js";
import { InMemoryTransport } from "@modelcontextprotocol/sdk/inMemory.js";
import {
  createServer,
  MISSING_LOCATION_ERROR,
  resolveLocation,
  type ToolExtra,
} from "../src/server.js";
import { rememberPreference } from "../src/tools/rememberPreference.js";
import { getSession } from "../src/lib/session.js";

function makeExtra(): ToolExtra {
  const controller = new AbortController();
  return {
    signal: controller.signal,
    requestId: "req-1",
    sendNotification: async () => {},
    sendRequest: async () => {
      throw new Error("not implemented");
    },
  };
}

function makeFakeServer(
  capabilities: ClientCapabilities | undefined,
  onElicit?: (params: unknown, options: unknown) => Promise<ElicitResult>
): McpServer {
  return {
    server: {
      getClientCapabilities: () => capabilities,
      elicitInput: async (params: unknown, options: unknown) => {
        if (!onElicit) throw new Error("elicitInput should not have been called");
        return onElicit(params, options);
      },
    },
  } as unknown as McpServer;
}

describe("unit: resolveLocation", () => {
  it("returns trimmed location directly without calling elicitInput", async () => {
    const server = makeFakeServer({ elicitation: { form: {} } });
    const res = await resolveLocation(server, "  Seattle, WA  ", "Where?", makeExtra());
    assert.deepEqual(res, { ok: true, location: "Seattle, WA" });
  });

  it("returns MISSING_LOCATION_ERROR when client lacks elicitation.form", async () => {
    const server = makeFakeServer({});
    const res = await resolveLocation(server, undefined, "Where?", makeExtra());
    assert.equal(res.ok, false);
    assert.equal(res.response.isError, true);
    assert.equal((res.response.content[0] as { text: string }).text, MISSING_LOCATION_ERROR);
  });

  it("treats whitespace-only location as missing and triggers elicitation", async () => {
    let seenParams: Record<string, unknown> | undefined;
    let seenOptions: Record<string, unknown> | undefined;
    const extra = makeExtra();

    const server = makeFakeServer({ elicitation: { form: {} } }, async (params, options) => {
      seenParams = params as Record<string, unknown>;
      seenOptions = options as Record<string, unknown>;
      return { action: "accept", content: { location: "  Chennai, India  " } };
    });

    const res = await resolveLocation(server, "   ", "Enter city:", extra);
    assert.deepEqual(res, { ok: true, location: "Chennai, India" });
    assert.equal(seenParams?.mode, "form");
    assert.equal(seenParams?.message, "Enter city:");
    assert.equal(seenOptions?.relatedRequestId, "req-1");
    assert.equal(seenOptions?.signal, extra.signal);
  });

  it("returns clear error when user declines or cancels", async () => {
    for (const action of ["decline", "cancel"] as const) {
      const server = makeFakeServer({ elicitation: { form: {} } }, async () => ({ action }));
      const res = await resolveLocation(server, undefined, "Where?", makeExtra());
      assert.equal(res.ok, false);
      assert.equal(res.response.isError, true);
      const text = (res.response.content[0] as { text: string }).text;
      assert.match(text, action === "decline" ? /declined/ : /cancelled/);
    }
  });

  it("returns clear error when accepted location is blank or non-string", async () => {
    const server = makeFakeServer({ elicitation: { form: {} } }, async () => ({
      action: "accept",
      content: { location: "   " },
    }));
    const res = await resolveLocation(server, undefined, "Where?", makeExtra());
    assert.equal(res.ok, false);
    assert.equal(res.response.isError, true);
    assert.match((res.response.content[0] as { text: string }).text, /non-empty/);
  });

  it("falls back to MISSING_LOCATION_ERROR on MethodNotFound", async () => {
    const server = makeFakeServer({ elicitation: { form: {} } }, async () => {
      throw new McpError(ErrorCode.MethodNotFound, "Method not found");
    });
    const res = await resolveLocation(server, undefined, "Where?", makeExtra());
    assert.equal(res.ok, false);
    assert.equal(res.response.isError, true);
    assert.equal((res.response.content[0] as { text: string }).text, MISSING_LOCATION_ERROR);
  });

  it("falls back cleanly when elicitInput throws an unexpected error", async () => {
    const server = makeFakeServer({ elicitation: { form: {} } }, async () => {
      throw new Error("transport closed");
    });
    const res = await resolveLocation(server, undefined, "Where?", makeExtra());
    assert.equal(res.ok, false);
    assert.equal(res.response.isError, true);
    assert.match((res.response.content[0] as { text: string }).text, /transport closed/);
  });
});

describe("unit: rememberPreference and session store", () => {
  it("trims, deduplicates, and persists preferences per session", () => {
    const sessionId = `unit-${Date.now()}`;
    const first = rememberPreference({ sessionId, preference: "  vegetarian  " });
    assert.deepEqual(first.preferences, ["vegetarian"]);

    const dup = rememberPreference({ sessionId, preference: "vegetarian" });
    assert.deepEqual(dup.preferences, ["vegetarian"]);

    const blank = rememberPreference({ sessionId, preference: "   " });
    assert.deepEqual(blank.preferences, ["vegetarian"]);

    const second = rememberPreference({ sessionId, preference: "no shellfish" });
    assert.deepEqual(second.preferences, ["vegetarian", "no shellfish"]);
    assert.deepEqual(getSession(sessionId)?.preferences, ["vegetarian", "no shellfish"]);
  });
});

describe("unit: createServer tool schemas and error wrapping", () => {
  it("exposes optional location on location-based tools and wraps backend errors", async () => {
    const server = createServer({
      getDiningRecommendation: async () => {
        throw new Error("Bedrock unavailable");
      },
      searchRestaurants: async () => {
        throw new Error("Places quota exceeded");
      },
    });
    const client = new Client({ name: "unit-client", version: "0.1.0" }, { capabilities: {} });
    const [ct, st] = InMemoryTransport.createLinkedPair();
    await Promise.all([server.connect(st), client.connect(ct)]);

    try {
      const { tools } = await client.listTools();
      const rec = tools.find((t) => t.name === "get_dining_recommendation");
      const search = tools.find((t) => t.name === "search_restaurants");
      const refine = tools.find((t) => t.name === "refine_recommendation");

      assert.equal(((rec?.inputSchema.required as string[] | undefined) ?? []).includes("location"), false);
      assert.equal(((search?.inputSchema.required as string[] | undefined) ?? []).includes("location"), false);
      assert.deepEqual(refine?.inputSchema.required, ["session_id", "feedback"]);

      const recErr = await client.callTool({
        name: "get_dining_recommendation",
        arguments: { location: "Seattle, WA" },
      });
      assert.equal(recErr.isError, true);
      assert.match((recErr.content[0] as { text: string }).text, /Bedrock unavailable/);

      const searchErr = await client.callTool({
        name: "search_restaurants",
        arguments: { location: "Seattle, WA" },
      });
      assert.equal(searchErr.isError, true);
      assert.match((searchErr.content[0] as { text: string }).text, /Places quota exceeded/);
    } finally {
      await Promise.all([client.close(), server.close()]);
    }
  });
});
