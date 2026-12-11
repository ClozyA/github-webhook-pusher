import {Context} from 'koishi'
import {EventType, ParsedEvent} from './types'
import type {PushTarget} from './repository/subscription'

declare module 'koishi' {
  interface Tables {
    github_trusted_repos: TrustedRepo
    github_subscriptions: Subscription
    github_deliveries: Delivery
    github_issue_bindings: IssueBinding
  }
}

export interface TrustedRepo {
  id: number
  repo: string
  enabled: boolean
  createdAt: Date
  updatedAt: Date
}

export interface Subscription {
  id: number
  platform: string
  channelId: string
  guildId: string
  userId: string
  botId: string
  repo: string
  events: EventType[]  // JSON 序列化
  enabled: boolean
  createdAt: Date
  updatedAt: Date
}

export interface DeliveryTarget extends PushTarget {
  forward: boolean
  batchMs: number
  attempts: number
  retryAt: number
}

export interface Delivery {
  deliveryId: string
  repo: string
  event: string
  receivedAt: Date
  payload: ParsedEvent | null
  targets: DeliveryTarget[]
  pending: boolean
  nextAttemptAt: Date
  leaseUntil: Date
  leaseId: string
}

export interface IssueBinding {
  id: number
  platform: string
  channelId: string
  guildId: string
  userId: string
  repo: string
  createdAt: Date
  updatedAt: Date
}

export function extendDatabase(ctx: Context) {
  ctx.model.extend('github_trusted_repos', {
    id: {type: 'unsigned', length: 10},
    repo: {type: 'string', length: 255},
    enabled: 'boolean',
    createdAt: 'timestamp',
    updatedAt: 'timestamp',
  }, {
    primary: 'id',
    autoInc: true,
    unique: ['repo'],
  })

  ctx.model.extend('github_subscriptions', {
    id: {type: 'unsigned', length: 10},
    platform: 'string',
    channelId: 'string',
    guildId: 'string',
    userId: 'string',
    botId: 'string',
    repo: 'string',
    events: 'json',
    enabled: 'boolean',
    createdAt: 'timestamp',
    updatedAt: 'timestamp',
  }, {
    primary: 'id',
    autoInc: true,
  })

  ctx.model.extend('github_deliveries', {
    deliveryId: 'string',
    repo: 'string',
    event: 'string',
    receivedAt: 'timestamp',
    payload: {type: 'json', initial: null},
    targets: {type: 'json', initial: []},
    pending: {type: 'boolean', initial: false},
    nextAttemptAt: {type: 'timestamp', initial: new Date(0)},
    leaseUntil: {type: 'timestamp', initial: new Date(0)},
    leaseId: 'string',
  }, {
    primary: 'deliveryId',
  })

  ctx.model.extend('github_issue_bindings', {
    id: {type: 'unsigned', length: 10},
    platform: 'string',
    channelId: 'string',
    guildId: 'string',
    userId: 'string',
    repo: 'string',
    createdAt: 'timestamp',
    updatedAt: 'timestamp',
  }, {
    primary: 'id',
    autoInc: true,
  })
}
