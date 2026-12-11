import {beforeEach, describe, expect, it, vi} from 'vitest'
import {registerSubscriptionCommands} from '../src/commands/subscription'
import {createSubscription, getSubscription, updateEvents} from '../src/repository/subscription'
import {isInTrustList} from '../src/repository/trust'
import type {Subscription} from '../src/database'

vi.mock('../src/repository/trust', () => ({isInTrustList: vi.fn()}))
vi.mock('../src/repository/subscription', () => ({
  createSubscription: vi.fn(),
  getSubscription: vi.fn(),
  updateEvents: vi.fn(),
  removeSubscription: vi.fn(),
  listSubscriptions: vi.fn(),
}))

type CommandAction = (argv: {session: ReturnType<typeof createSession>}, repo: string) => Promise<string>

function createCommands() {
  const actions = new Map<string, CommandAction>()
  const ctx = {
    command(name: string) {
      return {
        usage() { return this },
        example() { return this },
        action(handler: CommandAction) {
          actions.set(name.split(' ')[0], handler)
          return this
        },
      }
    },
  }
  registerSubscriptionCommands(ctx as any, ['release'])
  return actions
}

function createSession(reply: Promise<string>) {
  return {
    platform: 'onebot',
    channelId: 'group',
    selfId: 'bot-2',
    user: {authority: 3},
    send: vi.fn().mockResolvedValue(undefined),
    prompt: vi.fn().mockReturnValue(reply),
  }
}

describe('subscription edits', () => {
  beforeEach(() => {
    vi.resetAllMocks()
    vi.mocked(isInTrustList).mockResolvedValue(true)
  })

  it('selects the configured defaults and stores the replying bot', async () => {
    vi.mocked(getSubscription).mockResolvedValue(null)
    const session = createSession(Promise.resolve('default'))
    await createCommands().get('gh.sub')!({session}, 'owner/repo')
    expect(createSubscription).toHaveBeenCalledWith(
      expect.anything(), expect.objectContaining({botId: 'bot-2'}), 'owner/repo', ['release'],
    )
  })

  it('preserves choices made while another administrator was replying', async () => {
    let row = {id: 1, events: ['issues']} as Subscription
    vi.mocked(getSubscription).mockImplementation(async () => row)
    vi.mocked(updateEvents).mockImplementation(async (_ctx, _session, _repo, events) => {
      row = {...row, events}
      return true
    })

    const add = createCommands().get('gh.sub')!
    let replyFirst!: (reply: string) => void
    let replySecond!: (reply: string) => void
    const first = createSession(new Promise(resolve => { replyFirst = resolve }))
    const second = createSession(new Promise(resolve => { replySecond = resolve }))
    const firstEdit = add({session: first}, 'owner/repo')
    const secondEdit = add({session: second}, 'owner/repo')
    await vi.waitFor(() => {
      expect(first.prompt).toHaveBeenCalledOnce()
      expect(second.prompt).toHaveBeenCalledOnce()
    })
    replyFirst('1')
    replySecond('2')
    await Promise.all([firstEdit, secondEdit])

    expect(row.events).toEqual(['issues', 'issue_comment', 'pull_request'])
  })
})
