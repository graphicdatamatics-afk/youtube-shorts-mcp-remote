import {
  OAuthResourceServer,
  insufficientScope,
  type AuthorizationServerBinding,
} from "@cloudflare/workers-oauth-provider";

import { McpServer } from "@modelcontextprotocol/server";

import {
  createMcpHandler,
  getMcpAuthContext,
} from "agents/mcp/server";

import { env } from "cloudflare:workers";
import { z } from "zod";

// =====================================================
// ENVIRONMENT TYPES
// =====================================================

type AuthProps = {
  userId: string;
  login: string;
};

interface Env {
  AUTH_SERVER: AuthorizationServerBinding<AuthProps>;
  AUTH_SERVER_URL: string;
  MCP_SERVER_URL: string;
  GEMINI_API_KEY: string;
}

// =====================================================
// GEMINI RESPONSE TYPES
// =====================================================

type GeminiAudioBlock = {
  type?: string;
  data?: string;
  mime_type?: string;
  mimeType?: string;
};

type GeminiInteractionResponse = {
  steps?: Array<{
    type?: string;
    content?: GeminiAudioBlock[];
  }>;

  error?: {
    code?: number;
    message?: string;
    status?: string;
  };
};

// =====================================================
// FIXED CHANNEL VOICE
// =====================================================

const CHANNEL_VOICE = "Algieba";
const TTS_MODEL = "gemini-3.8-flash-tts";
const MAX_SCRIPT_CHARACTERS = 5000;

const DEFAULT_VOICE_STYLE = `
Indian Hindi storyteller with a warm, rich,
confident and natural voice.

Use a devotional and cinematic storytelling tone,
but remain conversational rather than theatrical.

Begin the opening line with immediate curiosity.
Use deliberate pauses around important revelations.

Maintain clear Hindi pronunciation and steady pacing.

Pronounce Indian names and Sanskrit-derived terms
carefully and naturally.

Do not shout.
Do not sound like a newsreader.
Do not sound like a movie trailer.
Do not add words that are not in the supplied script.
`.trim();

// =====================================================
// AUTHENTICATED USER
// =====================================================

function getAuthenticatedUser(): AuthProps | undefined {
  const auth = getMcpAuthContext();

  return auth?.props as AuthProps | undefined;
}

// =====================================================
// EXTRACT GEMINI AUDIO
// =====================================================

function findLastAudioBlock(
  response: GeminiInteractionResponse
): GeminiAudioBlock | undefined {
  const blocks: GeminiAudioBlock[] = [];

  for (const step of response.steps ?? []) {
    if (step.type !== "model_output") {
      continue;
    }

    for (const block of step.content ?? []) {
      if (
        block.type === "audio" &&
        typeof block.data === "string" &&
        block.data.length > 0
      ) {
        blocks.push(block);
      }
    }
  }

  return blocks.length > 0
    ? blocks[blocks.length - 1]
    : undefined;
}

// =====================================================
// GENERATE GEMINI ALGIEBA AUDIO
// =====================================================

async function generateAlgiebaAudio(
  workerEnv: Env,
  script: string,
  style: string
): Promise<{
  data: string;
  mimeType: string;
}> {
  if (!workerEnv.GEMINI_API_KEY) {
    throw new Error(
      "GEMINI_API_KEY is missing from the MCP Worker."
    );
  }

  const response = await fetch(
    "https://generativelanguage.googleapis.com/v1beta/interactions",
    {
      method: "POST",

      headers: {
        "Content-Type": "application/json",
        "x-goog-api-key": workerEnv.GEMINI_API_KEY,
      },

      body: JSON.stringify({
        model: TTS_MODEL,

        input: [
          {
            type: "user_input",

            content: [
              {
                type: "text",
                text: script,

                annotations: [
                  {
                    type: "speech_metadata",
                    style,
                  },
                ],
              },
            ],
          },
        ],

        response_format: {
          type: "audio",
        },

        generation_config: {
          speech_config: [
            {
              voice: CHANNEL_VOICE,
            },
          ],
        },
      }),
    }
  );

  if (response.status === 429) {
    throw new Error(
      "Gemini quota or rate limit reached. No paid fallback was used."
    );
  }

  if (!response.ok) {
    throw new Error(
      `Gemini request failed with HTTP ${response.status}.`
    );
  }

  const result =
    (await response.json()) as GeminiInteractionResponse;

  const audio = findLastAudioBlock(result);

  if (!audio?.data) {
    throw new Error(
      "Gemini returned no usable audio block."
    );
  }

  return {
    data: audio.data,

    mimeType:
      audio.mime_type ??
      audio.mimeType ??
      "audio/wav",
  };
}

// =====================================================
// MCP SERVER
// =====================================================

function createServer(workerEnv: Env) {
  const server = new McpServer({
    name: "YouTube Shorts Renderer",
    version: "1.2.2",
  });

  // ---------------------------------------------------
  // TOOL 1: WHOAMI
  // ---------------------------------------------------

  server.registerTool(
    "whoami",
    {
      description:
        "Confirm the authenticated GitHub identity connected to the private YouTube Shorts Renderer.",
    },

    async () => {
      const user = getAuthenticatedUser();

      return {
        content: [
          {
            type: "text",

            text: JSON.stringify(
              {
                authenticated: true,

                github_user:
                  user?.login ?? "authenticated-user",

                user_id:
                  user?.userId ?? "unknown",
              },
              null,
              2
            ),
          },
        ],
      };
    }
  );

  // ---------------------------------------------------
  // TOOL 2: GEMINI ALGIEBA
  // ---------------------------------------------------

  server.registerTool(
    "generate_algieba_voice",
    {
      description:
        "Generate Hindi narration using the channel's fixed Gemini Algieba voice. Never substitute another voice.",

      inputSchema: z.object({
        script: z
          .string()
          .min(1)
          .max(MAX_SCRIPT_CHARACTERS),

        style: z
          .string()
          .max(1500)
          .optional(),
      }),
    },

    async ({ script, style }) => {
      try {
        const audio = await generateAlgiebaAudio(
          workerEnv,
          script.trim(),
          style?.trim() || DEFAULT_VOICE_STYLE
        );

        return {
          content: [
            {
              type: "text",

              text: JSON.stringify(
                {
                  status: "audio_generated",
                  voice: CHANNEL_VOICE,
                  model: TTS_MODEL,
                  mime_type: audio.mimeType,
                  paid_fallback: false,
                },
                null,
                2
              ),
            },

            {
              type: "audio",
              data: audio.data,
              mimeType: audio.mimeType,
            },
          ],
        };
      } catch (error) {
        return {
          isError: true,

          content: [
            {
              type: "text",

              text: JSON.stringify(
                {
                  status: "audio_generation_failed",
                  voice: CHANNEL_VOICE,

                  error:
                    error instanceof Error
                      ? error.message
                      : "Unknown Gemini error.",
                },
                null,
                2
              ),
            },
          ],
        };
      }
    }
  );

  // ---------------------------------------------------
  // TOOL 3: RENDER SHORT
  // ---------------------------------------------------

  server.registerTool(
    "render_short",
    {
      description:
        "Receive a Hindi script for the YouTube Shorts production workflow. Full MP4 rendering is not yet connected.",

      inputSchema: z.object({
        script: z
          .string()
          .min(1)
          .max(MAX_SCRIPT_CHARACTERS),
      }),
    },

    async ({ script }) => {
      const user = getAuthenticatedUser();

      return {
        content: [
          {
            type: "text",

            text: JSON.stringify(
              {
                status: "renderer_connected",

                authenticated: true,

                github_user:
                  user?.login ?? "authenticated-user",

                script_received: script,

                algieba_tool:
                  "generate_algieba_voice",

                video_rendering:
                  "not_connected_yet",
              },
              null,
              2
            ),
          },
        ],
      };
    }
  );

  return server;
}

// =====================================================
// MCP HANDLER
// =====================================================

// TypeScript correction:
// Cloudflare.Env is explicitly converted through
// unknown before being treated as the local Env type.

const mcpHandler = createMcpHandler(
  () => createServer(env as unknown as Env)
);

// =====================================================
// OAUTH RESOURCE SERVER
// =====================================================

export default new OAuthResourceServer<Env, AuthProps>({
  resourceMetadata: {
    resource: env.MCP_SERVER_URL,

    authorization_servers: [
      env.AUTH_SERVER_URL,
    ],
  },

  requiredScopes: ["mcp:read"],

  validateToken: (workerEnv) =>
    workerEnv.AUTH_SERVER.validateToken,

  handler: {
    fetch(request, workerEnv, ctx) {
      if (!ctx.auth.scope.includes("mcp:read")) {
        return insufficientScope(
          ctx.auth,
          ["mcp:read"]
        );
      }

      return mcpHandler(
        request,
        workerEnv,
        ctx
      );
    },
  },
});
