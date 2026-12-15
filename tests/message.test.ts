import {describe, expect, it, vi} from 'vitest'
import {buildBatchFallbackMessages, buildForwardMessage, buildMessage} from '../src/message'
import {ParsedEvent} from '../src/types'

vi.mock('koishi', () => ({
  Element: class Element {},
  h: (
    type: string,
    attrs: Record<string, unknown> = {},
    children: unknown[] = []
  ) => ({type, attrs, children}),
}))

const baseStarEvent: ParsedEvent = {
  type: 'star',
  displayType: 'Star',
  repo: 'AUTO-MAS-Project/AUTO-MAS',
  actor: 'ClozyA',
  url: 'https://github.com/AUTO-MAS-Project/AUTO-MAS',
  starCount: 1234,
}

function textContent(event: ParsedEvent): string {
  return buildMessage(event)[0].attrs.content
}

describe('buildMessage star events', () => {
  it('uses plus-star for starred events without appending the repository url', () => {
    const content = textContent({
      ...baseStarEvent,
      action: 'created',
    })

    expect(content).toBe([
      '+⭐ [AUTO-MAS-Project/AUTO-MAS] Star',
      'ClozyA starred (⭐ 1234)',
    ].join('\n'))
  })

  it('uses minus-star for unstarred events without appending the repository url', () => {
    const content = textContent({
      ...baseStarEvent,
      action: 'deleted',
      starCount: 1233,
    })

    expect(content).toBe([
      '-⭐ [AUTO-MAS-Project/AUTO-MAS] Star',
      'ClozyA unstarred (⭐ 1233)',
    ].join('\n'))
  })
})

describe('forward messages', () => {
  it('wraps every event in one forward node using the actor as its author', () => {
    const events = [
      {...baseStarEvent, action: 'created'},
      {...baseStarEvent, actor: 'octocat', action: 'deleted', starCount: 1233},
    ]

    const [forward] = buildForwardMessage(events)

    expect(forward.type).toBe('message')
    expect(forward.attrs).toEqual({forward: true})
    expect(forward.children).toHaveLength(2)
    expect(forward.children[0].children[0]).toMatchObject({
      type: 'author',
      attrs: {name: 'ClozyA'},
    })
    expect(forward.children[1].children[0]).toMatchObject({
      type: 'author',
      attrs: {name: 'octocat'},
    })
  })

  it('uses concise star copy as the first preview line', () => {
    const [forward] = buildForwardMessage([
      {...baseStarEvent, action: 'created'},
    ])

    expect(forward.children[0].children[1]).toMatchObject({
      type: 'text',
      attrs: {
        content: [
          '点了 Star（现有 1234 个）',
          '+⭐ [AUTO-MAS-Project/AUTO-MAS] Star',
          'ClozyA starred (⭐ 1234)',
        ].join('\n'),
      },
    })
  })

  it('formats issue activity as a compact repository summary', () => {
    const [forward] = buildForwardMessage([{
      type: 'issues',
      displayType: 'Issue',
      repo: 'AUTO-MAS-Project/AUTO-MAS',
      actor: '1w1w11w1',
      action: 'closed',
      number: 506,
      title: '系统清理全仓死代码、重复实现与格式问题',
      url: 'https://github.com/AUTO-MAS-Project/AUTO-MAS/issues/506',
    }])

    expect(forward.children[0].children[1].attrs.content).toBe([
      'closed #506: 系统清理全仓死代码、重复实现与格式问题',
      '📌 [AUTO-MAS-Project/AUTO-MAS] Issue',
      '1w1w11w1 closed #506: 系统清理全仓死代码、重复实现与格式问题',
      'https://github.com/AUTO-MAS-Project/AUTO-MAS/issues/506',
    ].join('\n'))
  })

  it('uses natural singular copy for a one-commit push', () => {
    const [forward] = buildForwardMessage([{
      type: 'push',
      displayType: 'Commit',
      repo: 'AUTO-MAS-Project/AUTO-MAS',
      actor: 'ClozyA',
      ref: 'dev',
      commits: [{
        sha: 'abc1234',
        message: 'fix: 调整推送文案',
        author: 'ClozyA',
        url: 'https://github.com/AUTO-MAS-Project/AUTO-MAS/commit/abc1234',
      }],
      totalCommits: 1,
      url: 'https://github.com/AUTO-MAS-Project/AUTO-MAS/compare/old...new',
    }])

    expect(forward.children[0].children[1].attrs.content).toBe([
      '推送了一个提交到 dev',
      '⬆️ [AUTO-MAS-Project/AUTO-MAS] Commit',
      'ClozyA 推送了 1 个提交到 dev',
      '',
      '• abc1234 - fix: 调整推送文案',
      'https://github.com/AUTO-MAS-Project/AUTO-MAS/compare/old...new',
    ].join('\n'))
  })

  it('shows every event and a single link', () => {
    const [{message: [fallback]}] = buildBatchFallbackMessages([
      {...baseStarEvent, actor: 'alice', action: 'created'},
      {...baseStarEvent, actor: 'bob', action: 'deleted', title: 'See https://example.com/details', url: 'https://github.com/other/repo'},
      {...baseStarEvent, actor: 'charlie', action: 'created'},
    ])

    expect(fallback.type).toBe('text')
    expect(fallback.attrs.content).toContain('alice')
    expect(fallback.attrs.content).toContain('bob')
    expect(fallback.attrs.content).toContain('charlie')
    expect(fallback.attrs.content.match(/https:\/\//g)).toHaveLength(1)
    expect(fallback.attrs.content.endsWith(baseStarEvent.url)).toBe(true)
  })

  it('splits long batches and includes the link only in the last message', () => {
    const events = Array.from({length: 12}, (_, index) => ({
      ...baseStarEvent, actor: 'actor-' + index, title: '🧪'.repeat(100),
    }))
    const messages = buildBatchFallbackMessages(events)
    const texts = messages.map(({message}) => message[0].attrs.content)
    expect(messages.length).toBeGreaterThan(1)
    expect(messages.reduce((total, {count}) => total + count, 0)).toBe(events.length)
    expect(texts.every(text => text.length <= 500)).toBe(true)
    expect(texts.slice(0, -1).every(text => !text.includes('https://'))).toBe(true)
    expect(texts.at(-1).endsWith(baseStarEvent.url)).toBe(true)
    for (const event of events) expect(texts.join('\n')).toContain(event.actor)
  })

  it('shortens a single long event and keeps its original link', () => {
    const url = baseStarEvent.url + '/issues/42'
    const [{message: [fallback]}] = buildBatchFallbackMessages([{
      ...baseStarEvent, type: 'issues', displayType: 'Issue', action: 'opened', number: 42,
      title: '🧪'.repeat(200), body: 'long body '.repeat(100), url,
    }])

    const [summary, link] = fallback.attrs.content.split('\n')
    expect(summary).toContain('#42')
    expect(Array.from(summary)).toHaveLength(80)
    expect(summary.endsWith('…')).toBe(true)
    expect(fallback.attrs.content).not.toContain('long body')
    expect(link).toBe(url)
  })

  it('uses the repo link when the event link is too long', () => {
    const [{message: [fallback]}] = buildBatchFallbackMessages([{
      ...baseStarEvent, url: baseStarEvent.url + '/compare/' + 'a'.repeat(500),
    }])

    expect(fallback.attrs.content.split('\n')[1]).toBe(baseStarEvent.url)
  })
})
