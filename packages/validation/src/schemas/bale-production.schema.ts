import { z } from 'zod';
import { uuidSchema } from '../helpers/uuid.js';
import { isoDateSchema } from '../helpers/iso-date.js';
import { timestampsSchema } from '../helpers/common.js';
import { softDeleteSchema } from '../helpers/common.js';
import { MAX_BALES_PER_PRODUCTION } from '../helpers/quantity-caps.js';

export const baleProductionSchema = z
  .object({
    id: uuidSchema,
    parcelId: uuidSchema,
    balerId: uuidSchema,
    operatorId: uuidSchema,
    productionDate: z.string().min(1),
    baleCount: z.number().int().positive(),
    avgBaleWeightKg: z.number().positive().nullable(),
    startTime: isoDateSchema.nullable(),
    endTime: isoDateSchema.nullable(),
    farmtrackSessionId: z.string().nullable(),
  })
  .merge(timestampsSchema)
  .merge(softDeleteSchema);

export const createBaleProductionSchema = z.object({
  parcelId: uuidSchema,
  balerId: uuidSchema,
  // Nullable/optional: baler operators send their own id from mobile, but admins
  // recording production manually from the baler's web page have no operator.
  operatorId: uuidSchema.nullable().optional(),
  productionDate: z.string().min(1),
  // Capped (N04) — see helpers/quantity-caps.ts.
  baleCount: z.number().int().positive().max(MAX_BALES_PER_PRODUCTION),
  avgBaleWeightKg: z.number().positive().nullable().optional(),
  startTime: isoDateSchema.nullable().optional(),
  endTime: isoDateSchema.nullable().optional(),
  farmtrackSessionId: z.string().nullable().optional(),
});
