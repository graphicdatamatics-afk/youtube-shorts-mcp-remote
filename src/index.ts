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
// CHANNEL SETTINGS
// =====================================================

const CHANNEL_VOICE = "Algieba";

const TTS_MODEL = "gemini-3.8-flash-tts";

const MAX_SCRIPT_CHARACTERS = 5000;

const MAX_AUDIO_BYTES = 8_000_000;

const MAX_REQUEST_BYTES = 12_000;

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

// =====================================================
// TYPES
// =====================================================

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
    status?: string;
  };
};

type AudioResult = {
  data: string;
  mimeType: string;
  byteCount: number;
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
  if (!expectedToken) {
    return false;
  }

  const authorization =
    request.headers.get("Authorization") ?? "";

  const match = /^Bearer ([^\s]+)$/.exec(authorization);

  if (!match) {
    return false;
  }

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
// AUDIO EXTRACTION
// =====================================================

function extractAudio(
  result: GeminiResponse
): AudioBlock | undefined {
  if (result.output_audio?.data) {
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

  return blocks.length
    ? blocks[blocks.length - 1]
    : undefined;
}

// =====================================================
// BASE64 DECODING
// =====================================================

function decodeBase64(
  base64: string
): Uint8Array {
  const clean = base64.replace(/\s/g, "");

  if (
    !clean ||
    clean.length % 4 !== 0 ||
    !/^[A-Za-z0-9+/]+={0,2}$/.test(clean)
  ) {
    throw new Error("Invalid base64 audio.");
  }

  const padding =
    clean.endsWith("==") ? 2 :
    clean.endsWith("=") ? 1 : 0;

  const byteCount =
    clean.length / 4 * 3 - padding;

  if (
    byteCount <= 44 ||
    byteCount > MAX_AUDIO_BYTES
  ) {
    throw new Error(
      "Audio is empty or exceeds the size limit."
    );
  }

  const binary = atob(clean);

  const bytes = new Uint8Array(binary.length);

  for (let i = 0; i < binary.length; i++) {
    bytes[i] = binary.charCodeAt(i);
  }

  return bytes;
}

// =====================================================
// WAV VALIDATION
// =====================================================

function isWav(
  bytes: Uint8Array
): boolean {
  if (bytes.length < 44) {
    return false;
  }

  const header = new TextDecoder("ascii").decode(
    bytes.subarray(0, 12)
  );

  return (
    header.startsWith("RIFF") &&
    header.slice(8, 12) === "WAVE"
  );
}

// =====================================================
// GEMINI ALGIEBA GENERATION
// =====================================================

async function generateAlgiebaAudio(
  env: WorkerEnv,
  script: string,
  style: string
): Promise<AudioResult> {
  if (!env.GEMINI_API_KEY) {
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
      "Gemini quota or rate limit reached."
    );
  }

  if (!response.ok) {
    throw new Error(
      `Gemini request failed: HTTP ${response.status}.`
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

  if (!mimeType.startsWith("audio/")) {
    throw new Error(
      "Gemini returned an unexpected MIME type."
    );
  }

  const bytes = decodeBase64(audio.data);

  if (!isWav(bytes)) {
    throw new Error(
      "Gemini output is not a valid WAV container."
    );
  }

  return {
    data: audio.data,
    mimeType: "audio/wav",
    byteCount: bytes.length,
  };
}

// =====================================================
// DIRECT WAV DOWNLOAD ENDPOINT
// =====================================================

async function handleAudioDownload(
  request: Request,
  env: WorkerEnv
): Promise<Response> {
  if (request.method !== "POST") {
    return new Response(
      "Method not allowed.",
      {
        status: 405,
        headers: {
          Allow: "POST",
        },
      }
    );
  }

  const contentType =
    request.headers.get("Content-Type") ?? "";

  if (
    !contentType.toLowerCase().includes(
      "application/json"
    )
  ) {
    return new Response(
      "Content-Type must be application/json.",
      { status: 415 }
    );
  }

  const contentLength = Number(
    request.headers.get("Content-Length") ?? 0
  );

  if (contentLength > MAX_REQUEST_BYTES) {
    return new Response(
      "Request body too large.",
      { status: 413 }
    );
  }

  let payload: unknown;

  try {
    const raw = await request.text();

    if (raw.length > MAX_REQUEST_BYTES) {
      return new Response(
        "Request body too large.",
        { status: 413 }
      );
    }

    payload = JSON.parse(raw);
  } catch {
    return new Response(
      "Invalid JSON request.",
      { status: 400 }
    );
  }

  const schema = z.object({
    script: z
      .string()
      .trim()
      .min(1)
      .max(MAX_SCRIPT_CHARACTERS),

    style: z
      .string()
      .max(1500)
      .optional(),
  });

  const parsed = schema.safeParse(payload);

  if (!parsed.success) {
    return new Response(
      "Invalid script or style.",
      { status: 400 }
    );
  }

  try {
    const audio = await generateAlgiebaAudio(
      env,
      parsed.data.script,
      parsed.data.style?.trim() ||
        DEFAULT_VOICE_STYLE
    );

    const bytes = decodeBase64(audio.data);

    const responseBytes = new Uint8Array(bytes);

    return new Response(responseBytes.buffer, {
      status: 200,

      headers: {
        "Content-Type": "audio/wav",

        "Content-Disposition":
          'attachment; filename="algieba_narration.wav"',

        "Content-Length":
          String(responseBytes.length),

        "Cache-Control":
          "no-store",

        "X-Content-Type-Options":
          "nosniff",

        "X-Channel-Voice":
          CHANNEL_VOICE,

        "Access-Control-Expose-Headers":
          "Content-Disposition, X-Channel-Voice",
      },
    });
  } catch (error) {
    const message =
      error instanceof Error
        ? error.message
        : "Unknown audio generation error.";

    const status =
      message.includes("quota") ||
      message.includes("rate limit")
        ? 429
        : 502;

    return new Response(
      JSON.stringify({
        status: "audio_generation_failed",
        voice: CHANNEL_VOICE,
        error: message,
      }),
      {
        status,

        headers: {
          "Content-Type":
            "application/json",

          "Cache-Control":
            "no-store",
        },
      }
    );
  }
}

// =====================================================
// MCP SERVER
// =====================================================

function createServer(env: WorkerEnv) {
  const server = new McpServer({
    name: "YouTube Shorts Renderer",
    version: "2.2.0",
  });

  // ---------------------------------------------------
  // CONNECTION TEST
  // ---------------------------------------------------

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

            authentication:
              "bearer_token",

            channel_voice:
              CHANNEL_VOICE,

            audio_download_endpoint:
              "/audio/generate",

            download_method:
              "POST",

            video_rendering:
              "not_connected_yet",
          }),
        },
      ],
    })
  );

  // ---------------------------------------------------
  // GEMINI ALGIEBA VOICE
  // ---------------------------------------------------

  server.registerTool(
    "generate_algieba_voice",
    {
      description:
        "Generate Hindi narration using the fixed Gemini Algieba voice.",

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
          style?.trim() ||
            DEFAULT_VOICE_STYLE
        );

        return {
          content: [
            {
              type: "text",

              text: JSON.stringify({
                status: "audio_generated",

                voice: CHANNEL_VOICE,

                model: TTS_MODEL,

                mime_type: audio.mimeType,

                audio_bytes:
                  audio.byteCount,

                audio_content_included:
                  true,

                downloadable_url:
                  null,

                direct_download_endpoint:
                  "/audio/generate",

                alternative_voice_used:
                  false,
              }),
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

              text: JSON.stringify({
                status:
                  "audio_generation_failed",

                voice:
                  CHANNEL_VOICE,

                error:
                  error instanceof Error
                    ? error.message
                    : "Unknown Gemini error.",
              }),
            },
          ],
        };
      }
    }
  );

  // ---------------------------------------------------
  // RENDER SHORT
  // ---------------------------------------------------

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

          text: JSON.stringify({
            status: "renderer_connected",

            script_received: script,

            channel_voice:
              CHANNEL_VOICE,

            audio_download_endpoint:
              "/audio/generate",

            video_rendering:
              "not_connected_yet",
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
        {
          status: 503,
          headers: {
            "Cache-Control": "no-store",
          },
        }
      );
    }

    const authenticated =
      await validateBearerToken(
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

            "Cache-Control":
              "no-store",
          },
        }
      );
    }

    const pathname =
      new URL(request.url).pathname;

    // Direct WAV endpoint.
    if (pathname === "/audio/generate") {
      return handleAudioDownload(
        request,
        env
      );
    }

    // Existing MCP endpoint.
    if (pathname === "/mcp") {
      const handler = createMcpHandler(
        () => createServer(env),
        {
          responseMode: "json",
        }
      );

      return handler(
        request,
        env,
        ctx
      );
    }

    return new Response(
      "Not found.",
      { status: 404 }
    );
  },
} satisfies ExportedHandler<WorkerEnv>;
