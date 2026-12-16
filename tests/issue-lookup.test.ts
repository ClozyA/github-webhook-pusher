import {afterEach, describe, expect, it, vi} from 'vitest'
import {h} from 'koishi'
import {registerIssueLookupCommands, screenshotIssue} from '../src/commands/issue-lookup'
import type {Config} from '../src/config'

vi.mock('koishi', () => ({
  h: vi.fn(),
  Logger: vi.fn(() => ({
    error: vi.fn(),
    warn: vi.fn(),
  })),
}))

const config = {
  githubProxy: '',
  issueScreenshot: {
    enabled: true,
    timeout: 15000,
    viewportWidth: 1280,
  },
} as Config

afterEach(() => { vi.useRealTimers() })

describe('screenshotIssue', () => {
  it('reports a missing or inaccessible issue for HTTP 404', async () => {
    const screenshot = vi.fn()
    const close = vi.fn()
    const page = {
      setViewport: vi.fn(),
      goto: vi.fn().mockResolvedValue({status: () => 404}),
      waitForSelector: vi.fn(),
      evaluate: vi.fn(),
      screenshot,
      close,
    }
    const ctx = {puppeteer: {page: vi.fn().mockResolvedValue(page)}}

    await expect(screenshotIssue(ctx as any, 'AUTO-MAS-Project/AUTO-MAS', 999, config))
      .rejects
      .toThrow('该 Issue 或 PR 不存在，或当前无法访问。')
    expect(screenshot).not.toHaveBeenCalled()
    expect(close).toHaveBeenCalledOnce()
  })

  it('does not retry HTTP 403', async () => {
    const screenshot = vi.fn()
    const close = vi.fn()
    const page = {
      setViewport: vi.fn(),
      goto: vi.fn().mockResolvedValue({
        status: () => 403,
      }),
      waitForSelector: vi.fn(),
      evaluate: vi.fn(),
      screenshot,
      close,
    }
    const ctx = {
      puppeteer: {
        page: vi.fn().mockResolvedValue(page),
      },
    }

    await expect(screenshotIssue(ctx as any, 'AUTO-MAS-Project/AUTO-MAS', 166, config))
      .rejects
      .toThrow('HTTP 403')
    expect(screenshot).not.toHaveBeenCalled()
    expect(close).toHaveBeenCalledOnce()
  })
})

describe('registerIssueLookupCommands', () => {
  function createCommandChain() {
    const chain = {
      usage: vi.fn(() => chain),
      example: vi.fn(() => chain),
      action: vi.fn(() => chain),
    }
    return chain
  }

  function createCtx(page?: any) {
    const middleware = vi.fn()
    const ctx = {
      command: vi.fn(() => createCommandChain()),
      middleware,
      puppeteer: page
        ? {
          page: vi.fn().mockResolvedValue(page),
        }
        : undefined,
    }
    return ctx
  }

  it('reopens the page after DNS and content timeouts and sends one screenshot', async () => {
    vi.useFakeTimers()
    vi.mocked(h).mockReturnValue('image-element' as any)
    const pages = Array.from({length: 3}, () => ({
      setViewport: vi.fn(),
      goto: vi.fn().mockResolvedValue({status: () => 200}),
      waitForSelector: vi.fn().mockResolvedValue(undefined),
      evaluate: vi.fn().mockResolvedValue(undefined),
      screenshot: vi.fn().mockResolvedValue(Buffer.from('png')),
      close: vi.fn(),
    }))
    pages[0].goto.mockRejectedValueOnce(new Error('net::ERR_NAME_NOT_RESOLVED at https://github.com/owner/repo/issues/2580'))
    pages[1].waitForSelector.mockRejectedValueOnce(Object.assign(new Error(), {name: 'TimeoutError'}))
    const ctx = createCtx(pages[2])
    ctx.puppeteer!.page.mockResolvedValueOnce(pages[0]).mockResolvedValueOnce(pages[1])
    registerIssueLookupCommands(ctx as any, config)
    const session = {content: 'https://github.com/owner/repo/issues/2580', send: vi.fn().mockResolvedValue(undefined)}
    const result = ctx.middleware.mock.calls[0][0](session, vi.fn())
    await vi.advanceTimersByTimeAsync(999)
    expect(pages[0].close).toHaveBeenCalledOnce()
    expect(ctx.puppeteer!.page).toHaveBeenCalledTimes(1)
    await vi.advanceTimersByTimeAsync(3000)
    expect(pages[1].close).toHaveBeenCalledOnce()
    expect(ctx.puppeteer!.page).toHaveBeenCalledTimes(2)
    await vi.advanceTimersByTimeAsync(1)
    await result
    expect(pages[2].close).toHaveBeenCalledOnce()
    expect(session.send.mock.calls).toEqual([['正在截图...'], ['image-element']])
  })

  it.each([502, 503, 504])('stops after three HTTP %i responses and links the original PR files', async status => {
    vi.useFakeTimers()
    const page = {setViewport: vi.fn(), goto: vi.fn().mockResolvedValue({status: () => status}), close: vi.fn()}
    const ctx = createCtx(page)
    registerIssueLookupCommands(ctx as any, {...config, githubProxy: 'https://proxy.example'})
    const session = {content: 'https://github.com/owner/repo/pull/2580/files', send: vi.fn().mockResolvedValue(undefined)}
    const result = ctx.middleware.mock.calls[0][0](session, vi.fn())
    await vi.advanceTimersByTimeAsync(4000)
    await result
    expect(ctx.puppeteer!.page).toHaveBeenCalledTimes(3)
    expect(page.close).toHaveBeenCalledTimes(3)
    expect(session.send).toHaveBeenCalledTimes(2)
    expect(session.send).toHaveBeenLastCalledWith(expect.stringContaining(`HTTP ${status}（已尝试 3 次）\n${session.content}`))
  })

  it('screenshots the first GitHub issue URL without requiring an issue binding', async () => {
    vi.mocked(h).mockReturnValue('image-element' as any)
    const page = {
      setViewport: vi.fn(),
      goto: vi.fn().mockResolvedValue({
        status: () => 200,
      }),
      waitForSelector: vi.fn().mockResolvedValue(undefined),
      evaluate: vi.fn().mockResolvedValue(undefined),
      screenshot: vi.fn().mockResolvedValue(Buffer.from('png')),
      close: vi.fn(),
    }
    const ctx = createCtx(page)
    registerIssueLookupCommands(ctx as any, config)
    const handler = ctx.middleware.mock.calls[0][0]
    const next = vi.fn()
    const session = {
      content: '看看这个 https://github.com/AUTO-MAS-Project/AUTO-MAS/issues/212 后面还有 https://github.com/other/repo/issues/1',
      platform: 'qq',
      channelId: '123',
      send: vi.fn(),
    }

    await handler(session, next)

    expect(next).not.toHaveBeenCalled()
    expect(page.goto).toHaveBeenCalledWith('https://github.com/AUTO-MAS-Project/AUTO-MAS/issues/212', {
      waitUntil: 'domcontentloaded',
      timeout: 15000,
    })
    expect(page.waitForSelector).toHaveBeenCalledWith(
      'main h1, .js-issue-title, .gh-header-title, [data-testid="issue-title"]',
      {timeout: 5000}
    )
    expect(page.evaluate.mock.calls[0][1]).toBe(500)
    expect(session.send).toHaveBeenCalledWith('image-element')
  })

  it('allows later middleware to handle a link when screenshots are disabled', async () => {
    const ctx = createCtx()
    registerIssueLookupCommands(ctx as any, {
      ...config,
      issueScreenshot: {
        ...config.issueScreenshot,
        enabled: false,
      },
    })
    const handler = ctx.middleware.mock.calls[0][0]
    const next = vi.fn()
    const session = {
      content: 'https://github.com/AUTO-MAS-Project/AUTO-MAS/pull/212',
      platform: 'qq',
      channelId: '123',
      send: vi.fn(),
    }

    await handler(session, next)

    expect(next).toHaveBeenCalledOnce()
    expect(session.send).not.toHaveBeenCalled()
  })

  it('opens a normal PR directly and waits for the visible additions and deletions', async () => {
    vi.mocked(h).mockReturnValue('image-element' as any)
    let statsReady!: () => void
    const ready = new Promise<{dispose(): Promise<void>}>(resolve => {
      statsReady = () => resolve({dispose: vi.fn().mockResolvedValue(undefined)})
    })
    const waitForFunction = vi.fn((_condition: (selector: string) => boolean, _options: unknown, _selector: string) => ready)
    const page = {
      setViewport: vi.fn(),
      goto: vi.fn().mockResolvedValue({
        status: () => 200,
      }),
      waitForSelector: vi.fn().mockResolvedValue(undefined),
      waitForFunction,
      evaluate: vi.fn().mockResolvedValue(undefined),
      screenshot: vi.fn().mockResolvedValue(new Uint8Array([112, 110, 103])),
      close: vi.fn(),
    }
    const get = vi.fn()
    const ctx = {...createCtx(page), http: {get}}
    registerIssueLookupCommands(ctx as any, config)
    const handler = ctx.middleware.mock.calls[0][0]
    const session = {
      content: 'https://github.com/AUTO-MAS-Project/AUTO-MAS-Runtime/pull/64',
      platform: 'qq',
      channelId: '123',
      send: vi.fn(),
    }

    const pending = handler(session, vi.fn())
    await vi.waitFor(() => expect(waitForFunction).toHaveBeenCalledOnce())

    expect(page.goto).toHaveBeenCalledWith('https://github.com/AUTO-MAS-Project/AUTO-MAS-Runtime/pull/64', {
      waitUntil: 'domcontentloaded',
      timeout: 15000,
    })
    const [condition, , selector] = waitForFunction.mock.calls[0]
    const stats = {
      closest: () => null,
      getBoundingClientRect: () => ({width: 100, height: 18}),
      innerText: '',
    }
    vi.stubGlobal('document', {querySelectorAll: () => [stats]})
    vi.stubGlobal('getComputedStyle', () => ({visibility: 'visible'}))
    try {
      expect(selector).toContain('diffStat__')
      expect(condition(selector)).toBe(false)
      expect(page.screenshot).not.toHaveBeenCalled()
      stats.innerText = '+433 -12'
      expect(condition(selector)).toBe(true)
    } finally {
      vi.unstubAllGlobals()
      statsReady()
      await pending
    }
    expect(get).not.toHaveBeenCalled()
    expect(h).toHaveBeenCalledWith('image', {url: 'data:image/png;base64,cG5n'})
    expect(session.send).toHaveBeenCalledWith('image-element')
  })

  it('uses verified PR counts when GitHub still shows the placeholder', async () => {
    const evaluate = vi.fn().mockResolvedValue(undefined)
      .mockResolvedValueOnce(undefined)
      .mockResolvedValueOnce(false)
      .mockResolvedValueOnce(true)
    const page = {
      setViewport: vi.fn(),
      goto: vi.fn().mockResolvedValue({status: () => 200}),
      waitForSelector: vi.fn().mockResolvedValue(undefined),
      waitForFunction: vi.fn().mockRejectedValue(new Error('statistics timed out')),
      evaluate,
      screenshot: vi.fn().mockResolvedValue(Buffer.from('png')),
      close: vi.fn(),
    }
    const get = vi.fn().mockResolvedValue({additions: 433, deletions: 12})
    const ctx = {...createCtx(page), http: {get}}

    await screenshotIssue(ctx as any, 'AUTO-MAS-Project/AUTO-MAS-Runtime', 64, config, 'pull')

    expect(get).toHaveBeenCalledWith('https://api.github.com/repos/AUTO-MAS-Project/AUTO-MAS-Runtime/pulls/64', expect.anything())
    expect(evaluate.mock.calls[2][1]).toEqual({additions: 433, deletions: 12})
    expect(evaluate.mock.invocationCallOrder[2]).toBeLessThan(page.screenshot.mock.invocationCallOrder[0])
  })

  it('sends a screenshot for a bound PR number when both statistics sources fail', async () => {
    vi.mocked(h).mockReturnValue('image-element' as any)
    const repo = 'AUTO-MAS-Project/AUTO-MAS'
    const page = {
      setViewport: async () => {},
      goto: vi.fn(async () => ({status: () => 200, url: () => `https://github.com/${repo}/pull/2259`})),
      waitForSelector: async () => {},
      waitForFunction: async () => { throw new Error('statistics timed out') },
      evaluate: async () => {},
      screenshot: vi.fn(async () => Buffer.from('png')),
      close: vi.fn(),
    }
    const get = vi.fn(async () => { throw new Error('unavailable') })
    const ctx = {
      ...createCtx(page),
      database: {get: vi.fn(async () => [{repo}])},
      http: {get},
    }
    registerIssueLookupCommands(ctx as any, config)
    const handler = ctx.middleware.mock.calls[0][0]
    const session = {content: '#2259', platform: 'qq', channelId: '123', send: vi.fn()}

    await handler(session, vi.fn())

    expect(page.goto).toHaveBeenCalledWith(`https://github.com/${repo}/issues/2259`, expect.anything())
    expect(get).toHaveBeenCalledWith(`https://api.github.com/repos/${repo}/pulls/2259`, expect.anything())
    expect(page.screenshot).toHaveBeenCalledOnce()
    expect(page.close).toHaveBeenCalledOnce()
    expect(session.send.mock.calls).toEqual([['image-element']])
  })

  it('still captures the page when inserting the API statistics fails', async () => {
    const evaluate = vi.fn(async (): Promise<boolean | undefined> => undefined)
      .mockResolvedValueOnce(undefined)
      .mockResolvedValueOnce(false)
      .mockRejectedValueOnce(new Error('DOM changed'))
    const page = {
      setViewport: async () => {},
      goto: async () => ({status: () => 200}),
      waitForSelector: async () => {},
      waitForFunction: async () => { throw new Error('statistics timed out') },
      evaluate,
      screenshot: vi.fn(async () => Buffer.from('png')),
      close: vi.fn(),
    }
    const ctx = {...createCtx(page), http: {get: async () => ({additions: 844, deletions: 63})}}

    await expect(screenshotIssue(ctx as any, 'AUTO-MAS-Project/AUTO-MAS', 2259, config, 'pull'))
      .resolves.toEqual(Buffer.from('png'))
    expect(page.screenshot).toHaveBeenCalledOnce()
  })

  it('retrieves the raw PR diff through the proxy and renders it before taking a screenshot', async () => {
    vi.mocked(h).mockReturnValue('image-element' as any)
    let markDiffReady!: (diff: string) => void
    const diffReady = new Promise<string>(resolve => { markDiffReady = resolve })
    const text = vi.fn(() => diffReady)
    const page = {
      setViewport: vi.fn(),
      goto: vi.fn().mockResolvedValue({status: () => 200, text}),
      setContent: vi.fn().mockResolvedValue(undefined),
      screenshot: vi.fn().mockResolvedValue(Buffer.from('png')),
      close: vi.fn(),
    }
    const ctx = createCtx(page)
    registerIssueLookupCommands(ctx as any, {...config, githubProxy: 'https://proxy.example/'})
    const handler = ctx.middleware.mock.calls[0][0]
    const session = {
      content: '看看 https://github.com/owner/repo/pull/212/files。',
      send: vi.fn(),
    }

    const pending = handler(session, vi.fn())
    await vi.waitFor(() => {
      expect(text).toHaveBeenCalledOnce()
    })
    expect(page.goto).toHaveBeenCalledWith('https://proxy.example/owner/repo/pull/212.diff', {
      waitUntil: 'domcontentloaded',
      timeout: 15000,
    })
    expect(page.screenshot).not.toHaveBeenCalled()

    markDiffReady('diff --git a/test.ts b/test.ts\n+<script>alert(1)</script>\ndiff --git a/another.ts b/another.ts\n+another change\n')
    await pending

    expect(page.setContent).toHaveBeenCalledWith(expect.stringContaining('&lt;script&gt;'), {
      waitUntil: 'load',
      timeout: 15000,
    })
    expect(page.setContent.mock.calls[0][0]).toContain('another change')
    expect(page.screenshot).toHaveBeenCalledOnce()
    expect(session.send).toHaveBeenCalledWith('image-element')
  })

  it('rejects a proxy error page returned in place of a diff', async () => {
    const page = {
      setViewport: vi.fn(),
      goto: vi.fn().mockResolvedValue({status: () => 200, text: async () => '<html>Proxy error</html>'}),
      screenshot: vi.fn(),
      close: vi.fn(),
    }
    const ctx = createCtx(page)
    registerIssueLookupCommands(ctx as any, config)
    const handler = ctx.middleware.mock.calls[0][0]
    const session = {
      content: 'https://github.com/owner/repo/pull/212/files',
      send: vi.fn(),
    }

    await handler(session, vi.fn())

    expect(page.screenshot).not.toHaveBeenCalled()
    expect(page.close).toHaveBeenCalledOnce()
    expect(session.send).toHaveBeenCalledWith('❌ 获取 PR #212 失败: 未获取到 PR 的原始 diff，请打开原链接查看 Files changed。')
  })
})
