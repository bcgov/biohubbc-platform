import { appendSelectedOption } from './autocomplete';

const sims = { value: 3, label: 'SIMS' };
const moe = { value: 4, label: 'MOE' };

describe('appendSelectedOption', () => {
  it('lists the search as returned when nothing is selected', () => {
    expect(appendSelectedOption([sims, moe], null)).toEqual([sims, moe]);
  });

  it('adds a selected option the search did not return', () => {
    expect(appendSelectedOption([moe], sims)).toEqual([moe, sims]);
  });

  it('lists a selected option the search returned once, as the selected object', () => {
    const options = appendSelectedOption([{ ...sims }, moe], sims);

    expect(options).toEqual([moe, sims]);
    expect(options[1]).toBe(sims);
  });
});
