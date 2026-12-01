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
	AUTH_SERVER: AuthorizationServerBinding<AuthProps>;

	AUTH_SERVER_URL: string;

	MCP_SERVER_URL: string;
}


function createServer() {
	const server = new McpServer({
		name: "YouTube Shorts Renderer",
		version: "1.1.0",
	});

	const auth =
		getMcpAuthContext();

	const props =
		auth?.props as AuthProps | undefined;


	server.registerTool(
		"render_short",
		{
			description:
				"Start the private YouTube Shorts production workflow from a Hindi script.",

			inputSchema: z.object({
				script: z
					.string()
					.min(1),
			}),
		},

		async ({ script }) => ({
			content: [
				{
					type: "text",

					text: JSON.stringify(
						{
							status:
								"renderer_connected",

							authenticated:
								true,

							github_user:
								props?.login ??
								"authenticated-user",

							message:
								"YouTube Shorts Renderer received the script through the protected MCP connection.",

							script_received:
								script,

							next_stage:
								"Gemini Algieba narration will be connected after OAuth authentication is verified.",
						},
						null,
						2,
					),
				},
			],
		}),
	);


	server.registerTool(
		"whoami",
		{
			description:
				"Confirm the GitHub identity authenticated to the private YouTube Shorts Renderer.",
		},

		async () => ({
			content: [
				{
					type: "text",

					text: JSON.stringify(
						{
							authenticated:
								true,

							github_user:
								props?.login ??
								"authenticated-user",

							user_id:
								props?.userId ??
								"unknown",
						},
						null,
						2,
					),
				},
			],
		}),
	);


	return server;
}


const mcpHandler =
	createMcpHandler(createServer);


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
