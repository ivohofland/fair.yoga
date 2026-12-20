import { describe, it, expect, vi, afterEach } from 'vitest';
import { render, screen, fireEvent, waitFor } from '@testing-library/react';
import { SubstituteControl, type SubstitutePreview } from './substitute-control';
import { StudioSubstituteControl } from '@/components/studio-class/studio-substitute-control';
import { routerRefresh } from '../../../tests/setup/components';

const tiered: SubstitutePreview = { kind: 'tiered', currentCents: 1250, fullCents: 4000, bookedCount: 3, currency: 'EUR' };

describe('SubstituteControl (#986)', () => {
  const fetchMock = vi.fn();

  afterEach(() => {
    fetchMock.mockReset();
    vi.unstubAllGlobals();
  });

  const ok = () => {
    fetchMock.mockResolvedValue({ ok: true });
    vi.stubGlobal('fetch', fetchMock);
  };
  const sent = (): { url: string; method: string | undefined; body: unknown } => {
    const [url, init] = fetchMock.mock.calls[0] as [string, RequestInit];
    return { url, method: init.method, body: JSON.parse(String(init.body)) };
  };
  const type = (value: string) =>
    fireEvent.change(screen.getByLabelText("Substitute's name"), { target: { value } });

  it('saves in one step when nobody will be told, trimmed, and refreshes', async () => {
    ok();
    render(<SubstituteControl classId="c-1" substituteName={null} tellCount={0} preview={tiered} />);
    fireEvent.click(screen.getByRole('button', { name: 'Add substitute teacher' }));
    type('  Sam Rivers ');
    fireEvent.click(screen.getByRole('button', { name: 'Save' }));
    await waitFor(() => expect(fetchMock).toHaveBeenCalledTimes(1));
    expect(sent()).toEqual({ url: '/api/classes/c-1/substitute', method: 'PUT', body: { name: 'Sam Rivers' } });
    await waitFor(() => expect(routerRefresh).toHaveBeenCalled());
  });

  it('asks before telling students, on a button that names the count, and Back sends nothing', async () => {
    ok();
    render(<SubstituteControl classId="c-1" substituteName={null} tellCount={8} preview={tiered} />);
    fireEvent.click(screen.getByRole('button', { name: 'Add substitute teacher' }));
    type('Sam');
    fireEvent.click(screen.getByRole('button', { name: 'Save' }));
    expect(fetchMock).not.toHaveBeenCalled();
    screen.getByText(/8 students who booked or are waiting will be told that Sam is teaching this class\./);
    fireEvent.click(screen.getByRole('button', { name: 'Back' }));
    expect(fetchMock).not.toHaveBeenCalled();
    fireEvent.click(screen.getByRole('button', { name: 'Save' }));
    fireEvent.click(screen.getByRole('button', { name: 'Save and tell 8 students' }));
    await waitFor(() => expect(fetchMock).toHaveBeenCalledTimes(1));
    expect(sent().body).toEqual({ name: 'Sam' });
  });

  it('says 1 student in the singular', () => {
    render(<SubstituteControl classId="c-1" substituteName={null} tellCount={1} preview={null} />);
    fireEvent.click(screen.getByRole('button', { name: 'Add substitute teacher' }));
    type('Sam');
    fireEvent.click(screen.getByRole('button', { name: 'Save' }));
    screen.getByRole('button', { name: 'Save and tell 1 student' });
    screen.getByText(/1 student who booked or is waiting will be told/);
  });

  it('shows the line with Change and Remove once set, and a change goes through the same second step', async () => {
    ok();
    render(<SubstituteControl classId="c-1" substituteName="Sam" tellCount={2} preview={null} />);
    screen.getByText('Substitute: Sam');
    fireEvent.click(screen.getByRole('button', { name: 'Change' }));
    expect(screen.getByLabelText("Substitute's name")).toHaveValue('Sam');
    expect(screen.getByRole('button', { name: 'Save' })).toBeDisabled();
    type('Kim');
    fireEvent.click(screen.getByRole('button', { name: 'Save' }));
    fireEvent.click(screen.getByRole('button', { name: 'Save and tell 2 students' }));
    await waitFor(() => expect(fetchMock).toHaveBeenCalledTimes(1));
    expect(sent().body).toEqual({ name: 'Kim' });
  });

  it('confirms a removal that tells students, and Keep substitute sends nothing', async () => {
    ok();
    render(<SubstituteControl classId="c-1" substituteName="Sam" tellCount={3} preview={null} />);
    fireEvent.click(screen.getByRole('button', { name: 'Remove' }));
    expect(fetchMock).not.toHaveBeenCalled();
    fireEvent.click(screen.getByRole('button', { name: 'Keep substitute' }));
    expect(fetchMock).not.toHaveBeenCalled();
    fireEvent.click(screen.getByRole('button', { name: 'Remove' }));
    fireEvent.click(screen.getByRole('button', { name: 'Remove and tell 3 students' }));
    await waitFor(() => expect(fetchMock).toHaveBeenCalledTimes(1));
    expect(sent().body).toEqual({ name: null });
  });

  it('removes in one step when nobody will be told', async () => {
    ok();
    render(<SubstituteControl classId="c-1" substituteName="Sam" tellCount={0} preview={null} />);
    fireEvent.click(screen.getByRole('button', { name: 'Remove' }));
    await waitFor(() => expect(fetchMock).toHaveBeenCalledTimes(1));
    expect(sent().body).toEqual({ name: null });
  });

  it('previews what the substitute gets now and at a full class for a tiered class', () => {
    render(<SubstituteControl classId="c-1" substituteName={null} tellCount={0} preview={tiered} />);
    fireEvent.click(screen.getByRole('button', { name: 'Add substitute teacher' }));
    expect(screen.getByText('With 3 students booked now').nextElementSibling?.textContent).toBe('€12.50');
    expect(screen.getByText('With a full class').nextElementSibling?.textContent).toBe('€40.00');
  });

  it('says it in words for a donation class, with no figure', () => {
    render(<SubstituteControl classId="c-1" substituteName={null} tellCount={0} preview={{ kind: 'donation' }} />);
    fireEvent.click(screen.getByRole('button', { name: 'Add substitute teacher' }));
    screen.getByText('The substitute gets what students give, less the room and VAT.');
    expect(screen.queryByText(/€/)).toBeNull();
  });

  it('shows the server message when the save is refused, and stays open', async () => {
    fetchMock.mockResolvedValue({
      ok: false,
      status: 409,
      json: async () => ({ error: { code: 'SUBSTITUTE_WINDOW_CLOSED', message: 'Too late to change the substitute.' } }),
    });
    vi.stubGlobal('fetch', fetchMock);
    render(<SubstituteControl classId="c-1" substituteName={null} tellCount={0} preview={null} />);
    fireEvent.click(screen.getByRole('button', { name: 'Add substitute teacher' }));
    type('Sam');
    fireEvent.click(screen.getByRole('button', { name: 'Save' }));
    expect((await screen.findByRole('alert')).textContent).toBe('Too late to change the substitute.');
    screen.getByLabelText("Substitute's name");
  });
});

describe('StudioSubstituteControl (#986)', () => {
  const fetchMock = vi.fn();

  afterEach(() => {
    fetchMock.mockReset();
    vi.unstubAllGlobals();
  });

  it('writes the name through the studio class PUT in one step, with no money shown', async () => {
    fetchMock.mockResolvedValue({ ok: true });
    vi.stubGlobal('fetch', fetchMock);
    render(<StudioSubstituteControl studioClassId="s-1" substituteName={null} />);
    fireEvent.click(screen.getByRole('button', { name: 'Add substitute teacher' }));
    expect(screen.queryByText(/€/)).toBeNull();
    fireEvent.change(screen.getByLabelText("Substitute's name"), { target: { value: 'Kim' } });
    fireEvent.click(screen.getByRole('button', { name: 'Save' }));
    await waitFor(() => expect(fetchMock).toHaveBeenCalledTimes(1));
    const [url, init] = fetchMock.mock.calls[0] as [string, RequestInit];
    expect(url).toBe('/api/studio-classes/s-1');
    expect(init.method).toBe('PUT');
    expect(JSON.parse(String(init.body))).toEqual({ substituteName: 'Kim' });
  });
});
