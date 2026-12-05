import { McpServer } from "@modelcontextprotocol/server";
import { createMcpHandler } from "agents/mcp/server";
import { z } from "zod";

// =====================================================
// ENVIRONMENT
// =====================================================

interface WorkerEnv {
  GEMINI_API_KEY: string;
  MCP_ACCESS_TOKEN: string;
}

// =====================================================
// CHANNEL CONFIGURATION
// =====================================================

const CHANNEL_VOICE = "Algieba";

const TTS_MODEL = "gemini-3.8-flash-tts";

const MAX_SCRIPT_CHARACTERS = 5000;

const MAX_AUDIO_RESPONSE_BYTES = 8_000_000;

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
// GEMINI RESPONSE TYPES
// =====================================================

type GeminiAudioBlock = {
  type?: string;
  data?: string;
  mime_type?: string;
  mimeType?: string;
};

type GeminiResponse = {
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
// SECURE TOKEN VALIDATION
// =====================================================

async function hashToken(
  token: string
): Promise<Uint8Array> {
  const encoded = new TextEncoder().encode(token);

  const digest = await crypto.subtle.digest(
    "SHA-256",
    encoded
  );

  return new Uint8Array(digest);
}

async function validateBearerToken(
  request: Request,
  expectedToken: string
): Promise<boolean> {
  if (!expectedToken) {
    return false;
  }

  const authorization =
    request.headers.get("Authorization") ?? "";

  const match = /^Bearer ([^\s]+)$/.exec(authorization);

  if (!match) {
    return false;
  }

  const providedToken = match[1];

  const [providedHash, expectedHash] =
    await Promise.all([
      hashToken(providedToken),
      hashToken(expectedToken),
    ]);

  let difference = 0;

  for (let i = 0; i < expectedHash.length; i++) {
    difference |= providedHash[i] ^ expectedHash[i];
  }

  return difference === 0;
}

// =====================================================
// EXTRACT GEMINI AUDIO
// =====================================================

function extractAudio(
  result: GeminiResponse
): GeminiAudioBlock | undefined {
  const blocks: GeminiAudioBlock[] = [];

  for (const step of result.steps ?? []) {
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
// GEMINI ALGIEBA AUDIO GENERATION
// =====================================================

async function generateAlgiebaAudio(
  workerEnv: WorkerEnv,
  script: string,
  style: string
): Promise<{
  data: string;
  mimeType: string;
}> {
  if (!workerEnv.GEMINI_API_KEY) {
    throw new Error(
      "GEMINI_API_KEY is not configured."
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
      "Gemini quota or rate limit reached. No fallback attempted."
    );
  }

  if (!response.ok) {
    throw new Error(
      `Gemini request failed with HTTP ${response.status}.`
    );
  }

  const result =
    (await response.json()) as GeminiResponse;

  const audio = extractAudio(result);

  if (!audio?.data) {
    throw new Error(
      "Gemini returned no usable audio."
    );
  }

  if (
    audio.data.length >
    Math.ceil(MAX_AUDIO_RESPONSE_BYTES * 4 / 3) + 8
  ) {
    throw new Error(
      "Audio response exceeds the configured size limit."
    );
  }

  const mimeType =
    audio.mime_type ??
    audio.mimeType ??
    "audio/wav";

  return {
    data: audio.data,
    mimeType,
  };
}

// =====================================================
// MCP SERVER
// =====================================================

function createServer(workerEnv: WorkerEnv) {
  const server = new McpServer({
    name: "YouTube Shorts Renderer",
    version: "2.0.0",
  });

  // ===================================================
  // TOOL 1: CONNECTION TEST
  // ===================================================

  server.registerTool(
    "connection_test",
    {
      description:
        "Verify that the private YouTube Shorts MCP connection is authenticated and operational.",
    },

    async () => ({
      content: [
        {
          type: "text",

          text: JSON.stringify(
            {
              status: "connected",
              authentication: "bearer_token",
              channel_voice: CHANNEL_VOICE,
              voice_tool_registered: true,
              video_rendering: "not_connected_yet",
            },
            null,
            2
          ),
        },
      ],
    })
  );

  // ===================================================
  // TOOL 2: GEMINI ALGIEBA
  // ===================================================

  server.registerTool(
    "generate_algieba_voice",
    {
      description:
        "Generate Hindi narration using the fixed Gemini Algieba channel voice. Returns audio without substituting another voice.",

      inputSchema: z.object({
        script: z
          .string()
          .trim()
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
          script,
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
                  alternative_voice_used: false,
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
                      : "Unknown audio generation error.",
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

  // ===================================================
  // TOOL 3: RENDER SHORT
  // ===================================================

  server.registerTool(
    "render_short",
    {
      description:
        "Receive a Hindi script for YouTube Shorts production. Full MP4 rendering is not yet connected.",

      inputSchema: z.object({
        script: z
          .string()
          .trim()
          .min(1)
          .max(MAX_SCRIPT_CHARACTERS),
      }),
    },

    async ({ script }) => ({
      content: [
        {
          type: "text",

          text: JSON.stringify(
            {
              status: "renderer_connected",

              script_received: script,

              channel_voice: CHANNEL_VOICE,

              audio_tool: "generate_algieba_voice",

              video_rendering: "not_connected_yet",
            },
            null,
            2
          ),
        },
      ],
    })
  );

  return server;
}

// =====================================================
// CLOUDFLARE WORKER
// =====================================================

export default {
  async fetch(
    request: Request,
    workerEnv: WorkerEnv,
    ctx: ExecutionContext
  ): Promise<Response> {
    // Fail closed if the access secret is missing.
    if (!workerEnv.MCP_ACCESS_TOKEN) {
      return new Response(
        "Server authentication is not configured.",
        {
          status: 503,
          headers: {
            "Cache-Control": "no-store",
          },
        }
      );
    }

    // Verify the token before invoking MCP tools.
    const authenticated =
      await validateBearerToken(
        request,
        workerEnv.MCP_ACCESS_TOKEN
      );

    if (!authenticated) {
      return new Response(
        "Unauthorized",
        {
          status: 401,

          headers: {
            "WWW-Authenticate":
              'Bearer realm="youtube-shorts-renderer"',

            "Cache-Control": "no-store",
          },
        }
      );
    }

    // Build a fresh MCP server for each request.
    const handler = createMcpHandler(
      () => createServer(workerEnv),
      {
        responseMode: "json",
      }
    );

    return handler(request, workerEnv, ctx);
  },
} satisfies ExportedHandler<WorkerEnv>;
