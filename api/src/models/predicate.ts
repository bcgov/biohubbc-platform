import { z } from 'zod';
import type { InternalTypedPredicate } from './expression-predicate';

/**
 * Predicate anchor row tied to a feature property.
 *
 * The typed predicate value is stored in one companion payload table.
 */
export const Predicate = z.object({
  predicate_id: z.guid(),
  feature_property_id: z.number().int(),
  blueprint_feature_type_property_id: z.number().int().nullable(),
  feature_property_type_id: z.number().int(),
  predicate_hash: z.string()
});

export type Predicate = z.infer<typeof Predicate>;

export type PredicateResolveInput = Pick<
  Predicate,
  'feature_property_id' | 'blueprint_feature_type_property_id' | 'feature_property_type_id' | 'predicate_hash'
>;

/**
 * Typed value to store for a predicate anchor.
 */
export interface CreatePredicatePayload {
  predicate_id: string;
  predicate: InternalTypedPredicate;
}

export const ReadPredicateNodeRow = z.object({
  predicate_id: z.guid(),
  payload_count: z.number().int().nullable(),
  predicate_node: z.unknown().nullable()
});

export type ReadPredicateNodeRow = z.infer<typeof ReadPredicateNodeRow>;
