import {afterEach, beforeEach, describe, expect, it, vi} from 'vitest'
import {drainDeliveries, getDeliveryTargets, shouldUseForwardMessage, type PushOptions} from '../src/pusher'
import {claimDeliveries, finishDelivery} from '../src/repository/delivery'
import {queryTargets, type PushTarget} from '../src/repository/subscription'
import type {Delivery} from '../src/database'
import type {ParsedEvent} from '../src/types'

vi.mock('koishi', () => ({
  h: (type: string, attrs: Record<string, unknown> = {}, children: unknown[] = []) => ({type, attrs, children}),
  Logger: vi.fn(() => ({warn: vi.fn(), error: vi.fn()})),
}))
vi.mock('../src/repository/subscription', () => ({queryTargets: vi.fn()}))
vi.mock('../src/repository/delivery', () => ({claimDeliveries: vi.fn(), finishDelivery: vi.fn()}))

const group = {platform: 'onebot', channelId: 'group', guildId: 'group'}
const privateChat = {platform: 'onebot', channelId: 'private:123'}
const options: PushOptions = {
  concurrency: 5,
  forwardPrivateMessages: false,
  forwardGroupMessages: false,
  forwardBatchSeconds: 3,
}

async function createDelivery(
  id: string,
  actor: string,
  targets: PushTarget[],
  config = options
): Promise<Delivery> {
  const payload: ParsedEvent = {
    type: 'star',
    displayType: 'Star',
    repo: 'owner/repo',
    actor,
    action: 'created',
    url: 'https://github.com/owner/repo',
    starCount: 1,
  }
  const receivedAt = new Date()
  vi.mocked(queryTargets).mockResolvedValueOnce(targets)
  return {
    deliveryId: id,
    repo: payload.repo,
    event: payload.type,
    receivedAt,
    payload,
    targets: await getDeliveryTargets({} as any, payload, config, receivedAt),
    pending: true,
    nextAttemptAt: receivedAt,
    leaseUntil: new Date(0),
    leaseId: 'test-lease',
  }
}

function createContext(sendMessage = vi.fn().mockResolvedValue([])) {
  return {bots: [{platform: 'onebot', selfId: 'bot-1', sendMessage}]}
}

describe('durable push queue', () => {
  beforeEach(() => {
    vi.clearAllMocks()
    vi.useFakeTimers()
    vi.setSystemTime(new Date('2026-12-11T00:00:00Z'))
  })
  afterEach(() => vi.useRealTimers())

  it('uses independent switches for private and group conversations', () => {
    const config = {...options, forwardPrivateMessages: true}
    expect(shouldUseForwardMessage(group, config)).toBe(false)
    expect(shouldUseForwardMessage(privateChat, config)).toBe(true)
  })

  it('sends plain text without batching and normalizes fractional worker counts', async () => {
    const ctx = createContext()
    const delivery = await createDelivery('1', 'alice', [group, privateChat])
    vi.mocked(claimDeliveries).mockResolvedValue([delivery])
    await drainDeliveries(ctx as any, 1.5)
    expect(ctx.bots[0].sendMessage).toHaveBeenCalledTimes(2)
    expect(ctx.bots[0].sendMessage.mock.calls[0][1][0]).toMatchObject({type: 'text'})
    expect(finishDelivery).toHaveBeenCalledWith(ctx, expect.objectContaining({targets: []}))
  })

  it('keeps the original batching deadline and separates groups', async () => {
    const ctx = createContext()
    const config = {...options, forwardGroupMessages: true}
    const first = await createDelivery('1', 'alice', [group, {...group, channelId: 'other'}], config)
    await vi.advanceTimersByTimeAsync(2000)
    const second = await createDelivery('2', 'bob', [group], config)
    vi.mocked(claimDeliveries).mockResolvedValue([first, second])
    await drainDeliveries(ctx as any, 1)
    expect(ctx.bots[0].sendMessage).not.toHaveBeenCalled()
    await vi.advanceTimersByTimeAsync(1000)
    await drainDeliveries(ctx as any, 1)
    const calls = ctx.bots[0].sendMessage.mock.calls
    expect(calls).toHaveLength(2)
    expect(calls[0][0]).toBe(group.channelId)
    expect(calls[0][1][0]).toMatchObject({type: 'message', attrs: {forward: true}})
    expect(calls[0][1][0].children).toHaveLength(2)
    expect(calls[1][0]).toBe('other')
  })

  it('sends private forwards immediately when the window is zero and falls back to text', async () => {
    const sendMessage = vi.fn().mockRejectedValueOnce(new Error('no forward support')).mockResolvedValue([])
    const ctx = createContext(sendMessage)
    const config = {...options, forwardPrivateMessages: true, forwardBatchSeconds: 0}
    vi.mocked(claimDeliveries).mockResolvedValue([await createDelivery('1', 'alice', [privateChat], config)])
    await drainDeliveries(ctx as any, 1)
    expect(sendMessage).toHaveBeenCalledTimes(2)
    expect(sendMessage.mock.calls[0][1][0]).toMatchObject({type: 'message', attrs: {forward: true}})
    expect(sendMessage.mock.calls[1][1][0]).toMatchObject({
      type: 'text', attrs: {content: expect.stringContaining('https://github.com/owner/repo')},
    })
  })

  it('falls back to one combined text message when a batch cannot be forwarded', async () => {
    const sendMessage = vi.fn().mockRejectedValueOnce(new Error('no forward support')).mockResolvedValue([])
    const ctx = createContext(sendMessage)
    const config = {...options, forwardGroupMessages: true}
    const first = await createDelivery('1', 'alice', [group], config)
    const second = await createDelivery('2', 'bob', [group], config)
    vi.mocked(claimDeliveries).mockResolvedValue([first, second])
    await vi.advanceTimersByTimeAsync(3000)
    await drainDeliveries(ctx as any, 1)
    expect(sendMessage).toHaveBeenCalledTimes(2)
    expect(sendMessage.mock.calls[1][1][0]).toMatchObject({
      type: 'text', attrs: {content: expect.stringMatching(/alice[\s\S]+bob/)},
    })
  })

  it('retries only the unsent events when a later fallback message fails', async () => {
    const sendMessage = vi.fn()
      .mockRejectedValueOnce(new Error('no forward support'))
      .mockResolvedValueOnce([])
      .mockRejectedValueOnce(new Error('offline'))
    const ctx = createContext(sendMessage)
    const config = {...options, forwardGroupMessages: true}
    const deliveries = await Promise.all(Array.from({length: 10}, (_, index) => (
      createDelivery(String(index), 'actor-' + index + '-'.repeat(80), [group], config)
    )))
    vi.mocked(claimDeliveries).mockResolvedValue(deliveries)
    await vi.advanceTimersByTimeAsync(3000)
    await drainDeliveries(ctx as any, 1)

    expect(sendMessage).toHaveBeenCalledTimes(3)
    const sent = sendMessage.mock.calls[1][1][0].attrs.content as string
    expect(sent).toContain('actor-0')
    expect(sent).not.toContain('https://')
    for (const [index, delivery] of deliveries.entries()) {
      if (sent.includes('actor-' + index + '-')) {
        expect(delivery.targets).toEqual([])
      } else {
        expect(delivery.targets).toEqual([expect.objectContaining({attempts: 1})])
      }
    }
  })

  it('persists only failed targets for retry and sends through the subscribed bot', async () => {
    const firstBot = vi.fn().mockResolvedValue([])
    const secondBot = vi.fn().mockRejectedValueOnce(new Error('offline')).mockResolvedValue([])
    const ctx = createContext(firstBot)
    ctx.bots.push({platform: 'onebot', selfId: 'bot-2', sendMessage: secondBot})
    const delivery = await createDelivery('1', 'alice', [
      {...group, botId: 'bot-1'},
      {...privateChat, botId: 'bot-2'},
    ])
    vi.mocked(claimDeliveries).mockResolvedValue([delivery])
    await drainDeliveries(ctx as any, 5)
    expect(firstBot).toHaveBeenCalledWith(group.channelId, expect.any(Array), group.guildId)
    expect(secondBot).toHaveBeenCalledWith(privateChat.channelId, expect.any(Array), undefined)
    expect(delivery.targets).toEqual([expect.objectContaining({botId: 'bot-2', attempts: 1})])
    await vi.advanceTimersByTimeAsync(2000)
    await drainDeliveries(ctx as any, 5)
    expect(firstBot).toHaveBeenCalledOnce()
    expect(secondBot).toHaveBeenCalledTimes(2)
    expect(delivery.targets).toHaveLength(0)
  })
})
