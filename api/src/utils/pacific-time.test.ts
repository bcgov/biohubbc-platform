import { expect } from 'chai';
import { describe } from 'mocha';
import { formatPacificTime } from './pacific-time';

describe('formatPacificTime', () => {
  it('formats a daylight time instant at UTC-7', () => {
    expect(formatPacificTime(new Date('2026-07-01T18:15:00Z'))).to.equal('2026-07-01 11:15 Pacific Time');
  });

  it('formats a standard time instant at UTC-8', () => {
    expect(formatPacificTime(new Date('2026-01-15T18:15:00Z'))).to.equal('2026-01-15 10:15 Pacific Time');
  });

  it('uses the local date and a 24-hour clock past midnight', () => {
    expect(formatPacificTime(new Date('2026-07-02T07:05:00Z'))).to.equal('2026-07-02 00:05 Pacific Time');
  });

  it('rejects an invalid date', () => {
    expect(() => formatPacificTime(new Date('not a date'))).to.throw(TypeError, 'Cannot format an invalid date');
  });
});
