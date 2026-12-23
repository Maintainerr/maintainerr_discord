import test from 'node:test'
import assert from 'node:assert/strict'
import { generateKeyPairSync } from 'node:crypto'
import { mkdtempSync, rmSync } from 'node:fs'
import { tmpdir } from 'node:os'
import { join } from 'node:path'
import { ChannelType, Collection } from 'discord.js'
import { openDatabase, MAX_JOB_ATTEMPTS } from '../src/db.js'
import { createReportService } from '../src/capabilities/reports/service.js'
import { createReportDiscord } from '../src/capabilities/reports/discord.js'
import reportsCapability from '../src/capabilities/reports/index.js'
import { createBridge } from '../src/github/bridge.js'
import { createDiscordRelay } from '../src/github/discord-relay.js'
import { redactSecrets } from '../src/lib/redaction.js'
import {
  classifyAttachment,
  downloadAttachment,
} from '../src/lib/attachments.js'

const fields = {
  title: 'Invented title',
  version: '3.0 container',
  server: 'Plex',
  happened: 'Invented collection does not match',
  steps: 'Run Test Media',
}
const reportInput = (now) => ({
  guildId: 'fake-guild',
  reporterId: 'fake-user',
  category: 'bug',
  fields,
  now,
})
const submit = async (discord, userId = 'fake-user') => {
  let reply
  await discord.interaction({
    customId: 'report:create:bug',
    guildId: 'fake-guild',
    user: { id: userId },
    isModalSubmit: () => true,
    fields: { getTextInputValue: (key) => fields[key] },
    async deferReply() {
      this.deferred = true
    },
    editReply: async (message) => (reply = message.content),
  })
  return reply
}

test('redaction covers each support ecosystem and preserves surrounding text', () => {
  const cases = [
    ['X-Plex-Token=plexFake123', 'plexFake123'],
    ['api_key=jellyfinFake456', 'jellyfinFake456'],
    ['X-Emby-Token: embyFake789', 'embyFake789'],
    ['X-Api-Key: seerrFake123', 'seerrFake123'],
    ['Radarr apikey=radarrFake456', 'radarrFake456'],
    ['Sonarr apikey=sonarrFake789', 'sonarrFake789'],
    ['Tautulli apikey=tautulliFake123', 'tautulliFake123'],
    ['qBittorrent password="qb fake secret"', 'qb fake secret'],
    ['username=qbFakeUser', 'qbFakeUser'],
    ['http://fakeUser:fakePassword@torrent.local:8080', 'fakePassword'],
    [
      'https://discord.com/api/webhooks/123456789012345678/webhookFake123',
      'webhookFake123',
    ],
    ['postgresql://fakeUser:dbFakePassword@db.local/app', 'dbFakePassword'],
    ['Authorization: Bearer bearerFake123', 'bearerFake123'],
    ['/home/fakeUser/media', 'fakeUser'],
    ['/Users/fakeUser/logs', 'fakeUser'],
    ['C:\\Users\\fakeUser\\logs', 'fakeUser'],
    ['"api_key": "jsonFake123"', 'jsonFake123'],
    [
      JSON.stringify(JSON.stringify({ apikey: 'escapedFake123' })),
      'escapedFake123',
    ],
    ['"X-Plex-Token": "nestedPlex123"', 'nestedPlex123'],
  ]
  for (const [input, secret] of cases) {
    // Unquoted values run to end of line, so context sits on its own lines.
    const result = redactSecrets(`before\n${input}\nafter`)
    assert.ok(!result.includes(secret), input)
    assert.ok(result.startsWith('before\n'), input)
    assert.ok(result.endsWith('\nafter'), input)
  }
})

test('third report in an hour succeeds, fourth fails, cooldown and hour boundaries work', (t) => {
  const store = openDatabase(':memory:')
  t.after(() => store.close())
  const reports = createReportService(store, {})
  reports.create(reportInput(0))
  assert.throws(() => reports.create(reportInput(29999)), /30 seconds/)
  reports.create(reportInput(30000))
  reports.create(reportInput(60000))
  assert.throws(() => reports.create(reportInput(90000)), /three reports/)
  assert.doesNotThrow(() => reports.create(reportInput(3600000)))
})

test('a report whose forum post fails is removed and frees its rate limit slot', async (t) => {
  t.mock.timers.enable({ apis: ['Date'] })
  const store = openDatabase(':memory:')
  t.after(() => store.close())
  const serverError = () =>
    Object.assign(new Error('Internal Server Error'), { status: 500 })
  const posts = []
  let postFails = true
  const forum = {
    id: 'forum',
    type: ChannelType.GuildForum,
    guildId: 'fake-guild',
    threads: {
      fetchActive: async () => ({ threads: new Collection() }),
      fetchArchived: async () => ({
        threads: new Collection(),
        hasMore: false,
      }),
      create: async ({ name }) => {
        if (postFails) {
          postFails = false
          throw serverError()
        }
        const post = {
          id: `thread-${posts.length + 1}`,
          name,
          fetchStarterMessage: async () => ({ id: 'starter' }),
          members: {
            add: async (userId) => {
              if (userId === 'other-user') throw serverError()
            },
          },
          messages: { edit: async () => {} },
        }
        posts.push(post)
        return post
      },
    },
  }
  const channels = new Map([
    ['forum', forum],
    [
      'launcher',
      {
        guildId: 'fake-guild',
        isTextBased: () => true,
        messages: {
          fetch: async (query) => {
            if (typeof query === 'string')
              throw Object.assign(new Error('Unknown Message'), { code: 10008 })
            return new Collection()
          },
        },
        send: async () => ({ id: 'launcher-message' }),
      },
    ],
  ])
  const start = async () => {
    const discord = createReportDiscord(
      {
        channels: {
          fetch: async (id) =>
            channels.get(id) ?? posts.find((post) => post.id === id),
        },
      },
      {
        config: {
          forumChannelId: 'forum',
          launcherChannelId: 'launcher',
          supportChannelIds: [],
        },
        store,
        logger: { debug() {}, warn() {} },
      }
    )
    await discord.ready()
    return discord
  }
  const count = (table) =>
    store.db.prepare(`SELECT count(*) AS count FROM ${table}`).get().count
  const failed = 'The report action failed. Please try again in a moment.'
  let discord = await start()
  assert.equal(await submit(discord), failed)
  assert.equal(count('reports'), 0)
  assert.equal(count('submissions'), 0)
  // No 30 second wait, and a restart does not post the failed report again.
  assert.equal(
    await submit(discord),
    'Your report is open in <#thread-1>. Add images or text logs there, then choose Done or No Files.'
  )
  discord = await start()
  assert.deepEqual(
    posts.map((post) => post.id),
    ['thread-1']
  )
  // Once its post is attached, a report that fails later stays and works.
  assert.equal(await submit(discord, 'other-user'), failed)
  assert.deepEqual(
    store.db
      .prepare('SELECT thread_id, state FROM reports ORDER BY thread_id')
      .all()
      .map((report) => `${report.thread_id} ${report.state}`),
    ['thread-1 collecting', 'thread-2 collecting']
  )
  assert.equal(count('submissions'), 2)
  // Both deletes are one transaction: a report that cannot go keeps its
  // submission too.
  const service = createReportService(store, {})
  const kept = service.create({ ...reportInput(0), reporterId: 'third-user' })
  store.db.exec(
    "CREATE TEMP TRIGGER keep BEFORE DELETE ON reports BEGIN SELECT RAISE(ABORT, 'kept'); END"
  )
  assert.throws(() => service.discard(kept.id), { message: 'kept' })
  assert.equal(count('submissions'), 3)
})

test('collecting report and redacted logs survive a restart', () => {
  const directory = mkdtempSync(join(tmpdir(), 'maintainerr-report-'))
  let store = openDatabase(join(directory, 'bot.sqlite'))
  try {
    const reports = createReportService(store, {})
    const report = reports.create({
      ...reportInput(0),
      fields: { ...fields, happened: 'Failure with apikey=privateFakeSecret' },
    })
    reports.attachThread(report.id, 'fake-thread', 'fake-control')
    reports.addAttachment(report.id, 'fake-user', {
      discordId: 'fake-file',
      filename: 'sample.log',
      type: 'text/plain',
      size: 50,
      content: 'X-Plex-Token=logFakeSecret',
    })
    store.close()
    store = openDatabase(join(directory, 'bot.sqlite'))
    const restored = createReportService(store, {})
    assert.equal(restored.get(report.id).state, 'collecting')
    assert.equal(restored.get(report.id).thread_id, 'fake-thread')
    assert.doesNotMatch(restored.get(report.id).fields, /privateFakeSecret/)
    assert.doesNotMatch(
      restored.attachments(report.id)[0].content,
      /logFakeSecret/
    )
    assert.throws(
      () => restored.finish(report.id, 'other-user'),
      /Only the reporter/
    )
  } finally {
    store.close()
    rmSync(directory, { recursive: true })
  }
})

test('publishing requires staff and a completed collection, and queues only once', (t) => {
  const store = openDatabase(':memory:')
  t.after(() => store.close())
  const reports = createReportService(store, { githubEnabled: true })
  const report = reports.create(reportInput(0))
  // The issue title comes from the Title field, not from What Happened.
  assert.equal(report.title, 'Invented title')
  reports.attachThread(report.id, 'fake-thread', 'fake-control')
  assert.throws(
    () =>
      reports.requestPublish(report.id, {
        staff: false,
        guildId: 'fake-guild',
      }),
    /staff/
  )
  assert.throws(
    () =>
      reports.requestPublish(report.id, { staff: true, guildId: 'fake-guild' }),
    /finish/
  )
  reports.finish(report.id, 'fake-user')
  reports.requestPublish(report.id, { staff: true, guildId: 'fake-guild' })
  reports.requestPublish(report.id, { staff: true, guildId: 'fake-guild' })
  assert.equal(
    store.db.prepare('SELECT count(*) AS count FROM jobs').get().count,
    1
  )
  assert.throws(() => reports.edit(report.id, 'fake-user', fields), /no longer/)
})

test('staff can publish again after the publish job stops retrying', async (t) => {
  t.mock.timers.enable({ apis: ['Date'] })
  const store = openDatabase(':memory:')
  t.after(() => store.close())
  const reports = createReportService(store, { githubEnabled: true })
  const report = reports.create(reportInput(0))
  reports.attachThread(report.id, 'fake-thread', 'fake-control')
  reports.finish(report.id, 'fake-user')
  const notices = []
  const bridge = createBridge({
    store,
    github: { root: '/repos/example/scratch' },
    relay: { failed: async ({ state }, { id }) => notices.push([state, id]) },
    logger: { debug() {}, warn() {} },
  })
  const publish = () =>
    reports.requestPublish(report.id, { staff: true, guildId: 'fake-guild' })
  const jobs = () => store.db.prepare('SELECT * FROM jobs ORDER BY id').all()
  const changes = () =>
    store.db.prepare('SELECT total_changes() AS count').get().count
  const unchanged = (press) => {
    const before = changes()
    press()
    assert.equal(changes(), before)
  }
  const exhaust = (attempts) => {
    for (let attempt = 0; attempt < attempts; attempt += 1) {
      t.mock.timers.tick(60000)
      store.retry(store.claimBatch()[0], 'GitHub returned HTTP 502.')
    }
  }
  const controls = []
  const discord = createReportDiscord(
    {
      channels: {
        fetch: async () => ({
          messages: {
            edit: async (id, { components }) =>
              controls.push(
                components.flatMap((row) =>
                  row.toJSON().components.map((button) => button.custom_id)
                )
              ),
          },
        }),
      },
    },
    { store, config: { githubEnabled: true } }
  )
  publish()
  await discord.update(reports.get(report.id))
  assert.deepEqual(controls, [[`report:staff:${report.id}`]])
  exhaust(MAX_JOB_ATTEMPTS)
  // Unbound, the retry is refused, so no queued job outlives these attempts.
  unchanged(() => assert.throws(publish, /restore the repository binding/))
  store.setCursor('github:repository', '/repos/example/scratch')
  await bridge.runJobs()
  const [failed] = jobs()
  const notice = `job:failure:${failed.created_at}:${failed.id}`
  publish()
  const [kept, retried] = jobs()
  // The stopped job keeps its row and notice; the retry is a new job.
  assert.deepEqual(
    [kept.id, kept.status, store.getCursor(notice)?.cursor, retried?.status],
    [failed.id, 'failed', 'notified', 'pending']
  )
  assert.ok(retried.id > failed.id && retried.created_at > failed.created_at)
  // Pressing again writes nothing while the new job waits or runs.
  unchanged(publish)
  const [claimed] = store.claimBatch()
  assert.equal(claimed.id, retried.id)
  unchanged(publish)
  store.retry(claimed, 'GitHub returned HTTP 502.')
  exhaust(MAX_JOB_ATTEMPTS - 1)
  await bridge.runJobs()
  // The second failure gets its own notice, and the first is not repeated.
  assert.deepEqual(notices, [
    ['publishing', failed.id],
    ['publishing', retried.id],
  ])
  // Pruning removes the stopped job together with its notice cursor.
  t.mock.timers.tick(31 * 86400000)
  store.pruneJobs()
  assert.deepEqual(jobs(), [])
  assert.equal(store.getCursor(notice), undefined)
  // Unbound, the retry is refused even once its job is pruned.
  store.deleteCursor('github:repository')
  unchanged(() => assert.throws(publish, /restore the repository binding/))
  // Bound, a failed job already pruned after 30 days is queued again too.
  store.setCursor('github:repository', '/repos/example/scratch')
  publish()
  assert.equal(store.claimBatch().length, 1)
})

test('the failure notice offers a retry only where staff can still queue one', async (t) => {
  const store = openDatabase(':memory:')
  t.after(() => store.close())
  const sent = []
  const relay = createDiscordRelay(
    {
      user: { id: 'fake-bot' },
      channels: {
        fetch: async (id) => {
          const code = { 'deleted-thread': 10003, 'hidden-thread': 50013 }[id]
          if (code) throw Object.assign(new Error('Unavailable'), { code })
          return {
            messages: { fetch: async () => new Collection() },
            send: async ({ content }) => ({ id: sent.push(content) }),
          }
        },
      },
    },
    {
      store,
      config: { staffRoleId: 'fake-staff', launcherChannelId: 'fake-launcher' },
    }
  )
  for (const [index, [state, thread, kind, offered]] of [
    ['publishing', 'fake-thread', 'publish', true],
    // Fixed permissions make the thread's Staff Actions reachable again.
    ['publishing', 'hidden-thread', 'publish', true],
    ['publishing', 'deleted-thread', 'publish', false],
    // The issue exists; only its Discord update failed.
    ['published', 'fake-thread', 'publish', false],
    ['published', 'fake-thread', 'comment', false],
  ].entries()) {
    await relay.failed(
      { id: 'fake-report', guild_id: 'fake-guild', thread_id: thread, state },
      { id: index, created_at: 0, kind, attempts: MAX_JOB_ATTEMPTS }
    )
    assert.equal(sent.length, index + 1)
    assert.equal(
      sent[index].includes('To retry, choose Staff Actions'),
      offered,
      `${state} ${thread} ${kind}`
    )
  }
})

test('only bugs open the report form; feature ideas and questions go elsewhere', async (t) => {
  const store = openDatabase(':memory:')
  t.after(() => store.close())
  const config = { featureSupport: true, supportChannelIds: ['support-forum'] }
  const discord = createReportDiscord(
    {},
    { config, store, logger: { debug() {}, warn() {} } }
  )
  const forms = []
  const replies = []
  for (const value of ['bug', 'feature', 'question'])
    await discord.interaction({
      customId: 'report:category',
      values: [value],
      isStringSelectMenu: () => true,
      showModal: async (modal) => {
        const form = modal.toJSON()
        forms.push(form.custom_id)
        assert.equal(form.components[0].components[0].custom_id, 'title')
      },
      update: async (message) => replies.push(message.content),
    })
  // The Report a Bug button offered under an unhelpful answer skips the menu.
  await discord.interaction({
    customId: 'report:bug',
    showModal: async (modal) => forms.push(modal.toJSON().custom_id),
  })
  assert.deepEqual(forms, ['report:create:bug', 'report:create:bug'])
  assert.ok(replies[0].includes('https://features.maintainerr.info/'))
  assert.ok(replies[1].includes('<#support-forum>'))
  assert.ok(replies[1].includes('/ask'))
  // A forged form submission still cannot file anything but a bug.
  assert.throws(
    () =>
      createReportService(store, config).create({
        ...reportInput(0),
        category: 'feature',
      }),
    /bug/
  )
})

test('the launcher posts its embed without suppressing it', async (t) => {
  const store = openDatabase(':memory:')
  t.after(() => store.close())
  let sent
  const channels = new Map([
    ['forum', { id: 'forum', type: ChannelType.GuildForum, guildId: 'guild' }],
    [
      'launcher',
      {
        guildId: 'guild',
        isTextBased: () => true,
        messages: { fetch: async () => new Collection() },
        send: async (payload) => {
          sent = payload
          return { id: 'launcher-message' }
        },
      },
    ],
  ])
  await createReportDiscord(
    {
      user: { id: 'bot' },
      channels: { fetch: async (id) => channels.get(id) },
    },
    {
      config: {
        forumChannelId: 'forum',
        launcherChannelId: 'launcher',
        supportChannelIds: ['support-forum'],
      },
      store,
      logger: { debug() {}, warn() {} },
    }
  ).ready()
  assert.equal(sent.flags, 0)
  assert.deepEqual(sent.allowedMentions, { parse: [] })
  const embed = sent.embeds[0].toJSON()
  assert.equal(embed.title, 'Report a Bug')
  assert.ok(embed.fields.some((field) => field.value.includes('<#forum>')))
})

test('startup recovery leaves reports sent or cancelled meanwhile alone and remembers deleted posts by id', async (t) => {
  t.mock.timers.enable({ apis: ['Date'] })
  const store = openDatabase(':memory:')
  t.after(() => store.close())
  // user-0 has an open report, user-1 and user-2 never got their post, and
  // user-3's post is remembered as deleted. Older versions also wrote an
  // entry under a null thread id.
  const reports = createReportService(store, {})
  const [open, , , gone] = ['user-0', 'user-1', 'user-2', 'user-3'].map(
    (reporterId) => reports.create({ ...reportInput(0), reporterId })
  )
  reports.attachThread(open.id, 'thread-0', 'starter')
  reports.attachThread(gone.id, 'thread-gone', 'starter')
  store.setCursor('discord:deleted-thread:thread-gone', 'true')
  store.setCursor('discord:deleted-thread:null', 'true')
  t.mock.timers.tick(1000)
  const unknownChannel = Object.assign(new Error('Unknown Channel'), {
    code: 10003,
  })
  const post = (id, name) => {
    const thread = {
      id,
      name,
      archived: false,
      setArchived: async (archived) => (thread.archived = archived),
      fetchStarterMessage: async () => {
        // Deleted before it could be attached.
        if (id === 'thread-2') throw unknownChannel
        return { id: 'starter' }
      },
      members: {
        add: async () => {
          // Deleted right after it was attached.
          if (id === 'thread-1') throw unknownChannel
          // Keeps a restore from archiving the thread again.
          if (id === 'thread-0') throw new Error('Internal Server Error')
        },
      },
      messages: { edit: async () => {} },
    }
    return thread
  }
  const openThread = post('thread-0', 'Invented title')
  const posts = []
  const memberPosting = Promise.withResolvers()
  const memberPosted = Promise.withResolvers()
  let creates = 0
  const forum = {
    id: 'forum',
    type: ChannelType.GuildForum,
    guildId: 'fake-guild',
    threads: {
      fetchActive: async () => ({ threads: new Collection() }),
      fetchArchived: async () => ({
        threads: new Collection(),
        hasMore: false,
      }),
      create: async ({ name }) => {
        // The first post is the member's, still being created while
        // startup recovers the others.
        if (++creates === 1) {
          memberPosting.resolve()
          await memberPosted.promise
        }
        posts.push(post(`thread-${posts.length + 1}`, name))
        return posts.at(-1)
      },
    },
  }
  let discord
  let submitting
  const launcher = {
    guildId: 'fake-guild',
    isTextBased: () => true,
    messages: { fetch: async () => new Collection() },
    // While startup posts the launcher, a member sends the bug form and
    // user-0 cancels their report, which archives its post.
    send: async () => {
      submitting = submit(discord, 'member')
      reports.cancel(open.id, 'user-0')
      openThread.archived = true
      await memberPosting.promise
      return { id: 'launcher-message' }
    },
  }
  const fetched = []
  discord = createReportDiscord(
    {
      channels: {
        fetch: async (id) => {
          fetched.push(id)
          return (
            { forum, launcher, 'thread-0': openThread }[id] ??
            posts.find((thread) => thread.id === id)
          )
        },
      },
    },
    {
      config: {
        forumChannelId: 'forum',
        launcherChannelId: 'launcher',
        supportChannelIds: [],
      },
      store,
      logger: { debug() {}, warn() {} },
    }
  )
  await discord.ready()
  memberPosted.resolve()
  // One post each for user-1, user-2 and the member, despite the null entry.
  assert.equal(
    await submitting,
    'Your report is open in <#thread-3>. Add images or text logs there, then choose Done or No Files.'
  )
  assert.deepEqual(
    posts.map((thread) => thread.id),
    ['thread-1', 'thread-2', 'thread-3']
  )
  assert.equal(openThread.archived, true)
  assert.equal(fetched.includes('thread-gone'), false)
  // A post deleted after it was attached is remembered by its id; one
  // deleted before leaves no entry, so the old null entry is untouched.
  assert.equal(
    store.getCursor('discord:deleted-thread:thread-1')?.cursor,
    'true'
  )
  assert.equal(store.getCursor('discord:deleted-thread:null').updated_at, 0)
})

test('one failed report restore or a bad App key stops nothing else; a failed setup keeps sync off', async (t) => {
  t.mock.timers.enable({ apis: ['Date'] })
  // GitHub refuses every request, so a started bridge claims the queued
  // publish job once and then warns.
  t.mock.method(
    globalThis,
    'fetch',
    async () => new Response('', { status: 500 })
  )
  const key = generateKeyPairSync('rsa', {
    modulusLength: 2048,
  }).privateKey.export({ type: 'pkcs8', format: 'pem' })
  const syncFailed =
    'GitHub sync failed. Check the App configuration and permissions.'
  for (const [overrides, restoring, warnings, attempts] of [
    [{}, true, [syncFailed], 1],
    [
      { forumChannelId: 'missing' },
      false,
      ['Report setup failed. Check the forum, launcher, and bot permissions.'],
      0,
    ],
    [
      { githubPrivateKey: 'not a key' },
      true,
      ['GitHub sync could not start. Check GITHUB_PRIVATE_KEY.'],
      0,
    ],
  ]) {
    const store = openDatabase(':memory:')
    t.after(() => store.close())
    const reports = createReportService(store, { githubEnabled: true })
    const [first, second] = [0, 30000].map((now) =>
      reports.create(reportInput(now))
    )
    reports.attachThread(first.id, 'thread-a', 'control-a')
    reports.attachThread(second.id, 'thread-b', 'control-b')
    reports.finish(second.id, 'fake-user')
    reports.requestPublish(second.id, { staff: true, guildId: 'fake-guild' })
    const edited = []
    const debugged = []
    const warned = []
    const thread = (id) => ({
      members: {
        add: async () => {
          if (id === 'thread-a')
            throw Object.assign(new Error('Internal Server Error'), {
              status: 500,
            })
        },
      },
      messages: { edit: async () => edited.push(id) },
    })
    const channels = new Map([
      [
        'forum',
        { id: 'forum', type: ChannelType.GuildForum, guildId: 'fake-guild' },
      ],
      [
        'launcher',
        {
          guildId: 'fake-guild',
          isTextBased: () => true,
          messages: { fetch: async () => new Collection() },
          send: async () => ({ id: 'launcher-message' }),
        },
      ],
      ['thread-a', thread('thread-a')],
      ['thread-b', thread('thread-b')],
    ])
    const handlers = {}
    const ctx = {
      store,
      cleanup: [],
      logger: {
        debug: (message) => debugged.push(message),
        warn: (message) => warned.push(message),
      },
      config: {
        githubEnabled: true,
        forumChannelId: 'forum',
        launcherChannelId: 'launcher',
        supportChannelIds: [],
        githubAppId: '1',
        githubInstallationId: '2',
        githubRepository: 'Example/scratch',
        githubPrivateKey: key,
        ...overrides,
      },
    }
    reportsCapability.register(
      {
        user: { id: 'bot' },
        channels: { fetch: async (id) => channels.get(id) },
        on() {},
        once: (event, listener) => (handlers[event] = listener),
      },
      ctx
    )
    await handlers.clientReady()
    for (const cleanup of ctx.cleanup) await cleanup()
    // The failed report gets one debug line and the next one is restored.
    assert.deepEqual(edited, restoring ? ['thread-b'] : [])
    assert.equal(
      debugged.filter(
        (message) =>
          message === `Report ${first.id} could not restore its thread:`
      ).length,
      restoring ? 1 : 0
    )
    assert.deepEqual(warned, warnings)
    assert.equal(
      store.db.prepare('SELECT attempts FROM jobs').get().attempts,
      attempts
    )
  }
})

test('report threads explain refused files and log failed downloads at debug', async (t) => {
  const store = openDatabase(':memory:')
  t.after(() => store.close())
  const reports = createReportService(store, {})
  const report = reports.create(reportInput(0))
  reports.attachThread(report.id, 'fake-thread', 'fake-control')
  let download
  t.mock.method(globalThis, 'fetch', async () => download())
  const logs = []
  const discord = createReportDiscord(
    {},
    {
      config: { attachmentMaxBytes: 100 },
      store,
      logger: {
        debug: (...args) => logs.push(['debug', ...args]),
        warn: (...args) => logs.push(['warn', ...args]),
      },
    }
  )
  const log = {
    name: 'app.log',
    contentType: 'text/plain',
    url: 'https://cdn.discordapp.com/attachments/fake/app.log',
  }
  const png = { ...log, name: 'app.png', contentType: 'image/png' }
  const body = (text) => () => new Response(text)
  const send = (file, reply) =>
    discord.message({
      channelId: 'fake-thread',
      author: { id: 'fake-user', bot: false },
      content: '',
      attachments: [{ ...file, id: 'fake-file', size: 10 }],
      reply,
    })
  // A confirmation that fails after the save must not ask for the file again.
  download = body('Invented log line')
  const replies = []
  await assert.rejects(
    send(log, async (message) => {
      replies.push(message.content)
      if (replies.length === 1) throw new Error('Service Unavailable')
    }),
    { message: 'Service Unavailable' }
  )
  assert.equal(reports.attachments(report.id).length, 1)
  assert.ok(!replies.some((text) => text.includes('could not be saved')))
  const fail = () => {
    throw new TypeError('fetch failed')
  }
  // The reporter chose Done while the file was downloading.
  const late = () => {
    reports.finish(report.id, 'fake-user')
    return new Response('Invented log line')
  }
  // [file, download, what the reply says]
  const cases = [
    [{ ...log, name: 'app.exe' }, null, 'Only PNG, JPEG, GIF, WebP images'],
    [{ ...log, url: 'http://internal.local/app.log' }, null, 'Discord hosting'],
    [log, body(''), 'Empty files are not accepted.'],
    [png, body('not an image'), 'does not match its image type.'],
    [log, body('a\0b'), 'This file contains binary data.'],
    [log, fail, 'The file could not be saved. Please try again in a moment.'],
    [log, late, 'This report is not collecting files.'],
  ]
  for (const [file, response, reply] of cases) {
    download = response
    let sent
    await send(file, async (message) => (sent = message.content))
    assert.ok(sent.includes(reply), sent)
  }
  assert.deepEqual(
    logs.map(([level]) => level),
    ['debug']
  )
  assert.equal(logs[0].at(-1).message, 'fetch failed')
})

test('attachment allowlist rejects size, executables and disguised binary files', async (t) => {
  assert.match(
    classifyAttachment(
      { name: 'large.png', size: 101, contentType: 'image/png' },
      100
    ).error,
    /100 bytes/
  )
  assert.match(
    classifyAttachment(
      { name: 'app.exe', size: 10, contentType: 'application/octet-stream' },
      100
    ).error,
    /Only/
  )
  const file = {
    name: 'fake.log',
    size: 4,
    contentType: 'text/plain',
    url: 'https://cdn.discordapp.com/attachments/fake/log',
  }
  let body
  t.mock.method(globalThis, 'fetch', async () => new Response(body))
  for (const log of [
    '7z extraction failed',
    'MZ header not found',
    'PK constraint failed',
    'Rar! archive skipped',
  ]) {
    body = log
    await assert.doesNotReject(downloadAttachment(file, 100))
  }
  // A 7z header is not valid UTF-8 and a zip header holds a NUL byte.
  for (const header of [
    [0x37, 0x7a, 0xbc, 0xaf, 0x27, 0x1c],
    [0x50, 0x4b, 0x03, 0x04, 0x14, 0x00],
  ]) {
    body = Buffer.from(header)
    await assert.rejects(downloadAttachment(file, 100), /binary/)
  }
  body = 'not an image'
  await assert.rejects(
    downloadAttachment(
      { ...file, name: 'fake.png', contentType: 'image/png' },
      100
    ),
    /does not match/
  )
  // One URL per check: the host, then the protocol.
  for (const url of [
    'https://internal.local/log',
    'http://cdn.discordapp.com/attachments/fake/log',
  ])
    await assert.rejects(
      downloadAttachment({ ...file, url }, 100),
      /Discord hosting/
    )
})
