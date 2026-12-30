import { Request, Response } from 'express';
import { EventEmitter } from 'node:events';
import { QueryResult } from 'pg';
import sinon from 'sinon';
import * as db from '../database/db';
import { IDBConnection } from '../database/db';

/**
 * Registers and returns a mock `IDBConnection` with empty methods.
 *
 * @param {Partial<IDBConnection>} [config] Initial method overrides
 * @return {*}  {IDBConnection}
 */
export const registerMockDBConnection = (config?: Partial<IDBConnection>): IDBConnection => {
  const mockDBConnection = getMockDBConnection(config);

  // Preferred seam: stub dbDependencies for DB connection behavior in tests.
  sinon.stub(db.dbDependencies, 'getDBConnection').returns(mockDBConnection);

  return mockDBConnection;
};

/**
 * Registers a mock `IDBConnection` and returns the stubs that end its transaction, so a test can assert whether a
 * handler committed or rolled back, and that it released the connection.
 *
 * @param {Partial<IDBConnection>} [config] Overrides of the connection's other methods
 * @return {*}  {{ commit: sinon.SinonStub; rollback: sinon.SinonStub; release: sinon.SinonStub }} The connection's stubs.
 */
export const registerTransactionStubs = (
  config?: Partial<IDBConnection>
): {
  commit: sinon.SinonStub;
  rollback: sinon.SinonStub;
  release: sinon.SinonStub;
} => {
  const stubs = {
    commit: sinon.stub().resolves(),
    rollback: sinon.stub().resolves(),
    release: sinon.stub().resolves()
  };

  registerMockDBConnection({ ...config, ...stubs });

  return stubs;
};

/**
 * Returns a mock `IDBConnection` with empty methods.
 *
 * @param {Partial<IDBConnection>} [config] Initial method overrides
 * @return {*}  {IDBConnection}
 */
export const getMockDBConnection = (config?: Partial<IDBConnection>): IDBConnection => {
  return {
    systemUserId: () => {
      return null as unknown as number;
    },
    open: async () => {
      // do nothing
    },
    release: () => {
      // do nothing
    },
    cancel: async () => {
      // do nothing
    },
    commit: async () => {
      // do nothing
    },
    query: async () => {
      return undefined as unknown as QueryResult<any>;
    },
    rollback: async () => {
      // do nothing
    },
    sql: async () => {
      return undefined as unknown as QueryResult<any>;
    },
    knex: async () => {
      return undefined as unknown as QueryResult<any>;
    },
    ...config
  };
};

export type ExtendedMockReq = MockReq & Request;
export class MockReq extends EventEmitter {
  query = {};
  params = {};
  body = {};
  files: any[] = [];
}

export type ExtendedMockRes = MockRes & Response;
export class MockRes extends EventEmitter {
  /**
   * The value of the last `.status(<value>)` call.
   *
   * @type {*}
   * @memberof MockRes
   */
  statusValue: any;
  status = sinon.fake((value: any) => {
    this.statusValue = value;

    return this;
  });

  /**
   * The value of the last `.setHeader(<value>)` call.
   *
   * @memberof MockRes
   */
  headerValue: any;
  setHeader = sinon.fake((header: any) => {
    this.headerValue = header;

    return this;
  });

  /**
   * The value of the last `.json(<value>)` call.
   *
   * @type {*}
   * @memberof MockRes
   */
  jsonValue: any;
  json = sinon.fake((value: any) => {
    this.jsonValue = value;

    return this;
  });

  /**
   * The value of the last `.sendStatus(<value>)` call.
   *
   * @type {*}
   * @memberof MockRes
   */
  sendStatusValue: any;
  sendStatus = sinon.fake((value: any) => {
    this.sendStatusValue = value;
    return this;
  });

  /**
   * The value of the last `.send(<value>)` call.
   *
   * @type {*}
   * @memberof MockRes
   */
  sendValue: any;
  send = sinon.fake((value: any) => {
    this.sendValue = value;

    return this;
  });
}

/**
 * Returns several mocks for testing RequestHandler responses.
 *
 * @return {*}
 */
/**
 * Helper to create a properly typed QueryResult for mock responses.
 *
 * @param {T[]} rows The result rows
 * @param {number} [rowCount] Optional row count override (defaults to rows.length)
 * @return {*}  {QueryResult<any>}
 */
export function mockQueryResult<T>(rows: T[], rowCount?: number): QueryResult<any> {
  return {
    rowCount: rowCount ?? rows.length,
    rows,
    command: '',
    oid: 0,
    fields: []
  };
}

export const getRequestHandlerMocks = () => {
  const mockReq = new MockReq() as ExtendedMockReq;

  const mockRes = new MockRes() as ExtendedMockRes;

  const mockNext = sinon.fake();

  return { mockReq, mockRes, mockNext };
};
