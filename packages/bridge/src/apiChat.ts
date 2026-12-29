import { z } from "zod";

// Private IPC only. The normal brief remains available if the relay needs it.
// A previous answer can never become a system message, function or tool call.
export const apiChatSchema = z.object({
  question: z.string().min(1).max(2048),
  history: z.array(z.object({
    role: z.enum(["user", "assistant"]),
    content: z.string().max(3000),
  }).strict()).max(20),
  // One 16k page plus the isolated reader's scope note.
  fileData: z.string().max(32768).optional(),
}).strict();
export type ApiChat = z.infer<typeof apiChatSchema>;
export const apiBriefSchema = z.object({ brief: z.string(), chat: apiChatSchema.omit({ fileData: true }) }).strict();
