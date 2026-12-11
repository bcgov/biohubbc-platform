import chai, { expect } from 'chai';
import { Knex } from 'knex';
import { describe } from 'mocha';
import sinon from 'sinon';
import sinonChai from 'sinon-chai';
import { SQLStatement } from 'sql-template-strings';
import { getMockDBConnection, mockQueryResult } from '../__mocks__/db';
import { CreateMartinContext, ResolvedMartinContext } from '../models/martin-context';
import { MartinContextRepository } from './martin-context-repository';

chai.use(sinonChai);

const context: CreateMartinContext = {
  context_hash: 'a'.repeat(64),
  expression_id: '11111111-1111-1111-1111-111111111111',
  feature_type_id: 21,
  system_user_id: 7,
  submission_ids: [3, 5]
};

const resolvedContext: ResolvedMartinContext = {
  martin_context_id: '22222222-2222-2222-2222-222222222222',
  expires_in_seconds: 1800,
  feature_ids_expires_in_seconds: 300,
  inserted: true,
  rebuilt: false
};

describe('MartinContextRepository', () => {
  afterEach(() => {
    sinon.restore();
  });

  describe('ensureLiveContext', () => {
    it('takes the advisory lock keyed on the context hash before it reads or writes', async () => {
      const sqlStub = sinon.stub().resolves(mockQueryResult([]));
      const knexStub = sinon.stub().resolves(mockQueryResult([resolvedContext]));
      const repository = new MartinContextRepository(getMockDBConnection({ sql: sqlStub, knex: knexStub }));

      await repository.ensureLiveContext(context, 'select 1 as submission_feature_id', [], 900, 1800, 120);

      const lock = sqlStub.firstCall.args[0] as SQLStatement;
      expect(lock.text).to.equal("SELECT pg_advisory_xact_lock(hashtext('martin_context'), hashtext($1));");
      expect(lock.values).to.deep.equal([context.context_hash]);
      expect(sqlStub).to.have.been.calledOnce;
      expect(sqlStub).to.have.been.calledBefore(knexStub);
    });

    it('builds the feature set from the given subquery and binds every value in placeholder order', async () => {
      const knexStub = sinon.stub().resolves(mockQueryResult([resolvedContext]));
      const repository = new MartinContextRepository(
        getMockDBConnection({ sql: sinon.stub().resolves(mockQueryResult([])), knex: knexStub })
      );

      await repository.ensureLiveContext(
        context,
        'select sf.submission_feature_id from submission_feature sf where sf.feature_type_id = ? and sf.submission_id = ?',
        [21, 3],
        900,
        1800,
        120
      );

      const { sql, bindings } = (knexStub.firstCall.args[0] as Knex.Raw).toSQL();
      expect(sql).to.include(
        'FROM (select sf.submission_feature_id from submission_feature sf where sf.feature_type_id = ? and sf.submission_id = ?) ids'
      );
      expect(bindings).to.deep.equal([
        120,
        context.context_hash,
        900,
        21,
        3,
        context.context_hash,
        context.expression_id,
        context.feature_type_id,
        context.system_user_id,
        context.submission_ids,
        1800
      ]);
      expect(knexStub.firstCall.args[1]).to.equal(ResolvedMartinContext);
    });

    it('binds a null submission scope when the context has none', async () => {
      const knexStub = sinon.stub().resolves(mockQueryResult([resolvedContext]));
      const repository = new MartinContextRepository(
        getMockDBConnection({ sql: sinon.stub().resolves(mockQueryResult([])), knex: knexStub })
      );

      await repository.ensureLiveContext(
        { ...context, system_user_id: null, submission_ids: undefined },
        'select 1 as submission_feature_id',
        [],
        900,
        1800,
        120
      );

      const { bindings } = (knexStub.firstCall.args[0] as Knex.Raw).toSQL();
      expect(bindings.slice(-3)).to.deep.equal([null, null, 1800]);
    });

    it('returns the reused, rebuilt or created context the statement resolves to', async () => {
      const rebuiltContext = { ...resolvedContext, inserted: false, rebuilt: true };
      const repository = new MartinContextRepository(
        getMockDBConnection({
          sql: sinon.stub().resolves(mockQueryResult([])),
          knex: sinon.stub().resolves(mockQueryResult([rebuiltContext]))
        })
      );

      const result = await repository.ensureLiveContext(
        context,
        'select 1 as submission_feature_id',
        [],
        900,
        1800,
        120
      );

      expect(result).to.equal(rebuiltContext);
    });
  });

  describe('deleteExpiredContextsByHash', () => {
    it('deletes the expired contexts sharing the hash and returns how many', async () => {
      const sqlStub = sinon.stub().resolves(mockQueryResult([], 2));
      const repository = new MartinContextRepository(getMockDBConnection({ sql: sqlStub }));

      const deleted = await repository.deleteExpiredContextsByHash(context.context_hash);

      expect(deleted).to.equal(2);
      expect((sqlStub.firstCall.args[0] as SQLStatement).values).to.deep.equal([context.context_hash]);
    });

    it('returns 0 when the driver reports no row count', async () => {
      const repository = new MartinContextRepository(
        getMockDBConnection({ sql: sinon.stub().resolves({ ...mockQueryResult([]), rowCount: null }) })
      );

      expect(await repository.deleteExpiredContextsByHash(context.context_hash)).to.equal(0);
    });
  });

  describe('deleteExpiredContexts', () => {
    it('returns how many expired contexts were deleted', async () => {
      const repository = new MartinContextRepository(
        getMockDBConnection({ sql: sinon.stub().resolves(mockQueryResult([], 4)) })
      );

      expect(await repository.deleteExpiredContexts()).to.equal(4);
    });

    it('returns 0 when the driver reports no row count', async () => {
      const repository = new MartinContextRepository(
        getMockDBConnection({ sql: sinon.stub().resolves({ ...mockQueryResult([]), rowCount: null }) })
      );

      expect(await repository.deleteExpiredContexts()).to.equal(0);
    });
  });

  describe('enforceLiveContextCap', () => {
    it('never chooses the protected context as a victim and returns how many were evicted', async () => {
      const sqlStub = sinon.stub().resolves(mockQueryResult([], 1));
      const repository = new MartinContextRepository(getMockDBConnection({ sql: sqlStub }));

      const evicted = await repository.enforceLiveContextCap(200, resolvedContext.martin_context_id);

      expect(evicted).to.equal(1);
      expect((sqlStub.firstCall.args[0] as SQLStatement).values).to.deep.equal([
        resolvedContext.martin_context_id,
        200
      ]);
    });

    it('returns 0 when the driver reports no row count', async () => {
      const repository = new MartinContextRepository(
        getMockDBConnection({ sql: sinon.stub().resolves({ ...mockQueryResult([]), rowCount: null }) })
      );

      expect(await repository.enforceLiveContextCap(200, resolvedContext.martin_context_id)).to.equal(0);
    });
  });
});
