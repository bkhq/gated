import { afterEach, expect, it, vi } from 'vitest'
import { listAdminAccounts } from './accounts'

afterEach(() => vi.unstubAllGlobals())

it.each([0, 100, 101, 500, 501])('loads all %i accounts in order with the caller signal', async (count) => {
  const accounts = Array.from({ length: count }, (_, id) => ({ id }))
  const signal = new AbortController().signal
  const fetch = vi.fn(async (url: string, init: RequestInit) => {
    expect(init.signal).toBe(signal)
    const params = new URL(url, 'https://localhost').searchParams
    const size = Number(params.get('page_size') ?? 100)
    const start = (Number(params.get('page') ?? 1) - 1) * size
    return Response.json(accounts.slice(start, start + size))
  })
  vi.stubGlobal('fetch', fetch)
  expect(await listAdminAccounts(signal)).toEqual(accounts)
})

it('cancels the next page when the caller aborts', async () => {
  const controller = new AbortController()
  const fetch = vi.fn(async (_url: string, init: RequestInit) => {
    init.signal?.throwIfAborted()
    controller.abort()
    return Response.json(Array.from({ length: 500 }, (_, id) => ({ id })))
  })
  vi.stubGlobal('fetch', fetch)
  await expect(listAdminAccounts(controller.signal)).rejects.toMatchObject({ name: 'AbortError' })
})
