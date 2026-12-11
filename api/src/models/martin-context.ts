import { z } from 'zod';

/**
 * A tile context row: the server-side authorization state behind a map Martin session.
 *
 * A context references the persisted search expression (`expression_id`, NULL = unfiltered
 * browse-all), an optional submission scope, and the caller (`system_user_id`, NULL = anonymous).
 * The mint resolves them into the feature set the tile function draws from (`feature_ids`, a roaring
 * bitmap that stays in the database and is never read into the API) and records when it did so in
 * `feature_ids_built_at`. Feature search resolves a system user id that is either null or a number —
 * it has no unfiltered administrator branch — and the map must show exactly what the table shows, so
 * tile contexts mirror that and deliberately offer no third identity.
 */
export const MartinContext = z.object({
  martin_context_id: z.guid(),
  context_hash: z.string(),
  expression_id: z.guid().nullable(),
  feature_type_id: z.number(),
  system_user_id: z.number().nullable(),
  submission_ids: z.array(z.number()).nullable().optional(),
  feature_ids_built_at: z.string().nullable(),
  record_end_date: z.string(),
  create_date: z.string(),
  create_user: z.number()
});
export type MartinContext = z.infer<typeof MartinContext>;

/** Fields supplied when creating a context; the rest are defaulted or derived by the database. */
export const CreateMartinContext = MartinContext.omit({
  martin_context_id: true,
  feature_ids_built_at: true,
  record_end_date: true,
  create_date: true,
  create_user: true
});
export type CreateMartinContext = z.infer<typeof CreateMartinContext>;

/**
 * The context a mint resolved to, reused or newly inserted.
 *
 * `expires_in_seconds` is the remaining lifetime of the context. `feature_ids_expires_in_seconds` is
 * how long its feature set can still serve tiles, which caps the lifetime of the token minted for it.
 *
 * The one statement that resolves a context has three outcomes: it reuses a live context as it is,
 * reuses one but rebuilds its aged feature set (`rebuilt`), or creates one (`inserted`, which also
 * builds its set). Only a genuine insert grows the table, so `inserted` is what the live-context cap
 * keys off; the mint logs report all three.
 */
export const ResolvedMartinContext = MartinContext.pick({
  martin_context_id: true
}).extend({
  expires_in_seconds: z.number(),
  feature_ids_expires_in_seconds: z.number(),
  inserted: z.boolean(),
  rebuilt: z.boolean()
});
export type ResolvedMartinContext = z.infer<typeof ResolvedMartinContext>;
