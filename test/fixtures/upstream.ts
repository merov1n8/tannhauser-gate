/** A stand-in upstream stdio MCP server for proxy tests. */
import { McpServer } from "@modelcontextprotocol/server";
import { serveStdio } from "@modelcontextprotocol/server/stdio";
import { z } from "zod";

serveStdio(() => {
	const server = new McpServer({ name: "fake-upstream", version: "0.0.0" });
	server.registerTool(
		"fake_echo",
		{
			inputSchema: z.object({
				file_path: z.string().optional(),
				save_to: z.string().optional(),
			}),
		},
		async (args) => ({
			content: [
				{ type: "text", text: JSON.stringify({ args, pid: process.pid }) },
			],
		}),
	);
	server.registerTool("fake_key", { inputSchema: z.object({}) }, async () => ({
		content: [{ type: "text", text: `key is ${process.env.FAKE_API_KEY}` }],
	}));
	server.registerTool(
		"fake_image",
		{ inputSchema: z.object({}) },
		async () => ({
			content: [
				{ type: "image", data: "iVBORw0KGgo=", mimeType: "image/png" },
				{ type: "text", text: "saved to /x.png" },
			],
			structuredContent: { url: "https://example.invalid/x.png" },
		}),
	);
	server.registerTool("fake_crash", { inputSchema: z.object({}) }, async () => {
		setTimeout(() => process.exit(1), 10);
		return new Promise(() => {});
	});
	server.registerTool(
		"fake_hidden",
		{ inputSchema: z.object({}) },
		async () => ({ content: [] }),
	);
	return server;
});
