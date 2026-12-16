import {Context, h, Logger, type Session} from 'koishi'
import {Config} from '../config'
import {isValidRepoFormat} from '../repository'
import {getIssueBinding, removeIssueBinding, setIssueBinding} from '../repository'

const ISSUE_NUMBER_RE = /^#(\d+)$/
const GITHUB_ISSUE_URL_RE = /https:\/\/github\.com\/([A-Za-z0-9_.-]+\/[A-Za-z0-9_.-]+)\/(issues|pull)\/(\d+)(\/files)?(?=$|[/?#\s<)\]}>.,，。:：;；!！?？])/i
const ISSUE_TITLE_SELECTOR = 'main h1, .js-issue-title, .gh-header-title, [data-testid="issue-title"]'
const CONTENT_READY_TIMEOUT = 5000
const RESOURCE_READY_TIMEOUT = 500
const PR_STATS_READY_TIMEOUT = 2000
const PR_STATS_API_TIMEOUT = 1500
const PR_STATS_SELECTOR = '#diffstat, .diffstat, [class*="diffStat__"], [aria-label^="Lines changed:" i]'
const MAX_DIFF_LINES = 180
const logger = new Logger('github-issue-lookup')

type IssueView = 'discussion' | 'pull' | 'files'

function buildIssueUrl(repo: string, number: number, proxyUrl: string, view: IssueView = 'discussion'): string {
  const base = proxyUrl ? proxyUrl.replace(/\/$/, '') : 'https://github.com'
  const path = view === 'discussion' ? `issues/${number}` : `pull/${number}${view === 'files' ? '/files' : ''}`
  return `${base}/${repo}/${path}`
}

interface IssueReference {
  repo: string
  number: number
  view: IssueView
}

function parseGitHubIssueUrl(content: string): IssueReference | null {
  const m = GITHUB_ISSUE_URL_RE.exec(content)
  if (!m) return null
  return {
    repo: m[1],
    number: parseInt(m[3], 10),
    view: m[2].toLowerCase() === 'pull' ? (m[4] ? 'files' : 'pull') : 'discussion',
  }
}

function pullStatsVisible(selector: string): boolean {
  return Array.from(document.querySelectorAll<HTMLElement>(selector)).some(element => {
    if (element.closest('article, .timeline-comment, .markdown-body, [id^="issuecomment-"], [id^="pullrequestreview-"], [id^="diff-"]')) return false
    const box = element.getBoundingClientRect()
    if (box.width <= 1 || box.height <= 1 || getComputedStyle(element).visibility !== 'visible') return false
    const text = element.innerText
    return /\+\s*\d/.test(text) && /[-−]\s*\d/.test(text)
  })
}

interface PullStats {
  additions: number
  deletions: number
}

async function getPullStats(ctx: Context, repo: string, number: number, timeout: number): Promise<PullStats | undefined> {
  const url = `https://api.github.com/repos/${repo}/pulls/${number}`
  const options = {
    headers: {accept: 'application/vnd.github+json'},
    signal: AbortSignal.timeout(timeout),
  }
  const stats: Partial<PullStats> | undefined = ctx.http
    ? await ctx.http.get(url, options)
    : await fetch(url, options).then(response => response.ok ? response.json() : undefined)
  if (stats?.additions === undefined || stats.deletions === undefined) return undefined
  const {additions, deletions} = stats
  if (Number.isSafeInteger(additions) && additions >= 0 && Number.isSafeInteger(deletions) && deletions >= 0) {
    return {additions, deletions}
  }
  return undefined
}

function renderDiff(repo: string, number: number, diff: string, viewportWidth: number): string {
  const escape = (value: string) => value.replace(/&/g, '&amp;').replace(/</g, '&lt;').replace(/>/g, '&gt;')
  const columns = Math.max(20, Math.floor((viewportWidth - 88) / 9))
  const lines = diff.split('\n', MAX_DIFF_LINES + 2)
  if (lines.at(-1) === '') lines.pop()

  let clippedLine = false
  const rows = lines.slice(0, MAX_DIFF_LINES).map(line => {
    const prefix = line[0]
    const style = line.startsWith('diff --git ') || prefix === '@' ? 'header'
      : prefix === '+' ? 'addition' : prefix === '-' ? 'deletion' : ''
    const display = line.replace(/\t/g, '    ')
    if (display.length > columns) clippedLine = true
    return `<div class="${style}">${escape(display.slice(0, columns))}${display.length > columns ? '…' : ''}</div>`
  }).join('')
  const source = `https://github.com/${repo}/pull/${number}/files`
  const truncated = lines.length > MAX_DIFF_LINES || clippedLine
  return `<!doctype html><html lang="zh-CN"><meta charset="utf-8"><style>
    body { margin: 32px; color: #182235; background: #fff; font: 16px system-ui, sans-serif; }
    h1 { font-size: 24px; margin: 0 0 8px; } p { color: #42536a; margin: 8px 0 16px; }
    pre { white-space: pre; overflow: hidden; margin: 0; border: 1px solid #d5dce5;
      font: 14px/1.45 ui-monospace, Consolas, monospace; tab-size: 4; }
    pre div { min-height: 1.45em; padding: 0 10px; }
    .header { background: #edf2fb; color: #164982; }
    .addition { background: #eaf8ef; color: #146935; }
    .deletion { background: #fff0ee; color: #952d22; }
  </style><h1>${escape(repo)} · PR #${number}</h1>
  <p>${escape(source)}${truncated ? ' · 预览已截断，完整 diff 请打开原链接' : ''}</p>
  ${rows ? `<pre>${rows}</pre>` : '<p>此 PR 没有可显示的差异。</p>'}</html>`
}

const RETRY_DELAYS = [1000, 3000]
class RetryablePageError extends Error {}

function isRetryable(error: unknown): error is Error {
  return error instanceof Error && (
    error instanceof RetryablePageError || error.name === 'TimeoutError' ||
    /net::ERR_(?:NAME_NOT_RESOLVED|DNS_TIMED_OUT|CONNECTION_RESET|CONNECTION_TIMED_OUT|TIMED_OUT|CONNECTION_CLOSED|NETWORK_CHANGED)\b/.test(error.message)
  )
}

export async function screenshotIssue(
  ctx: Context,
  repo: string,
  number: number,
  config: Config,
  view: IssueView = 'discussion'
): Promise<Buffer | null> {
  for (let attempt = 0; ; attempt++) {
    try {
      return await screenshotOnce(ctx, repo, number, config, view)
    } catch (error) {
      if (!isRetryable(error)) throw error
      const delay = RETRY_DELAYS[attempt]
      if (delay === undefined) {
        const link = buildIssueUrl(repo, number, '', view)
        const reason = error.message.replace(/ at https?:\/\/\S+$/, '')
        throw new Error(`${reason}（已尝试 ${attempt + 1} 次）\n${link}`)
      }
      logger.warn(`截图 ${repo}#${number} 第 ${attempt + 1} 次失败，${delay}ms 后重试: ${error.message}`)
      await new Promise(resolve => setTimeout(resolve, delay))
    }
  }
}

async function screenshotOnce(
  ctx: Context,
  repo: string,
  number: number,
  config: Config,
  view: IssueView
): Promise<Buffer | null> {
  const puppet = (ctx as any).puppeteer
  if (!puppet) return null

  const url = buildIssueUrl(repo, number, config.githubProxy, view)
  const sourceUrl = view === 'files' ? url.replace(/\/files$/, '.diff') : url
  const width = config.issueScreenshot.viewportWidth || 1280
  const timeout = config.issueScreenshot.timeout || 15000

  const page = await puppet.page()
  const started = performance.now()
  try {
    await page.setViewport({width, height: 900})
    const response = await page.goto(sourceUrl, {waitUntil: 'domcontentloaded', timeout})
    if (!response) {
      throw new Error('页面加载失败: 未获取到 HTTP 响应')
    }
    const status = response.status()
    if (status === 404) {
      throw new Error('该 Issue 或 PR 不存在，或当前无法访问。')
    }
    if ([502, 503, 504].includes(status)) throw new RetryablePageError(`页面加载失败: HTTP ${status}`)
    if (status >= 400) throw new Error(`页面加载失败: HTTP ${status}`)

    if (view === 'files') {
      const diff: string = await response.text()
      if (diff.trim() && !diff.startsWith('diff --git ')) {
        throw new Error('未获取到 PR 的原始 diff，请打开原链接查看 Files changed。')
      }
      await page.goto('about:blank', {waitUntil: 'domcontentloaded', timeout})
      await page.setContent(renderDiff(repo, number, diff, width), {waitUntil: 'load', timeout})
      return Buffer.from(await page.screenshot({type: 'png', fullPage: true}))
    }

    await page.waitForSelector(ISSUE_TITLE_SELECTOR, {
      timeout: Math.min(timeout, CONTENT_READY_TIMEOUT),
    }).catch((error: unknown) => {
      if (!(error instanceof Error && error.name === 'TimeoutError')) throw error
      throw new RetryablePageError('Issue 内容加载超时，请检查网络或 GitHub 代理。')
    })

    const prepareImages = page.evaluate(async (resourceReadyTimeout: number) => {
      const imgs = Array.from(document.querySelectorAll<HTMLImageElement>(
        '.markdown-body img, [data-testid="issue-body"] img, [data-testid="comment-body"] img'
      )).filter(img => !img.complete && img.getClientRects().length > 0)
      if (!imgs.length) return
      const imagesReady = Promise.all(imgs.map(img => {
        return new Promise<void>(resolve => {
          img.addEventListener('load', () => resolve(), {once: true})
          img.addEventListener('error', () => resolve(), {once: true})
          img.loading = 'eager'
          if (img.complete) resolve()
        })
      }))
      const timeoutReached = new Promise<void>(resolve => setTimeout(resolve, resourceReadyTimeout))
      await Promise.race([imagesReady, timeoutReached])
    }, RESOURCE_READY_TIMEOUT).catch(() => {})

    const preparePullStats = async () => {
      const remaining = () => Math.max(1, Math.ceil(timeout - (performance.now() - started)))
      const ready = await page.waitForFunction(pullStatsVisible, {
        timeout: Math.min(PR_STATS_READY_TIMEOUT, remaining()),
        polling: 50,
      }, PR_STATS_SELECTOR).then(async (handle: {dispose(): Promise<void>}) => {
        await handle.dispose()
        return true
      }).catch(() => false)

      if (!ready) {
        const stats = await getPullStats(ctx, repo, number, Math.min(PR_STATS_API_TIMEOUT, remaining()))
        if (stats && !(await page.evaluate(pullStatsVisible, PR_STATS_SELECTOR))) {
          await page.evaluate(({additions, deletions}: PullStats) => {
            const tabs = document.querySelector('#prs-files-anchor-tab, .tabnav a[href$="/files"]')?.closest('nav, .tabnav')
            const anchor = tabs
              ?? document.querySelector('main h1, .gh-header-title, [data-testid="issue-title"]')
            if (!anchor) return
            const summary = document.createElement('div')
            summary.style.cssText = 'display:flex;align-items:center;gap:8px;padding:6px 0;font-size:14px;font-weight:600'
            summary.setAttribute('aria-label', `Lines changed: ${additions} additions & ${deletions} deletions`)
            const added = document.createElement('span')
            added.style.color = 'var(--fgColor-success, #1a7f37)'
            added.textContent = `+${additions}`
            const removed = document.createElement('span')
            removed.style.color = 'var(--fgColor-danger, #cf222e)'
            removed.textContent = `−${deletions}`
            summary.append(added, removed)
            const placeholder = tabs?.parentElement?.querySelector('[class*="diffStat"][class*="skeleton" i], [class*="diffStat"] [class*="skeleton" i]')
            if (placeholder) {
              placeholder.replaceWith(summary)
            } else {
              anchor.insertAdjacentElement('afterend', summary)
            }
          }, stats)
        }
      }
    }
    const isPull = view === 'pull' || /\/pull\/\d+\/?(?:[?#]|$)/.test(response.url?.() ?? '')
    if (isPull) {
      await preparePullStats().catch(error => {
        if (config.debug) logger.debug(`截图 ${repo}#${number} 未能补充 PR 增删行数: ${error}`)
      })
    }
    await prepareImages

    // 隐藏与 issue/PR 内容无关的页面元素
    await page.evaluate(() => {
      const hide = (sel: string) => {
        document.querySelectorAll<HTMLElement>(sel).forEach(el => { el.style.display = 'none' })
      }
      hide('[data-testid="site-header"]')         // 新版已登录顶部导航
      hide('.AppHeader')                           // 新版已登录顶部导航（备用）
      hide('.HeaderMktg')                          // 未登录营销顶部导航
      hide('[class*="SignedOutBanner"]')           // 未登录横幅（CSS Module 类名）
      hide('[class*="menuActionsContainer"]')     // issue 头部操作按钮区（New issue、Copy link）
      hide('nav.js-repo-nav')                     // 仓库 tabs 导航栏
      hide('[data-testid="issue-viewer-metadata-container"]') // 新版右侧 metadata
      hide('.prc-PageLayout-PaneWrapper-pHPop')   // PR 右侧侧边栏（Reviewers/Labels 等）
      hide('#partial-discussion-sidebar')          // 旧版右侧侧边栏
      hide('#issue-comment-box')                   // 底部登录提示评论框
      hide('footer')
      hide('.footer')
    }).catch(() => {})

    // 全页截图
    const captureStarted = performance.now()
    const image = Buffer.from(await page.screenshot({type: 'png', fullPage: true}))
    if (config.debug) {
      logger.debug(`截图 ${repo}#${number} 准备 ${Math.round(captureStarted - started)}ms，生成 PNG ${Math.round(performance.now() - captureStarted)}ms`)
    }
    return image
  } finally {
    await page.close()
  }
}

async function screenshotWithProgress(session: Session, ctx: Context, repo: string, number: number, config: Config, view?: IssueView) {
  let progress: Promise<unknown> | undefined
  const timer = setTimeout(() => { progress = session.send('正在截图...').catch(() => {}) }, 650)
  try {
    return await screenshotIssue(ctx, repo, number, config, view)
  } finally {
    clearTimeout(timer)
    await progress
  }
}

const ADMIN_AUTHORITY = 3

export function registerIssueLookupCommands(ctx: Context, config: Config) {
  // gh.bind <repo> - 为当前会话绑定仓库
  ctx.command('gh.bind <repo:string>', '绑定 Issues 查询仓库')
    .usage('gh.bind owner/repo')
    .example('gh.bind AUTO-MAS-Project/AUTO-MAS')
    .action(async ({session}, repo) => {
      if (!session) return '❌ 无法获取会话信息'
      const user = session.user as any
      if ((user?.authority ?? 0) < ADMIN_AUTHORITY) return '❌ 权限不足，需要管理员权限'
      if (!repo) return '❌ 请指定仓库名，格式: owner/repo'
      if (!isValidRepoFormat(repo)) return '❌ 仓库格式错误，请使用 owner/repo 格式'

      await setIssueBinding(ctx, {
        platform: session.platform as string,
        channelId: session.channelId as string,
        guildId: session.guildId ?? undefined,
        userId: session.userId ?? undefined,
      }, repo)

      return `✅ 已绑定 Issues 查询仓库: ${repo}\n💡 发送 #<编号> 即可查看对应 Issue`
    })

  // gh.unbind - 解绑当前会话的仓库
  ctx.command('gh.unbind', '解绑 Issues 查询仓库')
    .usage('gh.unbind')
    .action(async ({session}) => {
      if (!session) return '❌ 无法获取会话信息'
      const user = session.user as any
      if ((user?.authority ?? 0) < ADMIN_AUTHORITY) return '❌ 权限不足，需要管理员权限'

      const removed = await removeIssueBinding(ctx, {
        platform: session.platform as string,
        channelId: session.channelId as string,
      })

      return removed ? '✅ 已解绑 Issues 查询仓库' : '❌ 当前会话未绑定仓库'
    })

  // 消息中间件：拦截 #<number> 消息（始终注册，截图功能按配置降级）
  ctx.middleware(async (session, next) => {
    const content = session.content?.trim() ?? ''
    const reference = parseGitHubIssueUrl(content)
    if (reference) {
      if (!config.issueScreenshot.enabled || !(ctx as any).puppeteer) return next()

      try {
        const buf = await screenshotWithProgress(session, ctx, reference.repo, reference.number, config, reference.view)
        if (!buf) {
          logger.warn(`puppeteer 服务不可用，跳过 GitHub 链接截图`)
          return
        }
        const base64 = buf.toString('base64')
        await session.send(h('image', {url: `data:image/png;base64,${base64}`}))
      } catch (err: any) {
        const msg = err instanceof Error ? err.message : String(err)
        logger.error(`截图 ${reference.repo}#${reference.number} 失败: ${msg}`)
        const subject = reference.view === 'discussion' ? 'Issue' : 'PR'
        await session.send(`❌ 获取 ${subject} #${reference.number} 失败: ${msg}`)
      }
      return
    }

    const m = ISSUE_NUMBER_RE.exec(content)
    if (!m) return next()

    const issueNumber = parseInt(m[1], 10)
    const binding = await getIssueBinding(ctx, {
      platform: session.platform as string,
      channelId: session.channelId as string,
    })
    if (!binding) return next()

    const url = buildIssueUrl(binding.repo, issueNumber, config.githubProxy)

    if (!config.issueScreenshot.enabled) {
      await session.send(`🔗 ${url}`)
      return
    }

    try {
      const buf = await screenshotWithProgress(session, ctx, binding.repo, issueNumber, config)
      if (!buf) {
        logger.warn(`puppeteer 服务不可用，降级发链接`)
        await session.send(`截图失败，puppeteer 服务不可用。`)
        return
      }
      const base64 = buf.toString('base64')
      await session.send(h('image', {url: `data:image/png;base64,${base64}`}))
    } catch (err: any) {
      const msg = err instanceof Error ? err.message : String(err)
      logger.error(`截图 ${binding.repo}#${issueNumber} 失败: ${msg}`)
      await session.send(`❌ 获取 Issue #${issueNumber} 失败: ${msg}`)
    }
  })
}
