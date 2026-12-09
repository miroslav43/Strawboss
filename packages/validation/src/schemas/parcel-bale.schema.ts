import { z } from 'zod';
import { uuidSchema } from '../helpers/uuid.js';
import { MAX_BALES_PER_LOAD } from '../helpers/quantity-caps.js';

/**
 * Body for `POST /api/v1/parcels/:id/override-bales`. Each field is the TARGET
 * absolute total; the backend records the signed delta needed to reach it. At
 * least one of `produced` / `loaded` must be present.
 */
export const overrideBalesSchema = z
  .object({
    produced: z.number().int().min(0).optional(),
    loaded: z.number().int().min(0).optional(),
    reason: z.string().max(2000).optional(),
    balerId: uuidSchema.optional(),
  })
  .refine((d) => d.produced !== undefined || d.loaded !== undefined, {
    message: 'At least one of produced or loaded must be provided',
  });

/** Body for `POST /api/v1/parcels/:id/transfer-to-depot`. */
export const transferToDepotSchema = z.object({
  destinationId: uuidSchema,
  // N04: a transfer is booked as a load — same ceiling as createBaleLoadSchema.
  baleCount: z.number().int().positive().max(MAX_BALES_PER_LOAD),
});
