import assert from "node:assert/strict";
import { spawn, type ChildProcess } from "node:child_process";
import net from "node:net";
import { describe, it } from "node:test";
import { Client } from "@modelcontextprotocol/sdk/client/index.js";
import { StdioClientTransport } from "@modelcontextprotocol/sdk/client/stdio.js";
import { StreamableHTTPClientTransport } from "@modelcontextprotocol/sdk/client/streamableHttp.js";
import { InMemoryTransport } from "@modelcontextprotocol/sdk/inMemory.js";
import { ElicitRequestSchema, type ClientCapabilities } from "@modelcontextprotocol/sdk/types.js";
import { createServer, type ServerDependencies } from "../src/server.js";

function getText(result: Awaited<ReturnType<Client["callTool"]>>): string {
  const content = result.content as Array<{ type: string; text?: string }>;
  return content.map((c) => c.text ?? "").join("\n");
}

async function connectInMemoryPair(capabilities: ClientCapabilities, deps?: ServerDependencies) {
  const server = createServer(deps);
  const client = new Client({ name: "e2e-client", version: "0.1.0" }, { capabilities });
  const [clientTransport, serverTransport] = InMemoryTransport.createLinkedPair();
  await Promise.all([server.connect(serverTransport), client.connect(clientTransport)]);

  return {
    client,
    close: async () => {
      await Promise.all([client.close(), server.close()]);
    },
  };
}

function getFreePort(): Promise<number> {
  return new Promise((resolve, reject) => {
    const srv = net.createServer();
    srv.unref();
    srv.on("error", reject);
    srv.listen(0, "127.0.0.1", () => {
      const addr = srv.address();
      if (!addr || typeof addr === "string") {
        srv.close(() => reject(new Error("Failed to determine free port")));
        return;
      }
      srv.close(() => resolve(addr.port));
    });
  });
}

async function startHttpServer(port: number): Promise<ChildProcess> {
  const child = spawn(process.execPath, ["dist/http.js"], {
    cwd: process.cwd(),
    env: { ...process.env, PORT: String(port) },
    stdio: ["ignore", "pipe", "pipe"],
  });

  await new Promise<void>((resolve, reject) => {
    const timeout = setTimeout(() => {
      reject(new Error("Timed out waiting for dist/http.js to start"));
    }, 8000);

    let stderr = "";
    child.stdout?.on("data", (chunk: Buffer) => {
      if (chunk.toString().includes("listening at")) {
        clearTimeout(timeout);
        resolve();
      }
    });
    child.stderr?.on("data", (chunk: Buffer) => {
      stderr += chunk.toString();
    });
    child.on("exit", (code) => {
      clearTimeout(timeout);
      reject(new Error(`dist/http.js exited early (${code}): ${stderr}`));
    });
  });

  return child;
}

describe("e2e: MCP elicitation and transports", () => {
  it("elicits missing location for get_dining_recommendation and returns full formatted output", async () => {
    let seenLocation: string | undefined;

    const { client, close } = await connectInMemoryPair(
      { elicitation: { form: {} } },
      {
        getDiningRecommendation: async (args) => {
          seenLocation = args.location;
          return {
            location: "Seattle, WA, USA",
            weather: "light rain, 11°C (steady)",
            dishes: ["Pho", "Ramen"],
            reasoning: "Warm broth fits a rainy Seattle evening.",
            sessionId: args.sessionId,
            restaurants: [
              {
                name: "Pho Bac",
                address: "1314 S Jackson St",
                rating: 4.6,
                userRatingsTotal: 900,
                openNow: true,
              },
            ],
          };
        },
      }
    );

    client.setRequestHandler(ElicitRequestSchema, async (req) => {
      assert.equal(req.params.mode, "form");
      assert.deepEqual(req.params.requestedSchema.required, ["location"]);
      return { action: "accept", content: { location: "  Seattle, WA  " } };
    });

    try {
      const result = await client.callTool({
        name: "get_dining_recommendation",
        arguments: { context: "something warm", include_restaurants: true, session_id: "s-1" },
      });

      assert.equal(result.isError, undefined);
      assert.equal(seenLocation, "Seattle, WA");
      const text = getText(result);
      assert.match(text, /Warm broth fits a rainy Seattle evening/);
      assert.match(text, /Pho Bac/);
      assert.match(text, /\[session_id: s-1/);
    } finally {
      await close();
    }
  });

  it("supports legacy empty elicitation capability object", async () => {
    let seenLocation: string | undefined;

    const { client, close } = await connectInMemoryPair(
      { elicitation: {} },
      {
        getDiningRecommendation: async (args) => {
          seenLocation = args.location;
          return {
            location: "Chennai, India",
            weather: "humid, 31°C (steady)",
            dishes: ["Curd rice"],
            reasoning: "Cooling and light for warm weather.",
          };
        },
      }
    );

    client.setRequestHandler(ElicitRequestSchema, async () => ({
      action: "accept",
      content: { location: "Chennai, India" },
    }));

    try {
      const result = await client.callTool({
        name: "get_dining_recommendation",
        arguments: {},
      });
      assert.equal(result.isError, undefined);
      assert.equal(seenLocation, "Chennai, India");
    } finally {
      await close();
    }
  });

  it("elicits missing location for search_restaurants", async () => {
    let seenLocation: string | undefined;

    const { client, close } = await connectInMemoryPair(
      { elicitation: { form: {} } },
      {
        searchRestaurants: async (args) => {
          seenLocation = args.location;
          return {
            location: "Tokyo, Japan",
            restaurants: [
              {
                name: "Ichiran Shibuya",
                address: "1-22-7 Jinnan",
                rating: 4.5,
                userRatingsTotal: 1200,
                openNow: true,
              },
            ],
          };
        },
      }
    );

    client.setRequestHandler(ElicitRequestSchema, async () => ({
      action: "accept",
      content: { location: "Tokyo, Japan" },
    }));

    try {
      const result = await client.callTool({
        name: "search_restaurants",
        arguments: { keyword: "ramen" },
      });
      assert.equal(result.isError, undefined);
      assert.equal(seenLocation, "Tokyo, Japan");
      assert.match(getText(result), /Ichiran Shibuya/);
    } finally {
      await close();
    }
  });

  it("skips elicitation when location is already supplied", async () => {
    let elicited = false;

    const { client, close } = await connectInMemoryPair(
      { elicitation: { form: {} } },
      {
        getDiningRecommendation: async (args) => ({
          location: args.location,
          weather: "clear, 20°C",
          dishes: ["Tacos"],
          reasoning: "Great taco weather.",
        }),
      }
    );

    client.setRequestHandler(ElicitRequestSchema, async () => {
      elicited = true;
      return { action: "accept", content: { location: "Austin, TX" } };
    });

    try {
      const result = await client.callTool({
        name: "get_dining_recommendation",
        arguments: { location: "Portland, OR" },
      });
      assert.equal(elicited, false);
      assert.equal(result.isError, undefined);
      assert.match(getText(result), /Portland, OR/);
    } finally {
      await close();
    }
  });

  it("runs compiled stdio server (dist/index.js) for both elicitation-capable and fallback clients", async () => {
    // 1. Client without elicitation receives clear missing-location error
    const fallbackTransport = new StdioClientTransport({
      command: process.execPath,
      args: ["dist/index.js"],
      cwd: process.cwd(),
    });
    const fallbackClient = new Client(
      { name: "stdio-fallback", version: "0.1.0" },
      { capabilities: {} }
    );
    await fallbackClient.connect(fallbackTransport);
    try {
      const { tools } = await fallbackClient.listTools();
      assert.equal(tools.length, 4);

      const recErr = await fallbackClient.callTool({
        name: "get_dining_recommendation",
        arguments: {},
      });
      assert.equal(recErr.isError, true);
      assert.match(getText(recErr), /Missing required "location" parameter/);

      const pref = await fallbackClient.callTool({
        name: "remember_preference",
        arguments: { session_id: "stdio-1", preference: "vegan" },
      });
      assert.equal(pref.isError, undefined);
      assert.match(getText(pref), /vegan/);
    } finally {
      await fallbackClient.close();
    }

    // 2. Client with elicitation receives elicitation/create for both location tools
    const elicitTransport = new StdioClientTransport({
      command: process.execPath,
      args: ["dist/index.js"],
      cwd: process.cwd(),
    });
    const elicitClient = new Client(
      { name: "stdio-elicit", version: "0.1.0" },
      { capabilities: { elicitation: { form: {} } } }
    );

    const seenMessages: string[] = [];
    elicitClient.setRequestHandler(ElicitRequestSchema, async (req) => {
      seenMessages.push(req.params.message);
      return { action: seenMessages.length === 1 ? "decline" : "cancel" };
    });

    await elicitClient.connect(elicitTransport);
    try {
      const recRes = await elicitClient.callTool({
        name: "get_dining_recommendation",
        arguments: {},
      });
      assert.equal(recRes.isError, true);
      assert.match(getText(recRes), /declined/);

      const searchRes = await elicitClient.callTool({
        name: "search_restaurants",
        arguments: {},
      });
      assert.equal(searchRes.isError, true);
      assert.match(getText(searchRes), /cancelled/);

      assert.equal(seenMessages.length, 2);
    } finally {
      await elicitClient.close();
    }
  });

  it("runs compiled Streamable HTTP server (dist/http.js) over /mcp and REST endpoints", async () => {
    const port = await getFreePort();
    const child = await startHttpServer(port);
    const mcpUrl = new URL(`http://127.0.0.1:${port}/mcp`);

    const transport = new StreamableHTTPClientTransport(mcpUrl);
    const client = new Client({ name: "http-e2e-client", version: "0.1.0" }, { capabilities: {} });

    try {
      await client.connect(transport);
      const { tools } = await client.listTools();
      const recTool = tools.find((t) => t.name === "get_dining_recommendation");
      assert.ok(recTool);
      assert.equal(((recTool.inputSchema.required as string[] | undefined) ?? []).includes("location"), false);

      // Stateless HTTP server falls back cleanly when location is missing
      const res = await client.callTool({
        name: "get_dining_recommendation",
        arguments: {},
      });
      assert.equal(res.isError, true);
      assert.match(getText(res), /Missing required "location" parameter/);

      // REST endpoint validation still enforces required fields
      const apiRes = await fetch(`http://127.0.0.1:${port}/api/recommend`, {
        method: "POST",
        headers: { "content-type": "application/json" },
        body: JSON.stringify({}),
      });
      assert.equal(apiRes.status, 400);
      const body = (await apiRes.json()) as { error?: string };
      assert.equal(body.error, "location is required");
    } finally {
      await client.close();
      child.kill("SIGTERM");
    }
  });
});
