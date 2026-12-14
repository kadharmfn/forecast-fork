import { McpServer } from "@modelcontextprotocol/sdk/server/mcp.js";
import type { RequestHandlerExtra } from "@modelcontextprotocol/sdk/shared/protocol.js";
import {
  ErrorCode,
  McpError,
  type CallToolResult,
  type ServerNotification,
  type ServerRequest,
} from "@modelcontextprotocol/sdk/types.js";
import { z } from "zod";
import { getDiningRecommendation } from "./tools/getDiningRecommendation.js";
import { searchRestaurants } from "./tools/searchRestaurants.js";
import { refineRecommendation } from "./tools/refineRecommendation.js";
import { rememberPreference } from "./tools/rememberPreference.js";
import type { RestaurantResult } from "./lib/places.js";

export interface ServerDependencies {
  getDiningRecommendation?: typeof getDiningRecommendation;
  searchRestaurants?: typeof searchRestaurants;
}

export type ToolExtra = RequestHandlerExtra<ServerRequest, ServerNotification>;

export type ResolveLocationResult =
  | { ok: true; location: string }
  | { ok: false; response: CallToolResult };

export const MISSING_LOCATION_ERROR =
  'Missing required "location" parameter. Please provide a city, address, or place name (e.g. "Seattle, WA" or "Chennai, India").';

function toolError(text: string): CallToolResult {
  return {
    isError: true,
    content: [{ type: "text", text }],
  };
}

/**
 * Resolves `location` from tool args, or asks the MCP client via form elicitation
 * when missing. Falls back to a clear error if the client does not support
 * elicitation or the user declines/cancels.
 */
export async function resolveLocation(
  server: McpServer,
  location: string | undefined,
  promptMessage: string,
  extra: ToolExtra
): Promise<ResolveLocationResult> {
  const trimmed = location?.trim();
  if (trimmed) {
    return { ok: true, location: trimmed };
  }

  const supportsFormElicitation = Boolean(server.server.getClientCapabilities()?.elicitation?.form);
  if (!supportsFormElicitation) {
    return { ok: false, response: toolError(MISSING_LOCATION_ERROR) };
  }

  try {
    const result = await server.server.elicitInput(
      {
        mode: "form",
        message: promptMessage,
        requestedSchema: {
          type: "object",
          properties: {
            location: {
              type: "string",
              title: "Location",
              description: 'City, address, or place name (e.g. "Seattle, WA" or "Chennai, India").',
              minLength: 1,
            },
          },
          required: ["location"],
        },
      },
      { relatedRequestId: extra.requestId, signal: extra.signal }
    );

    if (result.action !== "accept") {
      const reason = result.action === "decline" ? "declined" : "cancelled";
      return {
        ok: false,
        response: toolError(
          `Missing required "location" parameter (location prompt was ${reason}). Please provide a location to continue.`
        ),
      };
    }

    const elicited =
      typeof result.content?.location === "string" ? result.content.location.trim() : "";
    if (!elicited) {
      return {
        ok: false,
        response: toolError(
          'Missing required "location" parameter. Please provide a non-empty city, address, or place name.'
        ),
      };
    }

    return { ok: true, location: elicited };
  } catch (error) {
    if (error instanceof McpError && error.code === ErrorCode.MethodNotFound) {
      return { ok: false, response: toolError(MISSING_LOCATION_ERROR) };
    }
    const detail = error instanceof Error ? error.message : String(error);
    return {
      ok: false,
      response: toolError(
        `Missing required "location" parameter and could not prompt the client for it (${detail}). Please provide a location.`
      ),
    };
  }
}

function formatRestaurants(restaurants: RestaurantResult[]): string {
  if (restaurants.length === 0) return "No restaurants found nearby.";
  return restaurants
    .map((r) => {
      const rating = r.rating ? ` — ${r.rating}★ (${r.userRatingsTotal ?? 0} reviews)` : "";
      const open = r.openNow === true ? " — open now" : r.openNow === false ? " — closed now" : "";
      return `${r.name}${rating}${open}\n  ${r.address}`;
    })
    .join("\n\n");
}

/** Builds a fresh, fully-configured forecast-fork MCP server instance. */
export function createServer(deps: ServerDependencies = {}): McpServer {
  const runGetDiningRecommendation = deps.getDiningRecommendation ?? getDiningRecommendation;
  const runSearchRestaurants = deps.searchRestaurants ?? searchRestaurants;

  const server = new McpServer({
    name: "forecast-fork",
    version: "0.1.0",
  });

  server.tool(
    "get_dining_recommendation",
    "Given a location (city, address, or place name), returns a dining recommendation that " +
      "reasons about live weather conditions and regional food culture together — not just a " +
      "cuisine filter. If location is omitted and the client supports MCP elicitation, the " +
      "server will ask for it. Optionally accepts free-text context (dietary needs, occasion, " +
      "etc), and can optionally chain into a nearby-restaurant search for the top recommendation. " +
      "Pass a session_id (any stable id for this conversation/customer) to apply remembered " +
      "preferences and to enable refine_recommendation as a follow-up.",
    {
      location: z
        .string()
        .optional()
        .describe(
          'A place to get a recommendation for, e.g. "Seattle, WA" or "Chennai, India". ' +
            "If omitted, the server will ask for it via MCP elicitation when supported."
        ),
      context: z
        .string()
        .optional()
        .describe("Optional extra context, e.g. dietary restrictions, occasion, or time of day."),
      include_restaurants: z
        .boolean()
        .optional()
        .describe("When true, also finds actual nearby restaurants matching the top dish."),
      session_id: z
        .string()
        .optional()
        .describe(
          "Stable id for this conversation/customer. When set, remembered preferences " +
            "(remember_preference) are applied, and the result can be refined afterward with " +
            "refine_recommendation using the same id."
        ),
    },
    async ({ location, context, include_restaurants, session_id }, extra) => {
      const resolved = await resolveLocation(
        server,
        location,
        "Where are you looking to eat? Enter a city, neighborhood, or address.",
        extra
      );
      if (!resolved.ok) return resolved.response;

      try {
        const result = await runGetDiningRecommendation({
          location: resolved.location,
          context,
          includeRestaurants: include_restaurants,
          sessionId: session_id,
        });

        const dishesLine = result.dishes.join(", ");
        const restaurantsBlock = result.restaurants
          ? `\n\nNearby places for ${result.dishes[0]}:\n${formatRestaurants(result.restaurants)}`
          : "";
        const sessionLine = result.sessionId
          ? `\n\n[session_id: ${result.sessionId} — pass this to remember_preference or ` +
            `refine_recommendation to continue this conversation]`
          : "";

        return {
          content: [
            {
              type: "text",
              text: `${result.reasoning}\n\n(${result.location} — ${result.weather} — ${dishesLine})${restaurantsBlock}${sessionLine}`,
            },
          ],
        };
      } catch (error) {
        return toolError(
          `Couldn't get a recommendation: ${
            error instanceof Error ? error.message : String(error)
          }`
        );
      }
    }
  );

  server.tool(
    "refine_recommendation",
    "Follow-up to get_dining_recommendation for the same session — use this when the customer " +
      "reacts to the last suggestion instead of asking a fresh question, e.g. \"something " +
      "cheaper\", \"not spicy\", \"I don't like that, what else?\". Reuses the session's cached " +
      "location and weather (no re-geocoding) and avoids repeating already-rejected dishes.",
    {
      session_id: z
        .string()
        .describe("The session_id returned by an earlier get_dining_recommendation call."),
      feedback: z
        .string()
        .describe('What the customer said about the last suggestion, e.g. "too heavy, something lighter".'),
      include_restaurants: z
        .boolean()
        .optional()
        .describe("When true, also finds actual nearby restaurants matching the new dish."),
    },
    async ({ session_id, feedback, include_restaurants }) => {
      try {
        const result = await refineRecommendation({
          sessionId: session_id,
          feedback,
          includeRestaurants: include_restaurants,
        });

        const dishesLine = result.dishes.join(", ");
        const restaurantsBlock = result.restaurants
          ? `\n\nNearby places for ${result.dishes[0]}:\n${formatRestaurants(result.restaurants)}`
          : "";

        return {
          content: [
            {
              type: "text",
              text: `${result.reasoning}\n\n(${result.location} — ${result.weather} — ${dishesLine})${restaurantsBlock}`,
            },
          ],
        };
      } catch (error) {
        return toolError(
          `Couldn't refine the recommendation: ${
            error instanceof Error ? error.message : String(error)
          }`
        );
      }
    }
  );

  server.tool(
    "remember_preference",
    "Stores a standing dietary/food preference (e.g. \"vegetarian\", \"no seafood\", \"loves " +
      "spicy food\") for a session, so future get_dining_recommendation and " +
      "refine_recommendation calls with the same session_id apply it automatically without the " +
      "customer repeating themselves.",
    {
      session_id: z.string().describe("Stable id for this conversation/customer."),
      preference: z
        .string()
        .describe('The preference to remember, e.g. "vegetarian" or "no shellfish".'),
    },
    async ({ session_id, preference }) => {
      const result = rememberPreference({ sessionId: session_id, preference });
      return {
        content: [
          {
            type: "text",
            text:
              result.preferences.length > 0
                ? `Got it — I'll remember: ${result.preferences.join("; ")}.`
                : "Got it.",
          },
        ],
      };
    }
  );

  server.tool(
    "search_restaurants",
    "Given a location and an optional keyword (e.g. a dish or cuisine from " +
      "get_dining_recommendation), returns actual nearby restaurants — name, address, rating, " +
      "price level, and whether they're currently open. If location is omitted and the client " +
      "supports MCP elicitation, the server will ask for it.",
    {
      location: z
        .string()
        .optional()
        .describe(
          'A place to search near, e.g. "Seattle, WA" or "Chennai, India". ' +
            "If omitted, the server will ask for it via MCP elicitation when supported."
        ),
      keyword: z
        .string()
        .optional()
        .describe('Optional dish or cuisine to search for, e.g. "congee" or "ramen".'),
    },
    async ({ location, keyword }, extra) => {
      const resolved = await resolveLocation(
        server,
        location,
        "Where should I search for restaurants? Enter a city, neighborhood, or address.",
        extra
      );
      if (!resolved.ok) return resolved.response;

      try {
        const result = await runSearchRestaurants({ location: resolved.location, keyword });
        return {
          content: [
            {
              type: "text",
              text: `Near ${result.location}:\n\n${formatRestaurants(result.restaurants)}`,
            },
          ],
        };
      } catch (error) {
        return toolError(
          `Couldn't search restaurants: ${
            error instanceof Error ? error.message : String(error)
          }`
        );
      }
    }
  );

  return server;
}
