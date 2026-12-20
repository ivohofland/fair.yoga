import { describe, it, expect, vi, afterEach } from 'vitest';
import { render, screen, fireEvent, waitFor } from '@testing-library/react';
import { SubstituteShare } from './substitute-share';
import { routerRefresh } from '../../../tests/setup/components';

describe('SubstituteShare (#986)', () => {
  const fetchMock = vi.fn();

  afterEach(() => {
    fetchMock.mockReset();
    vi.unstubAllGlobals();
  });

  const props = { classId: 'c-1', name: 'Sam', currency: 'EUR' } as const;

  it('offers Mark as paid for a positive share, and sends the tick', async () => {
    fetchMock.mockResolvedValue({ ok: true });
    vi.stubGlobal('fetch', fetchMock);
    render(<SubstituteShare {...props} substituteCents={7500} paid={false} />);
    expect(screen.getByText('For Sam').nextElementSibling?.textContent).toBe('€75.00');
    screen.getByText('○ Unpaid');
    fireEvent.click(screen.getByRole('button', { name: 'Mark as paid' }));
    await waitFor(() => expect(fetchMock).toHaveBeenCalledTimes(1));
    const [url, init] = fetchMock.mock.calls[0] as [string, RequestInit];
    expect(url).toBe('/api/classes/c-1/substitute-paid');
    expect(init.method).toBe('PUT');
    expect(JSON.parse(String(init.body))).toEqual({ paid: true });
    await waitFor(() => expect(routerRefresh).toHaveBeenCalled());
  });

  it('reads Paid as text once ticked, and can untick', async () => {
    fetchMock.mockResolvedValue({ ok: true });
    vi.stubGlobal('fetch', fetchMock);
    render(<SubstituteShare {...props} substituteCents={7500} paid />);
    screen.getByText('✓ Paid');
    fireEvent.click(screen.getByRole('button', { name: 'Mark as unpaid' }));
    await waitFor(() => expect(fetchMock).toHaveBeenCalledTimes(1));
    expect(JSON.parse(String((fetchMock.mock.calls[0] as [string, RequestInit])[1].body))).toEqual({ paid: false });
  });

  it('offers nothing to tick when the share is zero', () => {
    render(<SubstituteShare {...props} substituteCents={0} paid={false} />);
    expect(screen.getByText('For Sam').nextElementSibling?.textContent).toBe('€0.00');
    expect(screen.queryByRole('button')).toBeNull();
    expect(screen.queryByText(/Unpaid|Paid/)).toBeNull();
  });

  it('shows the server message when the tick is refused', async () => {
    fetchMock.mockResolvedValue({
      ok: false,
      status: 409,
      json: async () => ({ error: { code: 'SUBSTITUTE_SHARE_REQUIRED', message: 'There is nothing to mark as paid.' } }),
    });
    vi.stubGlobal('fetch', fetchMock);
    render(<SubstituteShare {...props} substituteCents={7500} paid={false} />);
    fireEvent.click(screen.getByRole('button', { name: 'Mark as paid' }));
    expect((await screen.findByRole('alert')).textContent).toBe('There is nothing to mark as paid.');
  });
});
