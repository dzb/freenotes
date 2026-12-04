import { afterEach, describe, expect, it, vi } from 'vitest';
import { createEmptyData } from '../src/renderer/lib/data';

afterEach(() => vi.unstubAllGlobals());

async function previewApi(value: string | null) {
  const getItem = () => value;
  const setItem = (_key: string, data: string) => { value = data; };
  vi.stubGlobal('window', {});
  vi.stubGlobal('localStorage', { getItem, setItem });
  return (await import('../src/renderer/lib/api')).api;
}

describe('preview storage', () => {
  it.each(['{', 'null', '{}', ''])('reports an unreadable existing notebook', async (raw) => {
    const api = await previewApi(raw);
    await expect(api.load()).rejects.toThrow();
    expect(localStorage.getItem('macnotes.data.v1')).toBe(raw);
  });

  it('allows initialization only when the key is missing', async () => {
    const api = await previewApi(null);
    expect((await api.load()).data).toBeNull();
  });

  it('preserves the newest snapshot when a flush follows a save', async () => {
    const api = await previewApi(null);
    const first = createEmptyData();
    const last = createEmptyData();
    const saving = api.save(first);
    expect(api.flush(last).ok).toBe(true);
    await saving;
    expect((await api.load()).data).toEqual(last);
  });
});
