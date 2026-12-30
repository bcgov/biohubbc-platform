import chai, { expect } from 'chai';
import sinon from 'sinon';
import sinonChai from 'sinon-chai';
import { getMockDBConnection } from '../__mocks__/db';
import { Contributor } from '../models/contributor';
import { ContributorRepository } from '../repositories/contributor-repository';
import { ContributorService } from './contributor-service';

chai.use(sinonChai);

describe('ContributorService', () => {
  afterEach(() => sinon.restore());

  describe('getContributorsBySystemUserId', () => {
    it('returns the contributors the user is a member of', async () => {
      const contributors: Contributor[] = [{ contributor_id: 3, client_id: 'SIMS' }];
      const read = sinon.stub(ContributorRepository.prototype, 'getContributorsBySystemUserId').resolves(contributors);

      const result = await new ContributorService(getMockDBConnection()).getContributorsBySystemUserId(5);

      expect(result).to.equal(contributors);
      expect(read).to.have.been.calledOnceWithExactly(5);
    });
  });
});
