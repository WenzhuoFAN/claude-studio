// What the user sends while the lead is at work. Claude and Codex take it in directly. The programs of other leads read
// their input once, so the desktop leaves the messages in a file of this turn and the bridge hands them on.
import { readFileSync } from "node:fs";
import path from "node:path";
import type { McpServer } from "@modelcontextprotocol/sdk/server/mcp.js";
import { LOG_DIR, reportTasks } from "./runner.js";

let taken = 0;

function waiting(): { sid: string; text: string }[] {
  if (!process.env.MAO_TURN_ID) return [];
  try {
    const file = readFileSync(path.join(LOG_DIR, "inbox-" + process.env.MAO_TURN_ID + ".jsonl"), "utf8");
    return file.slice(0, file.lastIndexOf("\n") + 1).split("\n").filter(Boolean).slice(taken).map((line) => JSON.parse(line));
  } catch {
    return []; // nothing has been sent
  }
}

export const hasMessages = () => waiting().length > 0;

/** The unread messages. The desktop marks them as read. */
export function takeMessages(): string {
  const messages = waiting();
  if (!messages.length) return "";
  taken += messages.length;
  reportTasks(messages.map(({ sid }) => ({ k: "steer_read", id: sid })));
  return messages.map(({ text }) => text).join("\n\n");
}

/** Adds them to whatever tool result the lead gets next. */
export function deliverWithResults(server: McpServer) {
  const register = server.registerTool.bind(server) as (name: string, config: object, handler: (...args: unknown[]) => unknown) => unknown;
  server.registerTool = ((name: string, config: object, handler: (...args: unknown[]) => unknown) =>
    register(name, config, async (...args) => {
      const result = (await handler(...args)) as { content: object[] };
      const text = takeMessages();
      return text ? { ...result, content: [...result.content, { type: "text", text }] } : result;
    })) as McpServer["registerTool"];
}
