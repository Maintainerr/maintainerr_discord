import { randomUUID } from 'node:crypto'
import { redactSecrets, redactObject } from '../../lib/redaction.js'

export class ReportError extends Error {}
export const FIELD_LIMITS = {
  title: 100,
  version: 150,
  server: 150,
  happened: 650,
  steps: 650,
}

function checkFields(clean) {
  for (const key of Object.keys(FIELD_LIMITS))
    if (
      typeof clean[key] !== 'string' ||
      !clean[key].trim() ||
      clean[key].length > FIELD_LIMITS[key]
    )
      throw new ReportError(
        'Complete every field. The title allows 100 characters, version and server details 150, and descriptions 650.'
      )
}

export function createReportService(store, config) {
  const { db } = store
  const get = (id) => db.prepare('SELECT * FROM reports WHERE id = ?').get(id)
  const own = (id, userId) => {
    const report = get(id)
    if (!report || report.reporter_id !== userId)
      throw new ReportError('Only the reporter can change this report.')
    return report
  }
  return {
    get,
    byThread: (id) =>
      db.prepare('SELECT * FROM reports WHERE thread_id = ?').get(id),
    pending: () =>
      db
        .prepare(
          "SELECT * FROM reports WHERE state IN ('collecting', 'ready', 'publishing')"
        )
        .all(),
    create({ guildId, reporterId, category, fields, now = Date.now() }) {
      if (category !== 'bug')
        throw new ReportError('Only bug reports can be filed here.')
      const clean = redactObject(fields)
      checkFields(clean)
      return store.transaction(() => {
        const recent = db
          .prepare(
            'SELECT count(*) AS count, max(created_at) AS latest FROM submissions WHERE reporter_id = ? AND created_at > ?'
          )
          .get(reporterId, now - 3600000)
        if (recent.count >= 3)
          throw new ReportError(
            'You can submit three reports per hour. Please try again later.'
          )
        if (recent.latest !== null && recent.latest > now - 30000)
          throw new ReportError('Please wait 30 seconds between reports.')
        const id = randomUUID()
        db.prepare(
          `INSERT INTO reports (id, guild_id, reporter_id, category, state, title, fields, created_at, updated_at)
          VALUES (?, ?, ?, ?, ?, ?, ?, ?, ?)`
        ).run(
          id,
          guildId,
          reporterId,
          category,
          'collecting',
          clean.title.trim(),
          JSON.stringify(clean),
          now,
          now
        )
        db.prepare(
          'INSERT INTO submissions (reporter_id, report_id, created_at) VALUES (?, ?, ?)'
        ).run(reporterId, id, now)
        return get(id)
      })
    },
    attachThread(id, threadId, messageId) {
      db.prepare(
        'UPDATE reports SET thread_id = ?, control_message_id = ?, updated_at = ? WHERE id = ?'
      ).run(threadId, messageId, Date.now(), id)
    },
    // For a report that never got its thread: nobody can reach it, and its
    // submission would still count against the reporter.
    discard(id) {
      store.transaction(() => {
        const report = get(id)
        if (!report || report.thread_id) return
        db.prepare('DELETE FROM submissions WHERE report_id = ?').run(id)
        db.prepare('DELETE FROM reports WHERE id = ?').run(id)
      })
    },
    finish(id, userId) {
      own(id, userId)
      if (
        !db
          .prepare(
            "UPDATE reports SET state = 'ready', updated_at = ? WHERE id = ? AND state = 'collecting'"
          )
          .run(Date.now(), id).changes
      )
        throw new ReportError('This report is not collecting files.')
      return get(id)
    },
    edit(id, userId, fields) {
      const report = own(id, userId)
      if (!['collecting', 'ready'].includes(report.state))
        throw new ReportError('This report can no longer be edited.')
      const clean = redactObject(fields)
      checkFields(clean)
      db.prepare(
        'UPDATE reports SET fields = ?, title = ?, updated_at = ? WHERE id = ?'
      ).run(JSON.stringify(clean), clean.title.trim(), Date.now(), id)
      return get(id)
    },
    cancel(id, userId) {
      const report = own(id, userId)
      if (!['collecting', 'ready'].includes(report.state))
        throw new ReportError('This report can no longer be cancelled.')
      db.prepare(
        "UPDATE reports SET state = 'cancelled', updated_at = ? WHERE id = ?"
      ).run(Date.now(), id)
      return get(id)
    },
    addAttachment(id, userId, attachment) {
      return store.transaction(() => {
        const report = own(id, userId)
        if (report.state !== 'collecting')
          throw new ReportError('This report is not collecting files.')
        if (
          db
            .prepare(
              'SELECT count(*) AS count FROM attachments WHERE report_id = ?'
            )
            .get(id).count >= 10
        )
          throw new ReportError(
            'A report can contain at most ten files or pasted logs.'
          )
        const clean = redactObject(attachment)
        db.prepare(
          `INSERT INTO attachments (id, report_id, discord_id, filename, content_type, size, url, content, created_at)
          VALUES (?, ?, ?, ?, ?, ?, ?, ?, ?) ON CONFLICT(discord_id) DO NOTHING`
        ).run(
          randomUUID(),
          id,
          clean.discordId,
          clean.filename,
          clean.type,
          clean.size,
          clean.url ?? null,
          clean.content ?? null,
          Date.now()
        )
      })
    },
    attachments: (id) =>
      db
        .prepare(
          'SELECT * FROM attachments WHERE report_id = ? ORDER BY created_at'
        )
        .all(id),
    requestPublish(id, { staff, guildId }) {
      if (!staff)
        throw new ReportError(
          'Only the configured staff role can publish reports.'
        )
      if (!config.githubEnabled)
        throw new ReportError(
          'GitHub publishing is disabled. A maintainer must configure the GitHub App first.'
        )
      return store.transaction(() => {
        const report = get(id)
        if (!report || report.guild_id !== guildId)
          throw new ReportError('Report not found in this server.')
        const dedupeKey = `publish:${id}`
        if (report.state === 'published') return report
        if (report.state === 'publishing') {
          const job = db
            .prepare('SELECT id, status FROM jobs WHERE dedupe_key = ?')
            .get(dedupeKey)
          if (['pending', 'running'].includes(job?.status)) return report
          // Until a repository is bound, a queued retry could outlive the
          // bridge's history and publish to whatever repository is configured.
          if (!store.getCursor('github:repository')?.cursor)
            throw new ReportError(
              'GitHub publishing is disabled. A maintainer must restore the repository binding first.'
            )
          // Retire, not reset or delete: a retry needs its own notice key,
          // and this job keeps its notice and history until pruning.
          if (job)
            db.prepare('UPDATE jobs SET dedupe_key = ? WHERE id = ?').run(
              `${dedupeKey}:${job.id}`,
              job.id
            )
        } else if (report.state !== 'ready' || !report.thread_id)
          throw new ReportError(
            'The reporter must finish collecting files first.'
          )
        store.enqueue('publish', { reportId: id }, { dedupeKey })
        db.prepare(
          "UPDATE reports SET state = 'publishing', updated_at = ? WHERE id = ?"
        ).run(Date.now(), id)
        return get(id)
      })
    },
    queueReply(report, message) {
      if (
        report.state !== 'published' ||
        !config.githubEnabled ||
        message.author.bot
      )
        return
      const body =
        redactSecrets(message.content || '') +
        (message.attachments?.size
          ? `\n\nFiles: https://discord.com/channels/${report.guild_id}/${report.thread_id}/${message.id}`
          : '')
      if (!body.trim()) return
      db.prepare(
        `INSERT INTO jobs (kind, payload, dedupe_key, available_at, created_at) VALUES ('comment', ?, ?, ?, ?)
        ON CONFLICT(dedupe_key) DO NOTHING`
      ).run(
        JSON.stringify({
          reportId: report.id,
          messageId: message.id,
          author: redactSecrets(message.author.username),
          body,
        }),
        `comment:${message.id}`,
        Date.now(),
        Date.now()
      )
    },
  }
}
