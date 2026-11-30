import { McpServer } from "@modelcontextprotocol/server";
import { createMcpHandler } from "agents/mcp/server";
import { z } from "zod";

function createServer() {
	const server = new McpServer({
		name: "YouTube Shorts Renderer",
		version: "1.0.0",
	});

	server.registerTool(
		"render_short",
		{
			description:
				"Start a YouTube Shorts render from a Hindi script. This test version verifies that ChatGPT can pass the script into the renderer workflow.",
			inputSchema: z.object({
				script: z.string().min(1),
			}),
		},
		async ({ script }) => ({
			content: [
				{
					type: "text",
					text: JSON.stringify(
						{
							status: "renderer_connected",
							message:
								"YouTube Shorts Renderer received the script successfully.",
							script_received: script,
							next_stage:
								"Gemini Algieba narration, BGM, SFX, visuals, captions and MP4 rendering will be connected next.",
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

const handler = createMcpHandler(createServer);

export default {
	fetch(request: Request, env: Env, ctx: ExecutionContext) {
		return handler(request, env, ctx);
	},
} satisfies ExportedHandler<Env>;
