import { render, screen } from '@testing-library/react';
import userEvent from '@testing-library/user-event';
import { MemoryRouter } from 'react-router-dom';
import Dashboard from './Dashboard';
import { api } from '../api';

vi.mock('../api', () => ({ api: { get: vi.fn() }, API_BASE: '', getToken: () => null }));
vi.mock('../auth/AuthContext', () => ({ useAuth: () => ({ can: () => true }) }));
vi.mock('../realtime/RealtimeProvider', () => ({ useLiveRefresh: () => 0 }));

const account = (accountId, name, balance) => ({ accountId, name, active: true, openingBalance: 0, totalIn: 0, totalOut: -balance, balance });

test('tapping an account in the attention banner goes to that account', async () => {
  api.get.mockImplementation((path) => Promise.resolve(path === '/reports/account-balances'
    ? { grandTotal: -100, accounts: [account('a1', 'Main Account', 500), account('a2', 'Petty Cash', -600)] }
    : { income: { count: 0, total: 0 }, spending: { count: 0, total: 0 }, net: 0 }));
  const scrolled = [];
  Element.prototype.scrollIntoView = function scrollIntoView() { scrolled.push(this.id); };

  render(<MemoryRouter><Dashboard /></MemoryRouter>);
  await userEvent.click(await screen.findByRole('button', { name: /Petty Cash/ }));

  expect(scrolled).toEqual(['account-a2']);
  expect(document.getElementById('account-a2')).toHaveClass('account-highlight');
  expect(screen.queryByRole('button', { name: /Main Account/ })).not.toBeInTheDocument();
});
