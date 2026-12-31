import type { InternalTypedPredicate } from '../models/expression-predicate';
import type { ExpressionTreePredicate } from '../models/expression-tree';
import type { ExpressionPredicatePropertyMetadata } from '../models/feature-property';
import type { ItisTsn } from '../models/taxon';

/**
 * A taxon predicate whose value still has to be resolved to a taxon id.
 */
export interface UnresolvedTaxonPredicate {
  predicate: ExpressionTreePredicate;
  /** An ITIS TSN when a number, and a scientific name when a string. */
  lookupValue: ItisTsn | string;
  /** The typed predicate already placed in the result, which gets the taxon id as its value. */
  internalPredicate: Extract<InternalTypedPredicate, { type: 'taxon' }>;
}

/**
 * Database lookups shared by everything normalized in one call.
 *
 * Property metadata is stored as promises, so predicates normalized concurrently share the same database request.
 * Taxon predicates are collected, so all their values are looked up with one request.
 */
export interface NormalizationLookups {
  metadataByProperty: Map<string, Promise<ExpressionPredicatePropertyMetadata>>;
  unresolvedTaxonPredicates: UnresolvedTaxonPredicate[];
}
