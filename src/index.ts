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


type AuthProps = {
	userId: string;
	login: string;
};


interface Env {
	AUTH_SERVER:
		AuthorizationServerBinding<AuthProps>;

	AUTH_SERVER_URL: string;

	MCP_SERVER_URL: string;

	GEMINI_API_KEY: string;
}


type GeminiAudioBlock = {
	type?: string;
	data?: string;
	mime_type?: string;
	mimeType?: string;
};


type GeminiStep = {
	type?: string;
	content?: GeminiAudioBlock[];
};


type GeminiInteractionResponse = {
	steps?: GeminiStep[];

	error?: {
		code?: number;
		message?: string;
		status?: string;
	};
};


const CHANNEL_VOICE = "Algieba";

const TTS_MODEL =
	"gemini-3.8-flash-tts";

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


function getAuthenticatedUser():
	AuthProps | undefined {
	const auth =
		getMcpAuthContext();

	return auth?.props as
		AuthProps | undefined;
}


function findLastAudioBlock(
	response: GeminiInteractionResponse,
): GeminiAudioBlock | undefined {
	const audioBlocks: GeminiAudioBlock[] = [];

	for (const step of response.steps ?? []) {
		if (
			step.type !==
			"model_output"
		) {
			continue;
		}

		for (
			const block of
			step.content ?? []
		) {
			if (
				block.type === "audio" &&
				typeof block.data ===
					"string" &&
				block.data.length > 0
			) {
				audioBlocks.push(block);
			}
		}
	}

	return audioBlocks.at(-1);
}


async function generateAlgiebaAudio(
	workerEnv: Env,
	script: string,
	style: string,
): Promise<{
	data: string;
	mimeType: string;
}> {
	if (!workerEnv.GEMINI_API_KEY) {
		throw new Error(
			"GEMINI_API_KEY is missing from the MCP Worker.",
		);
	}

	const response = await fetch(
		"https://generativelanguage.googleapis.com/v1beta/interactions",
		{
			method: "POST",

			headers: {
				"Content-Type":
					"application/json",

				"x-goog-api-key":
					workerEnv.GEMINI_API_KEY,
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
										type:
											"speech_metadata",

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
							voice:
								CHANNEL_VOICE,
						},
					],
				},
			}),
		},
	);

	const rawText =
		await response.text();

	let responseData:
		GeminiInteractionResponse;

	try {
		responseData =
			JSON.parse(rawText);
	} catch {
		throw new Error(
			`Gemini returned a non-JSON response with HTTP ${response.status}.`,
		);
	}

	if (!response.ok) {
		const safeMessage =
			responseData.error?.message ??
			`Gemini request failed with HTTP ${response.status}.`;

		if (response.status === 429) {
			throw new Error(
				"Gemini free quota or rate limit was reached. No paid fallback was used.",
			);
		}

		throw new Error(safeMessage);
	}

	const audioBlock =
		findLastAudioBlock(
			responseData,
		);

	if (!audioBlock?.data) {
		throw new Error(
			"Gemini completed the request but returned no audio block.",
		);
	}

	const mimeType =
		audioBlock.mime_type ??
		audioBlock.mimeType ??
		"audio/wav";

	return {
		data: audioBlock.data,
		mimeType,
	};
}


function createServer(
	workerEnv: Env,
) {
	const server = new McpServer({
		name:
			"YouTube Shorts Renderer",

		version: "1.2.0",
	});


	server.registerTool(
		"whoami",
		{
			description:
				"Confirm the authenticated GitHub identity connected to the private YouTube Shorts Renderer.",
		},

		async () => {
			const user =
				getAuthenticatedUser();

			return {
				content: [
					{
						type: "text",

						text:
							JSON.stringify(
								{
									authenticated:
										true,

									github_user:
										user?.login ??
										"authenticated-user",

									user_id:
										user?.userId ??
										"unknown",
								},
								null,
								2,
							),
					},
				],
			};
		},
	);


	server.registerTool(
		"generate_algieba_voice",
		{
			description:
				"Generate the locked Hindi channel narration using Gemini Algieba. Returns WAV audio and never substitutes another voice.",

			inputSchema: z.object({
				script: z
					.string()
					.min(1)
					.max(
						MAX_SCRIPT_CHARACTERS,
					),

				style: z
					.string()
					.max(1500)
					.optional(),
			}),
		},

		async ({
			script,
			style,
		}) => {
			try {
				const audio =
					await generateAlgiebaAudio(
						workerEnv,
						script.trim(),
						style?.trim() ||
							DEFAULT_VOICE_STYLE,
					);

				return {
					content: [
						{
							type: "text",

							text:
								JSON.stringify(
									{
										status:
											"audio_generated",

										model:
											TTS_MODEL,

										voice:
											CHANNEL_VOICE,

										mime_type:
											audio.mimeType,

										paid_fallback:
											false,
									},
									null,
									2,
								),
						},

						{
							type: "audio",

							data:
								audio.data,

							mimeType:
								audio.mimeType,
						},
					],
				};
			} catch (error) {
				const message =
					error instanceof Error
						? error.message
						: "Unknown Gemini TTS error.";

				return {
					isError: true,

					content: [
						{
							type: "text",

							text:
								JSON.stringify(
									{
										status:
											"audio_generation_failed",

										voice:
											CHANNEL_VOICE,

										paid_fallback:
											false,

										error:
											message,
									},
									null,
									2,
								),
						},
					],
				};
			}
		},
	);


	server.registerTool(
		"render_short",
		{
			description:
				"Receive a Hindi script for the protected YouTube Shorts production workflow. Video rendering is not connected yet.",

			inputSchema: z.object({
				script: z
					.string()
					.min(1)
					.max(
						MAX_SCRIPT_CHARACTERS,
					),
			}),
		},

		async ({ script }) => {
			const user =
				getAuthenticatedUser();

			return {
				content: [
					{
						type: "text",

						text:
							JSON.stringify(
								{
									status:
										"renderer_connected",

									authenticated:
										true,

									github_user:
										user?.login ??
										"authenticated-user",

									script_received:
										script,

									algieba_tool:
										"generate_algieba_voice",

									video_rendering:
										"not_connected_yet",
								},
								null,
								2,
							),
					},
				],
			};
		},
	);


	return server;
}


const mcpHandler =
	createMcpHandler(
		() => createServer(env),
	);


export default new OAuthResourceServer<
	Env,
	AuthProps
>({
	resourceMetadata: {
		resource:
			env.MCP_SERVER_URL,

		authorization_servers: [
			env.AUTH_SERVER_URL,
		],
	},

	requiredScopes: [
		"mcp:read",
	],

	validateToken:
		(workerEnv) =>
			workerEnv.AUTH_SERVER
				.validateToken,

	handler: {
		fetch(
			request,
			workerEnv,
			ctx,
		) {
			if (
				!ctx.auth.scope.includes(
					"mcp:read",
				)
			) {
				return insufficientScope(
					ctx.auth,
					["mcp:read"],
				);
			}

			return mcpHandler(
				request,
				workerEnv,
				ctx,
			);
		},
	},
});
