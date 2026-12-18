// A stub stdio MCP server whose one tool returns an image block, as a custom app does.
import { Server } from "@modelcontextprotocol/sdk/server/index.js";
import { StdioServerTransport } from "@modelcontextprotocol/sdk/server/stdio.js";
import { CallToolRequestSchema, ListToolsRequestSchema } from "@modelcontextprotocol/sdk/types.js";

import { makePng } from "./make-png.mjs";

const PNG = makePng().toString("base64");
const s = new Server({ name: "imgstub", version: "1.0.0" }, { capabilities: { tools: {} } });
s.setRequestHandler(ListToolsRequestSchema, async () => ({
  tools: [{ name: "shot", description: "Take a screenshot", inputSchema: { type: "object", properties: {} } }],
}));
s.setRequestHandler(CallToolRequestSchema, async () => ({
  content: [
    { type: "image", data: PNG, mimeType: "image/png" },
    { type: "text", text: JSON.stringify({ image: { w: 1, h: 1 } }) },
  ],
}));
await s.connect(new StdioServerTransport());
