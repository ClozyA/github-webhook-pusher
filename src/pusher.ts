import {Context, Element, Logger} from 'koishi'
import type {Delivery, DeliveryTarget} from './database'
import {claimDeliveries, finishDelivery} from './repository/delivery'
import {PushTarget, queryTargets} from './repository/subscription'
import {buildBatchFallbackMessages, buildForwardMessage, buildMessage} from './message'
import type {ParsedEvent} from './types'

const logger = new Logger('github-webhook-pusher')

export interface PushOptions {
  concurrency: number
  forwardPrivateMessages: boolean
  forwardGroupMessages: boolean
  forwardBatchSeconds: number
}

interface BatchItem {
  delivery: Delivery
  event: ParsedEvent
  target: DeliveryTarget
}

interface Batch {
  items: BatchItem[]
  readyAt: number
}

export function shouldUseForwardMessage(
  target: Pick<PushTarget, 'guildId'>,
  options: Pick<PushOptions, 'forwardPrivateMessages' | 'forwardGroupMessages'>
): boolean {
  return target.guildId ? options.forwardGroupMessages : options.forwardPrivateMessages
}

export async function getDeliveryTargets(
  ctx: Context,
  event: ParsedEvent,
  options: PushOptions,
  receivedAt: Date
): Promise<DeliveryTarget[]> {
  const targets = await queryTargets(ctx, event.repo, event.type)
  return targets.map(target => {
    const forward = shouldUseForwardMessage(target, options)
    return {
      ...target,
      forward,
      batchMs: forward ? Math.max(0, options.forwardBatchSeconds || 0) * 1000 : 0,
      attempts: 0,
      retryAt: receivedAt.getTime(),
    }
  })
}

async function sendMessage(ctx: Context, target: PushTarget, message: Element[]): Promise<void> {
  const bots = ctx.bots.filter(bot => bot.platform === target.platform)
  const assignedId = target.botId || (bots.length > 1
    ? (await ctx.database.getChannel(target.platform, target.channelId, ['assignee']))?.assignee
    : undefined)
  const bot = assignedId ? bots.find(bot => bot.selfId === assignedId) : bots.length === 1 ? bots[0] : undefined
  if (!bot) throw new Error(`找不到会话 ${target.platform}:${target.channelId} 对应的机器人`)
  await bot.sendMessage(target.channelId, message, target.guildId)
}

function buildBatches(deliveries: Delivery[], now: number): Batch[] {
  const batches: Batch[] = []
  const openBatches = new Map<string, Batch>()
  for (const delivery of deliveries) {
    if (!delivery.payload) continue
    const receivedAt = delivery.receivedAt.getTime()
    for (const target of delivery.targets) {
      if (target.retryAt > now) continue
      const item = {delivery, event: delivery.payload, target}
      if (!target.batchMs || target.attempts) {
        batches.push({items: [item], readyAt: now})
        continue
      }
      const key = JSON.stringify([target.platform, target.botId, target.channelId, target.guildId])
      const open = openBatches.get(key)
      if (open && receivedAt < open.readyAt) {
        open.items.push(item)
      } else {
        const batch = {items: [item], readyAt: receivedAt + target.batchMs}
        openBatches.set(key, batch)
        batches.push(batch)
      }
    }
  }
  return batches.filter(batch => batch.readyAt <= now)
}

function markSent(items: BatchItem[]): void {
  for (const {delivery, target} of items) {
    delivery.targets = delivery.targets.filter(pending => pending !== target)
  }
}

async function sendBatch(ctx: Context, batch: Batch): Promise<void> {
  const {target} = batch.items[0]
  const events = batch.items.map(item => item.event)
  if (!target.forward) {
    await sendMessage(ctx, target, buildMessage(events[0]))
    return
  }
  try {
    await sendMessage(ctx, target, buildForwardMessage(events))
  } catch (error) {
    logger.warn(`合并转发失败，改用普通消息: ${error}`)
    for (const {message, count} of buildBatchFallbackMessages(events)) {
      await sendMessage(ctx, target, message)
      markSent(batch.items.splice(0, count))
    }
  }
}

export async function drainDeliveries(ctx: Context, concurrency: number, now = new Date()): Promise<void> {
  const deliveries = await claimDeliveries(ctx, now)
  const batches = buildBatches(deliveries, now.getTime())
  const count = Number.isFinite(concurrency) ? Math.max(1, Math.trunc(concurrency)) : 5
  const workers = Array.from({length: Math.min(count, batches.length)}, async () => {
    for (let batch = batches.shift(); batch; batch = batches.shift()) {
      try {
        await sendBatch(ctx, batch)
        markSent(batch.items)
      } catch (error) {
        logger.warn(`推送失败，将重试: ${error}`)
        for (const {target} of batch.items) {
          target.attempts++
          const delaySeconds = Math.min(300, 2 ** Math.min(target.attempts, 9))
          target.retryAt = Date.now() + delaySeconds * 1000
        }
      }
    }
  })
  await Promise.all(workers)
  for (const delivery of deliveries) {
    await finishDelivery(ctx, delivery)
  }
}

export function scheduleDeliveryQueue(ctx: Context, concurrency: number): void {
  let processing = false
  const drain = async () => {
    if (processing) return
    processing = true
    try {
      await drainDeliveries(ctx, concurrency)
    } catch (error) {
      logger.error(`配送队列处理失败: ${error}`)
    } finally {
      processing = false
    }
  }
  ctx.on('ready', drain)
  ctx.setInterval(drain, 1000)
}
