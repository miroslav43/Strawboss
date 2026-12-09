import { z } from 'zod';
import { uuidSchema } from '../helpers/uuid.js';
import { isoDateSchema } from '../helpers/iso-date.js';
import { timestampsSchema } from '../helpers/common.js';
import { softDeleteSchema } from '../helpers/common.js';
import { MAX_BALES_PER_LOAD } from '../helpers/quantity-caps.js';

export const baleLoadSchema = z
  .object({
    id: uuidSchema,
    tripId: uuidSchema,
    parcelId: uuidSchema.nullable(),
    sourceDepotId: uuidSchema.nullable().optional(),
    loaderId: uuidSchema,
    operatorId: uuidSchema,
    baleCount: z.number().int().positive(),
    loadedAt: isoDateSchema,
    gpsLat: z.number().min(-90).max(90).nullable(),
    gpsLon: z.number().min(-180).max(180).nullable(),
    farmtrackEventId: z.string().nullable(),
    notes: z.string().nullable(),
    clientId: z.string().nullable(),
    syncVersion: z.number().int().nonnegative(),
  })
  .merge(timestampsSchema)
  .merge(softDeleteSchema);

export const createBaleLoadSchema = z.object({
  tripId: uuidSchema,
  parcelId: uuidSchema,
  loaderId: uuidSchema,
  operatorId: uuidSchema,
  // Capped (N04): loads of 1 000 and 1 000 023 bales were accepted.
  baleCount: z.number().int().positive().max(MAX_BALES_PER_LOAD),
  gpsLat: z.number().min(-90).max(90).optional(),
  gpsLon: z.number().min(-180).max(180).optional(),
  notes: z.string().optional(),
});
