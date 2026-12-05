import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest'

const { githubGet, kyCreate } = vi.hoisted(() => ({
  githubGet: vi.fn(),
  kyCreate: vi.fn(),
}))

vi.mock('ky', () => ({
  default: { create: kyCreate, get: vi.fn() },
}))

const HOUR = 60 * 60 * 1000
let api: typeof import('../useApi')

function release(
  overrides: Partial<{
    tag_name: string
    body: string | null
    assets: { name: string }[]
    published_at: string
    draft: boolean
    prerelease: boolean
  }> = {},
) {
  return {
    tag_name: 'v1.0.0',
    body: 'notes',
    assets: [] as { name: string }[],
    published_at: '2026-06-24T17:02:10Z',
    draft: false,
    prerelease: false,
    ...overrides,
  }
}

function responseJson(value: unknown) {
  return { json: vi.fn().mockResolvedValue(value) }
}

describe('composables/useApi release helpers', () => {
  beforeEach(async () => {
    sessionStorage.clear()
    vi.resetModules()
    vi.clearAllMocks()
    delete (
      window as unknown as {
        __METACUBEXD_CONFIG__?: { githubToken?: string }
      }
    ).__METACUBEXD_CONFIG__
    delete (window as unknown as { metacubexd?: { githubToken?: string } })
      .metacubexd
    kyCreate.mockReturnValue({ get: githubGet })
    api = await import('../useApi')
  })

  afterEach(() => {
    vi.restoreAllMocks()
  })

  it('uses the runtime GitHub token and media type headers when configured (#2135)', async () => {
    ;(
      window as unknown as {
        __METACUBEXD_CONFIG__: { githubToken: string }
      }
    ).__METACUBEXD_CONFIG__ = { githubToken: 'runtime-token' }
    githubGet.mockReturnValue(responseJson([release()]))

    await api.frontendReleaseAPI('v1.0.0')

    const options = kyCreate.mock.calls[0]?.[0] as { headers: Headers }
    expect(options.headers.get('Accept')).toBe('application/vnd.github+json')
    expect(options.headers.get('Authorization')).toBe('Bearer runtime-token')
  })

  it('keeps GitHub release requests anonymous when no token is configured', async () => {
    githubGet.mockReturnValue(responseJson([release()]))

    await api.frontendReleaseAPI('v1.0.0')

    const options = kyCreate.mock.calls[0]?.[0] as { headers: Headers }
    expect(options.headers.get('Accept')).toBe('application/vnd.github+json')
    expect(options.headers.has('Authorization')).toBe(false)
  })

  it('shares one request between a concurrent update check and changelog list', async () => {
    githubGet.mockReturnValue(responseJson([release({ tag_name: 'v1.1.0' })]))

    const [frontend, frontendList] = await Promise.all([
      api.frontendReleaseAPI('v1.0.0'),
      api.fetchFrontendReleasesAPI('v1.0.0'),
    ])

    expect(githubGet).toHaveBeenCalledOnce()
    expect(githubGet).toHaveBeenCalledWith(
      'repos/MetaCubeX/metacubexd/releases?per_page=20',
      {
        cache: 'reload',
        retry: 0,
      },
    )
    expect(frontend).toEqual({ isUpdateAvailable: true, changelog: 'notes' })
    expect(frontendList[0]?.version).toBe('v1.1.0')

    await api.frontendReleaseAPI('v1.1.0')
    expect(githubGet).toHaveBeenCalledOnce()
  })

  it('survives reloads and refreshes exactly one hour after the original fetch', async () => {
    const now = vi.spyOn(Date, 'now').mockReturnValue(100_000)
    githubGet.mockReturnValue(responseJson([release()]))
    await api.frontendReleaseAPI('v1.0.0')

    vi.resetModules()
    api = await import('../useApi')
    now.mockReturnValue(100_000 + HOUR - 1)
    await api.frontendReleaseAPI('v1.0.0')
    expect(githubGet.mock.calls.map(([, options]) => options.cache)).toEqual([
      'reload',
      'force-cache',
    ])

    vi.resetModules()
    api = await import('../useApi')
    now.mockReturnValue(100_000 + HOUR)
    githubGet.mockReturnValue(responseJson([release({ tag_name: 'v1.1.0' })]))
    expect((await api.frontendReleaseAPI('v1.0.0')).isUpdateAvailable).toBe(
      true,
    )
    expect(githubGet.mock.calls.map(([, options]) => options.cache)).toEqual([
      'reload',
      'force-cache',
      'reload',
    ])
  })

  it('waits for the GitHub rate limit reset across requests', async () => {
    const now = vi.spyOn(Date, 'now').mockReturnValue(100_000)
    const error = {
      response: new Response(null, {
        status: 403,
        headers: {
          'x-ratelimit-remaining': '0',
          'x-ratelimit-reset': '3600',
        },
      }),
    }
    githubGet.mockReturnValueOnce({ json: () => Promise.reject(error) })
    await expect(api.frontendReleaseAPI('v1.0.0')).rejects.toBe(error)
    now.mockReturnValue(3_599_999)
    await expect(api.fetchFrontendReleasesAPI('v1.0.0', 30)).rejects.toBe(error)
    expect(githubGet).toHaveBeenCalledOnce()
    now.mockReturnValue(3_600_000)
    githubGet.mockReturnValue(
      responseJson([
        release({ tag_name: 'LightGBM-Model' }),
        release({ tag_name: 'v2.0.0' }),
      ]),
    )
    expect((await api.frontendReleaseAPI('v1.0.0')).isUpdateAvailable).toBe(
      true,
    )
  })

  it('clears failed in-flight requests so a later attempt can recover', async () => {
    const error = new Error('403')
    githubGet.mockReturnValueOnce({ json: () => Promise.reject(error) })

    const failures = await Promise.allSettled([
      api.frontendReleaseAPI('v1.0.0'),
      api.fetchFrontendReleasesAPI('v1.0.0'),
    ])
    expect(failures.every((result) => result.status === 'rejected')).toBe(true)
    expect(githubGet).toHaveBeenCalledOnce()

    githubGet.mockReturnValue(responseJson([release()]))
    await api.frontendReleaseAPI('v1.0.0')
    expect(githubGet).toHaveBeenCalledTimes(2)
  })

  it('skips drafts and prereleases when checking stable updates', async () => {
    githubGet.mockReturnValue(
      responseJson([
        { ...release({ tag_name: 'v3.0.0', draft: true }), published_at: null },
        release({ tag_name: 'v2.0.0-beta', prerelease: true }),
        release({ tag_name: 'v1.0.0' }),
      ]),
    )

    expect((await api.frontendReleaseAPI('v1.0.0')).isUpdateAvailable).toBe(
      false,
    )
    expect(
      (await api.fetchFrontendReleasesAPI('v1.0.0')).map((r) => r.version),
    ).toEqual(['v2.0.0-beta', 'v1.0.0'])
  })

  it('caches the latest stable lookup when the first page only contains prereleases', async () => {
    githubGet
      .mockReturnValueOnce(responseJson([release({ prerelease: true })]))
      .mockReturnValueOnce(responseJson(release({ tag_name: 'v1.1.0' })))

    expect((await api.frontendReleaseAPI('v1.0.0')).isUpdateAvailable).toBe(
      true,
    )
    await api.frontendReleaseAPI('v1.0.0')
    expect(githubGet).toHaveBeenCalledTimes(2)
    expect(githubGet).toHaveBeenLastCalledWith(
      'repos/MetaCubeX/metacubexd/releases/latest',
      { cache: 'reload', retry: 0 },
    )
  })

  it('limits changelog lists and handles releases without notes', async () => {
    githubGet.mockReturnValue(
      responseJson([release({ body: null }), release({ tag_name: 'v0.9.0' })]),
    )

    const list = await api.fetchFrontendReleasesAPI('v1.0.0', 1)
    expect(list).toHaveLength(1)
    expect(list[0]?.changelog).toBe('')
    expect((await api.frontendReleaseAPI('v1.0.0')).changelog).toBe('')
    expect(githubGet).toHaveBeenCalledOnce()
  })
})
