import { Knex } from 'knex';
import { IDBConnection } from '../database/db';
import { ApiPaginationOptions } from '../zod-schema/pagination';

/**
 * Base class for repositories.
 *
 * @export
 * @class BaseRepository
 */
export class BaseRepository {
  connection: IDBConnection;

  constructor(connection: IDBConnection) {
    this.connection = connection;
  }

  /**
   * Limit how long the rest of this transaction waits for any one lock.
   *
   * A statement that waits longer fails with `55P03` (lock_not_available), which the connection reports as a
   * conflict (409) the caller can retry. `SET LOCAL` lasts until the transaction ends.
   *
   * @param {`${number}s`} timeout Seconds, as a PostgreSQL interval such as `'5s'`. It is put into the SQL text
   *   unescaped, so the type admits a number of seconds only, never an arbitrary string.
   * @returns {Promise<void>}
   * @memberof BaseRepository
   */
  protected async setLocalLockTimeout(timeout: `${number}s`): Promise<void> {
    await this.connection.query(`SET LOCAL lock_timeout = '${timeout}'`);
  }

  /**
   * Apply pagination + sorting to a Knex query.
   *
   * @param {Knex.QueryBuilder} query
   * @param {ApiPaginationOptions} pagination
   * @memberof SubmissionRepository
   */
  applyPagination(query: Knex.QueryBuilder, pagination?: ApiPaginationOptions) {
    if (!pagination) {
      return query;
    }

    if (pagination.limit) {
      query.limit(pagination.limit);
    }

    if (pagination.page && pagination.limit) {
      query.offset((pagination.page - 1) * pagination.limit);
    }

    if (pagination.sort && pagination.order) {
      query.orderBy(pagination.sort, pagination.order);
    }

    return query;
  }
}
