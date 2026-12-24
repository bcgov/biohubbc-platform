import { IBreadcrumbItem } from 'interfaces/breadcrumb.interface';
import { MemoryRouter } from 'react-router-dom';
import { render, screen } from 'test-helpers/test-utils';
import { BreadcrumbTrail } from './BreadcrumbTrail';

const items: IBreadcrumbItem[] = [
  { key: 'portal', label: 'Portal', to: '/portal' },
  { key: 'series-1', label: 'Moose' },
  { key: 'series-2', label: '2025' }
];

describe('BreadcrumbTrail', () => {
  beforeEach(() => {
    render(
      <MemoryRouter>
        <BreadcrumbTrail ariaLabel="breadcrumb" items={items} />
      </MemoryRouter>
    );
  });

  it('shows every crumb in order, a crumb with a destination as a link and one without as text', () => {
    expect(screen.getAllByRole('listitem').map((item) => item.textContent)).toEqual(['Portal', 'Moose', '2025']);
    expect(screen.getAllByRole('link').map((link) => [link.textContent, link.getAttribute('href')])).toEqual([
      ['Portal', '/portal']
    ]);
  });

  it('marks the last crumb alone as the current page, in a navigation with the given name', () => {
    const navigation = screen.getByRole('navigation', { name: 'breadcrumb' });
    const currentCrumbs = Array.from(navigation.querySelectorAll('[aria-current="page"]'));

    expect(currentCrumbs.map((crumb) => crumb.textContent)).toEqual(['2025']);
  });
});
