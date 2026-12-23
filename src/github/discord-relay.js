import { discordMarker } from './markers.js'
import { safeMessage } from '../lib/http.js'
import { chunkText } from '../lib/chunking.js'

export function createDiscordRelay(client, ctx) {
  const locks = new Map()
  const relay = {
    async sendOnce(threadId, id, content, roles = []) {
      const key = `${threadId}:${id}`
      if (locks.has(key)) return locks.get(key)
      const work = (async () => {
        const thread = await client.channels.fetch(threadId)
        if (!thread)
          throw Object.assign(new Error('Discord channel is unavailable.'), {
            code: 50001,
          })
        if (thread.archived) {
          await thread.setArchived(false)
          ctx.logger.debug(
            `[github] Unarchived ${thread.name} to post a message.`
          )
        }
        const marker = discordMarker(id)
        let before
        while (true) {
          const messages = await thread.messages.fetch({
            limit: 100,
            ...(before ? { before } : {}),
          })
          const found = messages.find(
            (message) =>
              message.author.id === client.user.id &&
              message.content.endsWith(`\n${marker}`)
          )
          if (found) return found.id
          if (messages.size < 100) break
          before = messages.last().id
        }
        return (
          await thread.send(safeMessage(`${content}\n${marker}`, { roles }))
        ).id
      })()
      locks.set(key, work)
      try {
        return await work
      } finally {
        locks.delete(key)
      }
    },
    async issueState(report, issue) {
      const thread = await client.channels.fetch(report.thread_id)
      if (!thread)
        throw Object.assign(new Error('Discord channel is unavailable.'), {
          code: 50001,
        })
      const forum = await client.channels.fetch(thread.parentId)
      if (!forum)
        throw Object.assign(new Error('Discord forum is unavailable.'), {
          code: 50001,
        })
      const labels = new Set(
        issue.labels.map((label) =>
          typeof label === 'string' ? label : label.name
        )
      )
      const tags = (forum.availableTags ?? [])
        .filter((tag) => labels.has(tag.name))
        .map((tag) => tag.id)
        .slice(0, 5)
      const wasArchived = Boolean(thread.archived)
      if (wasArchived) await thread.setArchived(false)
      if (tags.join(',') !== [...thread.appliedTags].join(','))
        await thread.setAppliedTags(tags)
      const closed = issue.state === 'closed'
      if (closed) await thread.setArchived(true)
      // The unarchive above only frees the tags, so log the net change.
      if (closed !== wasArchived)
        ctx.logger.debug(
          `[github] ${closed ? 'Archived' : 'Unarchived'} ${thread.name} because #${issue.number} is ${issue.state}.`
        )
    },
    async published(report, issue) {
      await ctx.reports.update(report)
      await relay.sendOnce(
        report.thread_id,
        `published:${report.id}`,
        `Published to GitHub: ${issue.html_url}`
      )
    },
    async failed(report, job) {
      const id = `failed-job:${job.created_at}:${job.id}`
      const key = `job:failure:${job.created_at}:${job.id}`
      const content =
        `<@&${ctx.config.staffRoleId}> Report ${report.id}: ${job.kind} stopped after ${job.attempts} attempts. ` +
        'Check the report and service permissions.'
      // Publish to GitHub queues a new job only while the report is publishing.
      const retry =
        report.state === 'publishing'
          ? ' To retry, choose Staff Actions, then Publish to GitHub.'
          : ''
      const staff = ctx.config.staffRoleId ? [ctx.config.staffRoleId] : []
      const fallback = () =>
        relay.sendOnce(
          ctx.config.launcherChannelId,
          id,
          content +
            // A deleted thread took its Staff Actions button with it.
            (ctx.store.getCursor(`discord:deleted-thread:${report.thread_id}`)
              ? ''
              : retry) +
            `\nThe report thread is deleted or inaccessible: https://discord.com/channels/${report.guild_id}/${report.thread_id}`,
          staff
        )
      if (ctx.store.getCursor(key)?.cursor === 'launcher') return fallback()
      try {
        return await relay.sendOnce(
          report.thread_id,
          id,
          content + retry,
          staff
        )
      } catch (err) {
        if (err.code !== 10003 && err.code !== 50001 && err.code !== 50013)
          throw err
        if (err.code === 10003)
          ctx.store.setCursor(
            `discord:deleted-thread:${report.thread_id}`,
            'true'
          )
        // Recovery must search the channel that may already contain the notice.
        ctx.store.setCursor(key, 'launcher')
        return fallback()
      }
    },
    async comment(report, comment) {
      let remoteId
      const text = `**GitHub Reply from ${comment.user.login}**\n${comment.body}`
      for (const [index, chunk] of chunkText(text, 1700).entries())
        remoteId = await relay.sendOnce(
          report.thread_id,
          `github:${comment.id}:${index}`,
          chunk
        )
      return remoteId
    },
  }
  return relay
}
