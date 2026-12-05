import { McpServer } from "@modelcontextprotocol/server";
import { createMcpHandler } from "agents/mcp/server";
import { z } from "zod";

interface WorkerEnv {
  GEMINI_API_KEY: string;
  MCP_ACCESS_TOKEN: string;
}

const CHANNEL_VOICE = "Algieba";
const TTS_MODEL = "gemini-3.8-flash-tts";
const MAX_SCRIPT_CHARACTERS = 5000;
const MAX_AUDIO_BYTES = 8_000_000;

const DEFAULT_VOICE_STYLE = `
Indian Hindi storyteller with a warm, rich,
confident and natural voice.

Use a devotional and cinematic storytelling tone,
but remain conversational rather than theatrical.

Begin with curiosity and controlled energy.
Use natural pauses around important revelations.
Maintain clear Hindi pronunciation.
Pronounce Indian names and Sanskrit-derived terms carefully.

Do not shout.
Do not sound like a newsreader.
Do not add words to the supplied script.
`.trim();

type AudioBlock = {
  type?: string;
  data?: string;
  mime_type?: string;
  mimeType?: string;
};

type GeminiResponse = {
  steps?: Array<{
    type?: string;
    content?: AudioBlock[];
  }>;

  output_audio?: {
    data?: string;
    mime_type?: string;
    mimeType?: string;
  };

  error?: {
    code?: number;
    message?: string;
  };
};

// =====================================================
// AUTHENTICATION
// =====================================================

async function hashToken(
  token: string
): Promise<Uint8Array> {
  const bytes = new TextEncoder().encode(token);

  const digest = await crypto.subtle.digest(
    "SHA-256",
    bytes
  );

  return new Uint8Array(digest);
}

async function validateBearerToken(
  request: Request,
  expectedToken: string
): Promise<boolean> {
  if (!expectedToken) return false;

  const authorization =
    request.headers.get("Authorization") ?? "";

  const match = /^Bearer ([^\s]+)$/.exec(authorization);

  if (!match) return false;

  const [provided, expected] = await Promise.all([
    hashToken(match[1]),
    hashToken(expectedToken),
  ]);

  let difference = 0;

  for (let i = 0; i < expected.length; i++) {
    difference |= provided[i] ^ expected[i];
  }

  return difference === 0;
}

// =====================================================
// AUDIO VALIDATION
// =====================================================

function extractAudio(
  result: GeminiResponse
): AudioBlock | undefined {
  if (
    result.output_audio?.data &&
    result.output_audio.data.length > 0
  ) {
    return {
      type: "audio",
      data: result.output_audio.data,
      mimeType:
        result.output_audio.mime_type ??
        result.output_audio.mimeType,
    };
  }

  const blocks: AudioBlock[] = [];

  for (const step of result.steps ?? []) {
    if (step.type !== "model_output") continue;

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

  return blocks.length
    ? blocks[blocks.length - 1]
    : undefined;
}

function decodedAudioBytes(base64: string): number {
  const clean = base64.replace(/\s/g, "");

  const padding =
    clean.endsWith("==") ? 2 :
    clean.endsWith("=") ? 1 : 0;

  return Math.floor(clean.length * 3 / 4) - padding;
}

function validateAudio(
  data: string,
  mimeType: string
): number {
  if (!/^[A-Za-z0-9+/]+={0,2}$/.test(data)) {
    throw new Error("Gemini audio is not valid base64.");
  }

  const byteCount = decodedAudioBytes(data);

  if (byteCount <= 44) {
    throw new Error("Gemini audio is empty or incomplete.");
  }

  if (byteCount > MAX_AUDIO_BYTES) {
    throw new Error("Gemini audio exceeds the size limit.");
  }

  if (!mimeType.startsWith("audio/")) {
    throw new Error(
      `Unexpected audio MIME type: ${mimeType}`
    );
  }

  return byteCount;
}

// =====================================================
// GEMINI ALGIEBA GENERATION
// =====================================================

async function generateAlgiebaAudio(
  env: WorkerEnv,
  script: string,
  style: string
): Promise<{
  data: string;
  mimeType: string;
  byteCount: number;
}> {
  if (!env.GEMINI_API_KEY) {
    throw new Error("GEMINI_API_KEY is not configured.");
  }

  const response = await fetch(
    "https://generativelanguage.googleapis.com/v1beta/interactions",
    {
      method: "POST",

      headers: {
        "Content-Type": "application/json",
        "x-goog-api-key": env.GEMINI_API_KEY,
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
      "Gemini returned no audio data."
    );
  }

  const mimeType =
    audio.mime_type ??
    audio.mimeType ??
    "audio/wav";

  const byteCount = validateAudio(
    audio.data,
    mimeType
  );

  return {
    data: audio.data,
    mimeType,
    byteCount,
  };
}

// =====================================================
// MCP SERVER
// =====================================================

function createServer(env: WorkerEnv) {
  const server = new McpServer({
    name: "YouTube Shorts Renderer",
    version: "2.1.0",
  });

  server.registerTool(
    "connection_test",
    {
      description:
        "Verify authenticated access to the YouTube Shorts MCP.",
    },
    async () => ({
      content: [
        {
          type: "text",
          text: JSON.stringify({
            status: "connected",
            authentication: "bearer_token",
            channel_voice: CHANNEL_VOICE,
            voice_tool_registered: true,
          }),
        },
      ],
    })
  );

  server.registerTool(
    "generate_algieba_voice",
    {
      description:
        "Generate Gemini Algieba Hindi narration and return verified audio data and metadata. Do not report success without audio.",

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
          env,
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
                  audio_bytes: audio.byteCount,
                  audio_content_included: true,
                  downloadable_url: null,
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
                  audio_content_included: false,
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

  server.registerTool(
    "render_short",
    {
      description:
        "Receive a Hindi script for YouTube Shorts production. MP4 rendering is not yet connected.",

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
          text: JSON.stringify({
            status: "renderer_connected",
            script_received: script,
            channel_voice: CHANNEL_VOICE,
            audio_tool: "generate_algieba_voice",
            video_rendering: "not_connected_yet",
          }),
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
    env: WorkerEnv,
    ctx: ExecutionContext
  ): Promise<Response> {
    if (!env.MCP_ACCESS_TOKEN) {
      return new Response(
        "Server authentication is not configured.",
        { status: 503 }
      );
    }

    const authenticated = await validateBearerToken(
      request,
      env.MCP_ACCESS_TOKEN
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

    const handler = createMcpHandler(
      () => createServer(env),
      {
        responseMode: "json",
      }
    );

    return handler(request, env, ctx);
  },
} satisfies ExportedHandler<WorkerEnv>;
