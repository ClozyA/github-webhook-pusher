import {randomUUID} from 'node:crypto'
import {Context} from 'koishi'
import type {Delivery, DeliveryTarget} from '../database'
import type {ParsedEvent} from '../types'

const UNLEASED = new Date(0)
const LEASE_MS = 5 * 60_000

export async function getDelivery(ctx: Context, deliveryId: string): Promise<Delivery | undefined> {
  const [delivery] = await ctx.database.get('github_deliveries', {deliveryId})
  return delivery
}

export async function recordDelivery(
  ctx: Context,
  deliveryId: string,
  payload: ParsedEvent,
  targets: DeliveryTarget[],
  receivedAt: Date
): Promise<boolean> {
  try {
    await ctx.database.create('github_deliveries', {
      deliveryId,
      repo: payload.repo,
      event: payload.type,
      receivedAt,
      payload: targets.length ? payload : null,
      targets,
      pending: targets.length > 0,
      nextAttemptAt: receivedAt,
      leaseUntil: UNLEASED,
      leaseId: '',
    })
    return true
  } catch (error) {
    // The primary key also deduplicates concurrent webhook requests.
    if (await getDelivery(ctx, deliveryId)) return false
    throw error
  }
}

export async function claimDeliveries(ctx: Context, now: Date): Promise<Delivery[]> {
  const available = {pending: true, nextAttemptAt: {$lte: now}, leaseUntil: {$lte: now}}
  const candidates = await ctx.database.get('github_deliveries', available, {
    limit: 100,
    sort: {receivedAt: 'asc', deliveryId: 'asc'},
  })
  const claimed: Delivery[] = []
  const leaseId = randomUUID()
  const leaseUntil = new Date(now.getTime() + LEASE_MS)
  for (const {deliveryId} of candidates) {
    const result = await ctx.database.set('github_deliveries', {deliveryId, ...available}, {leaseId, leaseUntil})
    if (!(result.modified ?? result.matched)) continue
    // Read the latest targets under the lease rather than using the candidate snapshot.
    const delivery = await getDelivery(ctx, deliveryId)
    if (delivery?.leaseId === leaseId) claimed.push(delivery)
  }
  return claimed
}

export async function finishDelivery(ctx: Context, delivery: Delivery): Promise<void> {
  const {deliveryId, leaseId, targets} = delivery
  await ctx.database.set('github_deliveries', {deliveryId, leaseId}, {
    payload: targets.length ? delivery.payload : null,
    targets,
    pending: targets.length > 0,
    nextAttemptAt: targets.length ? new Date(Math.min(...targets.map(target => target.retryAt))) : UNLEASED,
    leaseUntil: UNLEASED,
    leaseId: '',
  })
}

export async function cleanupDeliveries(ctx: Context, beforeDate: Date): Promise<number> {
  const result = await ctx.database.remove('github_deliveries', {
    pending: false,
    receivedAt: {$lt: beforeDate},
  })
  return result.removed ?? 0
}
