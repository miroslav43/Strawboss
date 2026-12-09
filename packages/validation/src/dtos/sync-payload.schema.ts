import { z } from "zod";
import { uuidSchema } from "../helpers/uuid.js";

export const syncMutationSchema = z.object({
  table: z.string().min(1),
  recordId: uuidSchema,
  action: z.enum(["insert", "update", "delete"]),
  data: z.record(z.unknown()),
  clientId: z.string().min(1),
  clientVersion: z.number().int().nonnegative(),
  idempotencyKey: z.string().min(1),
});

// The phone sends at most 100 per push (dequeue(100)); SyncService.push enforces the
// same MAX_PUSH_MUTATIONS — this only makes the limit visible at validation time.
export const syncPushRequestSchema = z.object({
  mutations: z.array(syncMutationSchema).max(100),
});

export const syncPullRequestSchema = z.object({
  tables: z.record(z.number().int().nonnegative()),
});
