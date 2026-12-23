import test from 'node:test'
import assert from 'node:assert/strict'
import { generateKeyPairSync, verify } from 'node:crypto'
import { openDatabase } from '../src/db.js'
import { createReportService } from '../src/capabilities/reports/service.js'
import { createGitHub, GitHubError } from '../src/github/client.js'
import { createBridge } from '../src/github/bridge.js'
import { createDiscordRelay } from '../src/github/discord-relay.js'
import { retryAfterMs } from '../src/lib/http.js'
import {
  reportMarker,
  commentMarker,
  hasMarker,
  ownsMarker,
} from '../src/github/markers.js'

const fields = {
  title: 'Invented title',
  version: 'fake version',
  server: 'Plex',
  happened: 'Invented collection fails',
  steps: 'Run Test Media',
}
const logger = { debug() {}, warn() {} }
const MAX_JOB_ATTEMPTS = 5

function setup(t) {
  const clock = Date.now() + 60000
  const store = openDatabase(':memory:')
  t.after(() => store.close())
  const reports = createReportService(store, { githubEnabled: true })
  const report = reports.create({
    guildId: 'scratch-guild',
    reporterId: 'fake-user',
    category: 'bug',
    fields,
    now: 0,
  })
  reports.attachThread(report.id, 'fake-thread', 'fake-control')
  reports.finish(report.id, 'fake-user')
  const issues = []
  const comments = []
  const requests = []
  const relayed = []
  let etag = '"one"'
  const github = {
    root: '/repos/Example/scratch',
    ensureLabels: async () => {},
    list: async (path) => (path.includes('/comments') ? comments : issues),
    request: async (method, path, body, options) => {
      requests.push({ method, path, body, options })
      if (method === 'POST' && path.endsWith('/issues')) {
        const issue = {
          ...body,
          number: issues.length + 1,
          user: { type: 'Bot' },
          html_url: 'https://github.com/Example/scratch/issues/1',
          state: 'open',
          labels: body.labels.map((name) => ({ name })),
          updated_at: '2026-11-02T12:00:00Z',
        }
        issues.push(issue)
        return { data: issue }
      }
      if (method === 'POST' && path.endsWith('/comments')) {
        const comment = {
          ...body,
          id: comments.length + 1,
          user: { type: 'Bot', login: 'fake-app[bot]' },
          created_at: '2026-11-02T12:00:00Z',
        }
        comments.push(comment)
        return { data: comment }
      }
      if (method === 'PATCH') {
        issues[0].state = body.state
        return { data: issues[0] }
      }
      if (/\/issues\/\d+$/.test(path)) return { data: issues[0] }
      if (options?.etag === etag) return { status: 304, etag }
      return { status: 200, data: issues, etag }
    },
  }
  const relay = {
    published: async () => {},
    issueState: async (report, issue) => relayed.push(['state', issue.state]),
    comment: async (report, comment) => {
      relayed.push(['comment', comment.id])
      return 'fake-discord-message'
    },
  }
  return {
    store,
    reports,
    report,
    github,
    issues,
    comments,
    requests,
    relayed,
    relay,
    change: () => {
      etag = '"two"'
    },
    bridge: () =>
      createBridge({ store, github, relay, logger, now: () => clock }),
  }
}

test('App JWT uses RS256 and installation tokens are cached', async () => {
  const { privateKey, publicKey } = generateKeyPairSync('rsa', {
    modulusLength: 2048,
  })
  let exchanges = 0
  let authorization
  const client = createGitHub(
    {
      githubPrivateKey: privateKey.export({ type: 'pkcs8', format: 'pem' }),
      githubAppId: '123',
      githubInstallationId: '456',
      githubRepository: 'Example/scratch',
    },
    {
      now: () => 1000000,
      fetchFn: async (url, options) => {
        if (url.endsWith('/access_tokens')) {
          exchanges += 1
          authorization = options.headers.Authorization
          return Response.json({
            token: 'fake-installation-token',
            expires_at: new Date(1000000 + 3600000).toISOString(),
          })
        }
        assert.equal(
          options.headers.Authorization,
          'Bearer fake-installation-token'
        )
        return Response.json([])
      },
    }
  )
  await client.list('/repos/Example/scratch/issues')
  await client.list('/repos/Example/scratch/issues')
  assert.equal(exchanges, 1)
  const [scheme, jwt] = authorization.split(' ')
  assert.equal(scheme, 'Bearer')
  const [header, payload, signature] = jwt.split('.')
  assert.equal(JSON.parse(Buffer.from(header, 'base64url')).alg, 'RS256')
  const claims = JSON.parse(Buffer.from(payload, 'base64url'))
  assert.equal(claims.exp - claims.iat, 600)
  assert.ok(
    verify(
      'RSA-SHA256',
      Buffer.from(`${header}.${payload}`),
      publicKey,
      Buffer.from(signature, 'base64url')
    )
  )
})

test('racing publish requests produce one job and one issue', async (t) => {
  const env = setup(t)
  const publish = () =>
    env.reports.requestPublish(env.report.id, {
      staff: true,
      guildId: 'scratch-guild',
    })
  await Promise.all([
    Promise.resolve().then(publish),
    Promise.resolve().then(publish),
  ])
  const bridge = env.bridge()
  await Promise.all([bridge.runJobs(), bridge.runJobs()])
  assert.equal(env.issues.length, 1)
  assert.match(env.issues[0].body, /maintainerr-discord:report:/)
  assert.equal(env.reports.get(env.report.id).state, 'published')
})

test('restart after remote issue creation recovers through its marker', async (t) => {
  // Until our bot id is learned any bot's marker counts; once it is, an issue
  // another app copied our marker into is not ours. The issues API lists pull
  // requests too, and one carrying our marker is never ours.
  for (const [botId, adopted] of [
    [null, 98],
    ['7', 99],
  ]) {
    const env = setup(t)
    env.reports.requestPublish(env.report.id, {
      staff: true,
      guildId: 'scratch-guild',
    })
    if (botId) {
      // An earlier write bound the repository and learned our bot id.
      env.store.setCursor('github:repository', '/repos/example/scratch')
      env.store.setCursor('github:bot', botId)
    }
    for (const [number, id, pull_request] of [
      [97, 7, {}],
      [98, 9],
      [99, 7],
    ])
      env.issues.push({
        number,
        user: { type: 'Bot', id },
        body: reportMarker(env.report.id),
        html_url: `https://github.com/Example/scratch/issues/${number}`,
        pull_request,
      })
    await env.bridge().runJobs()
    assert.equal(env.issues.length, 3)
    assert.equal(env.reports.get(env.report.id).issue_number, adopted)
    assert.equal(
      env.requests.filter((request) => request.method === 'POST').length,
      0
    )
  }
})

test('comment markers recover a crashed relay and bot comments never bounce back', async (t) => {
  const env = setup(t)
  env.reports.requestPublish(env.report.id, {
    staff: true,
    guildId: 'scratch-guild',
  })
  const bridge = env.bridge()
  await bridge.runJobs()
  env.comments.push({
    id: 55,
    body: commentMarker('fake-message'),
    user: { type: 'Bot', id: 7 },
    created_at: '2026-11-02T12:00:00Z',
  })
  await bridge.relayReply({
    reportId: env.report.id,
    messageId: 'fake-message',
    author: 'fake',
    body: 'a human reply',
  })
  await bridge.relayReply({
    reportId: env.report.id,
    messageId: 'fake-message',
    author: 'fake',
    body: 'a human reply',
  })
  // A reply that quotes a relayed GitHub comment carries its marker.
  await bridge.relayReply({
    reportId: env.report.id,
    messageId: 'quoting-message',
    author: 'fake',
    body: 'Quoted reply\n-# maintainerr-discord:github:55:0',
  })
  assert.equal(env.comments.length, 1)
  // After a restart, the bot id learned from comment 55 applies from the
  // first lookup: another app's comment with our marker is not ours, and our
  // own comment is still recovered.
  env.comments.push(
    {
      id: 56,
      body: commentMarker('own-message'),
      user: { type: 'Bot', id: 7 },
      created_at: '2026-11-02T12:00:00Z',
    },
    {
      id: 57,
      body: commentMarker('next-message'),
      user: { type: 'Bot', id: 9 },
      created_at: '2026-11-02T12:00:00Z',
    }
  )
  const restarted = env.bridge()
  for (const messageId of ['next-message', 'own-message'])
    await restarted.relayReply({
      reportId: env.report.id,
      messageId,
      author: 'fake',
      body: 'another human reply',
    })
  assert.equal(env.comments.length, 4)
  assert.deepEqual(
    env.store.db
      .prepare(
        "SELECT source_id, remote_id FROM sync WHERE direction = 'discord-github' ORDER BY source_id"
      )
      .all()
      .map(({ source_id, remote_id }) => [source_id, remote_id]),
    [
      ['fake-message', '55'],
      ['next-message', '4'],
      ['own-message', '56'],
    ]
  )
  // Another app's comment, and a comment carrying our marker whoever wrote it,
  // are not relayed to Discord.
  env.comments.push(
    {
      id: 58,
      body: 'Build passed',
      user: { type: 'Bot', login: 'fake-ci[bot]' },
      created_at: '2026-11-02T12:00:01Z',
    },
    {
      id: 59,
      body: `${commentMarker('copied-message')}\nCopied reply`,
      user: { type: 'User', login: 'fake-user' },
      created_at: '2026-11-02T12:00:01Z',
    }
  )
  await bridge.poll()
  assert.equal(env.relayed.filter(([kind]) => kind === 'comment').length, 0)
  // GitHub can convert an issue into a pull request. Poll then leaves that
  // report alone: a reply after the merge changes nothing in Discord, and the
  // pull request is not reopened or otherwise written to.
  env.change()
  Object.assign(env.issues[0], {
    pull_request: { merged_at: '2026-11-02T12:00:01Z' },
    state: 'closed',
    closed_at: '2026-11-02T12:00:01Z',
  })
  env.comments.push({
    id: 60,
    body: 'A reply after the merge',
    user: { type: 'User', login: 'fake-user' },
    created_at: '2026-11-02T12:00:02Z',
  })
  const relayed = env.relayed.length
  const sent = env.requests.length
  await bridge.poll()
  assert.equal(env.relayed.length, relayed)
  assert.deepEqual(
    env.requests.slice(sent).map(({ method }) => method),
    ['GET']
  )
  assert.equal(env.issues[0].state, 'closed')
  // A bot's message is never queued, and a repeated human message is queued
  // once and writes nothing.
  const human = {
    id: 'human-message',
    author: { bot: false, username: 'fake-user' },
    content: 'A human reply',
    attachments: { size: 0 },
  }
  const writes = () =>
    env.store.db.prepare('SELECT total_changes() AS count').get().count
  for (const [message, queued, written] of [
    [
      {
        id: 'bot-message',
        author: { bot: true },
        content: 'relayed',
        attachments: { size: 0 },
      },
      0,
      0,
    ],
    [human, 1, 1],
    [human, 1, 0],
  ]) {
    const before = writes()
    env.reports.queueReply(env.reports.get(env.report.id), message)
    assert.equal(writes() - before, written)
    assert.equal(
      env.store.db
        .prepare("SELECT count(*) AS count FROM jobs WHERE kind = 'comment'")
        .get().count,
      queued
    )
  }
  for (const [body, marked] of [
    ['-# maintainerr-discord:github:55:0', true],
    ['Relayed reply\n-# maintainerr-discord:github:55:1', true],
    // Mid-line text is not a marker, so the reply is still relayed.
    ['See -# maintainerr-discord:github:55:1', false],
    ['<!--\n  maintainerr-discord:message:7 -->\nRelayed reply', true],
    ['maintainerr-discord:message:7', false],
    ['<!-- note --> maintainerr-discord:message:7', false],
    ['<!-- note -->\n<!-- maintainerr-discord:report:7 -->', true],
    [null, false],
  ])
    assert.equal(hasMarker(body), marked, String(body))
})

test('user text cannot impersonate a bot-owned idempotency marker', () => {
  const marker = reportMarker('fake-id')
  assert.equal(
    ownsMarker({ user: { type: 'User' }, body: marker }, marker),
    false
  )
  assert.equal(
    ownsMarker(
      { user: { type: 'Bot' }, body: `quoted text\n${marker}` },
      marker
    ),
    false
  )
  assert.equal(
    ownsMarker({ user: { type: 'Bot' }, body: `${marker}\nreport` }, marker),
    true
  )
  // Once our own bot id is known, another app's bot cannot claim the marker.
  assert.equal(
    ownsMarker(
      { user: { type: 'Bot', id: 7 }, body: `${marker}\nx` },
      marker,
      7
    ),
    true
  )
  assert.equal(
    ownsMarker(
      { user: { type: 'Bot', id: 9 }, body: `${marker}\nx` },
      marker,
      7
    ),
    false
  )
})

test('Retry-After is read the same way for every client', () => {
  const now = 1000000
  const at = (value) =>
    retryAfterMs(new Headers(value ? { 'retry-after': value } : {}), now)
  assert.equal(at('5'), 5000)
  assert.equal(at('0'), 0, 'retry immediately is not the same as absent')
  assert.equal(at(new Date(now + 30000).toUTCString()), 30000)
  assert.equal(at(new Date(now - 30000).toUTCString()), 0, 'past dates clamp')
  assert.equal(at('soon'), null)
  assert.equal(at('1e3'), null, 'delay-seconds are digits only')
  assert.equal(at(null), null)
})

test('a permissions 403 is not a rate limit, and rate limits wait as GitHub asks', async () => {
  const { privateKey } = generateKeyPairSync('rsa', { modulusLength: 2048 })
  const config = {
    githubPrivateKey: privateKey.export({ type: 'pkcs8', format: 'pem' }),
    githubAppId: '123',
    githubInstallationId: '456',
    githubRepository: 'Example/scratch',
  }
  const now = 1800000000000
  const quota = {
    'x-ratelimit-remaining': '4990',
    'x-ratelimit-reset': String(now / 1000 + 3500),
  }
  const spent = { ...quota, 'x-ratelimit-remaining': '0' }
  // The token exchange and an API request read each failure the same way.
  for (const [status, headers, retryAt, message] of [
    [403, quota, undefined, 'Resource not accessible by integration'],
    [403, spent, now + 3500000],
    [403, quota, now + 60000, 'You have exceeded a secondary rate limit.'],
    [429, {}, now + 60000],
    [429, quota, now + 60000],
    [403, { ...quota, 'retry-after': '30' }, now + 30000],
    [403, { ...spent, 'retry-after': '30' }, now + 30000],
    // Only a 403 or a 429 can be a rate limit.
    [503, { 'retry-after': '30' }, undefined, 'Upstream rate limit exceeded.'],
  ])
    for (const exchange of [true, false]) {
      const client = createGitHub(config, {
        now: () => now,
        fetchFn: async (url) =>
          url.endsWith('/access_tokens') && !exchange
            ? Response.json({
                token: 'fake-installation-token',
                expires_at: new Date(now + 3600000).toISOString(),
              })
            : Response.json({ message }, { status, headers }),
      })
      await assert.rejects(
        client.request('GET', '/repos/Example/scratch/issues'),
        { status, retryAt }
      )
    }
})

test('unchanged poll makes one conditional request and closing and replying change both states', async (t) => {
  const env = setup(t)
  env.reports.requestPublish(env.report.id, {
    staff: true,
    guildId: 'scratch-guild',
  })
  await env.bridge().runJobs()
  const messages = []
  let failArchive = false
  const thread = {
    archived: false,
    name: 'Fake report [abcd1234]',
    parentId: 'fake-forum',
    appliedTags: [],
    setArchived: async (archived) => {
      if (archived && failArchive)
        throw Object.assign(new Error('Missing Permissions'), { code: 50013 })
      thread.archived = archived
    },
    messages: {
      fetch: async () => ({
        find: (predicate) => messages.find(predicate),
        size: messages.length,
      }),
    },
    send: async (payload) => {
      assert.equal(thread.archived, false)
      const message = {
        ...payload,
        id: `reply-${messages.length + 1}`,
        author: { id: 'fake-bot' },
      }
      messages.push(message)
      return message
    },
  }
  const lines = []
  const relay = createDiscordRelay(
    {
      user: { id: 'fake-bot' },
      channels: {
        fetch: async (id) => {
          if (id === 'fake-thread') return thread
          assert.equal(id, 'fake-forum')
          return { availableTags: [] }
        },
      },
    },
    { logger: { debug: (line) => lines.push(line) } }
  )
  const request = env.github.request
  env.github.request = async (...args) =>
    structuredClone(await request(...args))
  const bridge = (log = logger) =>
    createBridge({
      store: env.store,
      github: env.github,
      relay,
      logger: log,
      now: () => Date.parse('2026-11-02T12:02:00Z'),
    })
  env.issues[0].state = 'closed'
  env.issues[0].closed_at = '2026-11-02T12:00:00Z'
  // A maintainer's closing comment, posted before the close, keeps it closed.
  env.comments.push({
    id: 122,
    body: 'Fixed in the next release',
    user: { login: 'fake-maintainer', type: 'User' },
    created_at: '2026-11-02T11:59:59Z',
  })
  await bridge().poll()
  assert.equal(env.issues[0].state, 'closed')
  assert.equal(thread.archived, true)
  assert.equal(messages.length, 1)
  assert.match(messages[0].content, /Fixed in the next release/)
  const before = env.requests.length
  await bridge().poll()
  assert.equal(env.requests.length - before, 1)
  assert.equal(env.requests.at(-1).options.etag, '"one"')
  assert.equal(thread.archived, true)
  env.change()
  env.comments.push({
    id: 123,
    body: 'Human reply',
    user: { login: 'fake-user', type: 'User' },
    created_at: '2026-11-02T12:00:01Z',
  })
  await bridge().poll()
  assert.equal(env.issues[0].state, 'open')
  assert.equal(thread.archived, false)
  assert.equal(messages.length, 2)
  assert.match(messages[1].content, /Human reply/)
  await bridge().poll()
  assert.equal(messages.length, 2)

  env.issues[0].state = 'closed'
  env.issues[0].closed_at = '2026-11-02T12:01:00Z'
  env.comments.push({
    id: 124,
    body: 'Closing reply',
    user: { login: 'fake-maintainer', type: 'User' },
    created_at: env.issues[0].closed_at,
  })
  env.store.deleteCursor('github:issues')
  failArchive = true
  const warnings = []
  const live = bridge({ debug() {}, warn: (message) => warnings.push(message) })
  // A refusal is retried every poll but warns once per outage.
  await live.poll()
  await live.poll()
  assert.equal(warnings.length, 1)
  assert.equal(messages.length, 3)
  assert.equal(env.store.getCursor('github:issues').etag, null)
  failArchive = false
  await live.poll()
  assert.equal(env.issues[0].state, 'closed')
  assert.equal(thread.archived, true)
  assert.equal(messages.length, 3)
  assert.equal(
    env.requests.filter(({ method }) => method === 'PATCH').length,
    1
  )
  failArchive = true
  env.store.deleteCursor('github:issues')
  await live.poll()
  assert.equal(warnings.length, 2)
  assert.deepEqual(lines, [
    '[github] Archived Fake report [abcd1234] because #1 is closed.',
    '[github] Unarchived Fake report [abcd1234] to post a message.',
    '[github] Archived Fake report [abcd1234] because #1 is closed.',
  ])
})

test('only a rate limit stops the rest of the claimed work until it expires', async (t) => {
  for (const [error, attempts] of [
    [new GitHubError(429, Date.now() + 3600000), [1, 0]],
    [new GitHubError(403, Date.now() + 3600000), [1, 0]],
    // A permissions 403 fails only its own job.
    [new GitHubError(403), [1, 1]],
  ]) {
    const env = setup(t)
    const second = env.reports.create({
      guildId: 'scratch-guild',
      reporterId: 'another-user',
      category: 'bug',
      fields,
      now: 0,
    })
    env.reports.attachThread(second.id, 'another-thread', 'another-control')
    env.reports.finish(second.id, 'another-user')
    for (const report of [env.report, second])
      env.reports.requestPublish(report.id, {
        staff: true,
        guildId: 'scratch-guild',
      })
    let calls = 0
    env.github.list = async () => {
      calls += 1
      throw error
    }
    await env.bridge().runJobs()
    assert.equal(calls, attempts[0] + attempts[1])
    // An unclaimed job keeps all of its attempts.
    assert.deepEqual(
      env.store.db
        .prepare('SELECT attempts FROM jobs ORDER BY id')
        .all()
        .map((job) => job.attempts),
      attempts
    )
  }
})

test('a rate-limited poll waits quietly and a failing poll warns once per outage', async (t) => {
  const env = setup(t)
  let clock = Date.now()
  const warnings = []
  const bridge = createBridge({
    store: env.store,
    github: env.github,
    relay: env.relay,
    logger: { debug() {}, warn: (message) => warnings.push(message) },
    now: () => clock,
  })
  const request = env.github.request
  let fail
  let polls = 0
  env.github.request = async (...args) => {
    polls += 1
    if (fail) throw fail()
    return request(...args)
  }
  // start() runs one tick at once and stop() waits for it.
  const tick = async (ms) => {
    clock += ms
    bridge.start()
    await bridge.stop()
  }
  for (const status of [429, 403]) {
    fail = () => new GitHubError(status, clock + 120000)
    await tick(120000)
    await tick(60000)
  }
  assert.equal(polls, 2, 'nothing is sent before a rate limit expires')
  assert.deepEqual(warnings, [])
  fail = () => new GitHubError(403)
  await tick(60000)
  // Jobs run between polls, but only a successful poll ends the outage.
  await tick(5000)
  await tick(60000)
  assert.equal(polls, 4)
  assert.equal(warnings.length, 1)
  fail = null
  await tick(60000)
  fail = () => new GitHubError(403)
  await tick(60000)
  assert.equal(warnings.length, 2)
})

test('a deleted report thread exhausts the job once and staff receive exactly one notice across restart', async (t) => {
  const env = setup(t)
  let clock = Date.now() + 60000
  const notices = []
  const warnings = []
  let attempts = 0
  const missingThread = () =>
    Object.assign(new Error('Unknown Channel'), { code: 10003 })
  const launcher = {
    messages: {
      fetch: async () => ({
        find: (predicate) => notices.find(predicate),
        size: notices.length,
        last: () => notices.at(-1),
      }),
    },
    send: async (message) => {
      const sent = {
        id: `notice-${notices.length + 1}`,
        ...message,
        author: { id: 'fake-bot' },
      }
      notices.push(sent)
      return sent
    },
  }
  const client = {
    user: { id: 'fake-bot' },
    channels: {
      fetch: async (id) => {
        if (id === 'fake-thread') throw missingThread()
        assert.equal(id, 'fake-launcher')
        return launcher
      },
    },
  }
  const ctx = {
    store: env.store,
    config: { launcherChannelId: 'fake-launcher', staffRoleId: 'fake-staff' },
    reports: {
      update: async () => {
        attempts += 1
        throw missingThread()
      },
    },
  }
  const bridge = () =>
    createBridge({
      store: env.store,
      github: env.github,
      relay: createDiscordRelay(client, ctx),
      logger: { debug() {}, warn: (...args) => warnings.push(args) },
      now: () => clock,
    })
  env.reports.requestPublish(env.report.id, {
    staff: true,
    guildId: 'scratch-guild',
  })
  const setCursor = env.store.setCursor.bind(env.store)
  let crash = true
  env.store.setCursor = (key, cursor, ...args) => {
    if (key.startsWith('job:failure:') && cursor === 'notified' && crash) {
      crash = false
      throw new Error('Crash after Discord accepted the notice')
    }
    return setCursor(key, cursor, ...args)
  }
  const worker = bridge()
  for (let attempt = 1; attempt <= MAX_JOB_ATTEMPTS; attempt += 1) {
    await worker.runJobs()
    const job = env.store.db.prepare('SELECT * FROM jobs').get()
    assert.equal(job.attempts, attempt)
    assert.equal(
      job.status,
      attempt === MAX_JOB_ATTEMPTS ? 'failed' : 'pending'
    )
    clock += 3600001
  }
  const failed = env.store.failedJobs()[0]
  assert.ok(failed.completed_at)
  assert.deepEqual(env.store.claimBatch({ now: clock }), [])
  assert.equal(notices.length, 1)
  assert.match(notices[0].content, /<@&fake-staff>/)
  assert.ok(notices[0].content.includes(env.report.id))
  assert.match(notices[0].content, /thread is deleted or inaccessible/)
  // The alert exists to reach a human, so the staff role must be allowed
  // through; parse stays empty so nothing else, including everyone, can ping.
  assert.deepEqual(notices[0].allowedMentions, {
    parse: [],
    roles: ['fake-staff'],
    users: [],
  })
  const restarted = bridge()
  for (let tick = 0; tick < 3; tick += 1) await restarted.runJobs()
  await restarted.poll()
  assert.equal(attempts, MAX_JOB_ATTEMPTS)
  assert.equal(notices.length, 1)
  assert.equal(warnings.length, 1)
  assert.equal(
    env.store.getCursor(`job:failure:${failed.created_at}:${failed.id}`).cursor,
    'notified'
  )
})

test('a failure notice keeps its launcher destination across permission recovery', async (t) => {
  for (const code of [50001, 50013, null]) {
    const store = openDatabase(':memory:')
    t.after(() => store.close())
    const sent = []
    let inaccessible = true
    const client = {
      user: { id: 'fake-bot' },
      channels: {
        fetch: async (id) => {
          if (id === 'fake-thread' && inaccessible) {
            if (code === null) return null
            throw Object.assign(new Error('Missing access or permissions'), {
              code,
            })
          }
          return {
            messages: {
              fetch: async () => ({
                find: (predicate) =>
                  sent
                    .filter((message) => message.channelId === id)
                    .find(predicate),
                size: sent.filter((message) => message.channelId === id).length,
              }),
            },
            send: async (message) => {
              const notice = {
                ...message,
                id: `notice-${sent.length}`,
                channelId: id,
                author: client.user,
              }
              sent.push(notice)
              return notice
            },
          }
        },
      },
    }
    const ctx = {
      store,
      config: { launcherChannelId: 'fake-launcher', staffRoleId: 'fake-staff' },
    }
    const report = {
      id: 'fake-report',
      guild_id: 'fake-guild',
      thread_id: 'fake-thread',
    }
    const job = { id: 1, created_at: 1000, kind: 'publish', attempts: 5 }
    await createDiscordRelay(client, ctx).failed(report, job)
    assert.equal(sent.length, 1)
    assert.equal(sent[0].channelId, 'fake-launcher')
    inaccessible = false
    await createDiscordRelay(client, ctx).failed(report, job)
    assert.equal(
      sent.length,
      1,
      `Duplicate notice after permission recovery: ${code}`
    )
    // A healthy thread is the common destination, so it must ping staff too.
    await createDiscordRelay(client, ctx).failed(report, { ...job, id: 2 })
    assert.equal(sent[1].channelId, 'fake-thread')
    assert.deepEqual(sent[1].allowedMentions, {
      parse: [],
      roles: ['fake-staff'],
      users: [],
    })
  }
})

test('an unavailable Discord thread does not block polling other reports', async (t) => {
  for (const [code, size] of [10003, 50001, 50013].flatMap((code) =>
    [2, 100].map((size) => [code, size])
  )) {
    const env = setup(t)
    const other = env.reports.create({
      guildId: 'scratch-guild',
      reporterId: 'another-user',
      category: 'bug',
      fields,
      now: 0,
    })
    env.reports.attachThread(other.id, 'other-thread', 'other-control')
    env.reports.finish(other.id, 'another-user')
    for (const id of [env.report.id, other.id])
      env.reports.requestPublish(id, {
        staff: true,
        guildId: 'scratch-guild',
      })
    const bridge = env.bridge()
    await bridge.runJobs()
    env.store.setCursor('github:issues', '2026-11-02T11:59:00.000Z')
    env.issues[1].updated_at = '2026-11-02T12:05:00Z'
    for (let number = 3; number <= size; number += 1)
      env.issues.push({ number, updated_at: '2026-11-02T12:10:00Z' })
    env.github.request = async (method, path, body, options) => {
      if (options?.etag === 'unchanged') return { status: 304 }
      const since = new URL(`https://api.example.test${path}`).searchParams.get(
        'since'
      )
      return {
        status: 200,
        etag: 'unchanged',
        data: env.issues.filter(
          (issue) => Date.parse(issue.updated_at) > Date.parse(since)
        ),
      }
    }
    const comment = {
      id: 123,
      body: 'Recovered reply',
      user: { type: 'User', login: 'reporter' },
      created_at: '2026-11-02T12:00:01Z',
    }
    env.github.list = async (path) =>
      path.includes('/issues/1/comments') ? [comment] : []
    let inaccessible = true
    const states = []
    env.relay.issueState = async (report, issue) => {
      if (report.id === env.report.id && inaccessible)
        throw Object.assign(new Error('Thread unavailable'), { code })
      states.push([report.id, issue.state])
    }
    env.issues[1].state = 'closed'
    await bridge.poll()
    assert.deepEqual(states, [[other.id, 'closed']])
    if (code === 10003) {
      assert.ok(env.store.getCursor('discord:deleted-thread:fake-thread'))
      if (size === 100)
        assert.ok(
          env.store.getCursor('github:issues').cursor > env.issues[0].updated_at
        )
      continue
    }
    assert.equal(env.store.getCursor('github:issues').etag, null)
    await env.bridge().poll()
    inaccessible = false
    await env.bridge().poll()
    assert.equal(states.filter(([id]) => id === env.report.id).length, 1)
    assert.deepEqual(
      env.relayed.filter(([kind]) => kind === 'comment'),
      [['comment', 123]]
    )
    await env.bridge().poll()
    assert.equal(env.relayed.filter(([kind]) => kind === 'comment').length, 1)
  }
})

test('a changed repository stops the bridge reusing stored issue numbers', async (t) => {
  const env = setup(t)
  env.reports.requestPublish(env.report.id, {
    staff: true,
    guildId: 'scratch-guild',
  })
  await env.bridge().runJobs()
  assert.equal(env.issues.length, 1)
  const jobId = env.store.enqueue(
    'comment',
    {
      reportId: env.report.id,
      messageId: 10,
      author: 'reporter',
      body: 'Queued reply',
    },
    { dedupeKey: 'queued-reply', now: 0 }
  )
  const before = env.requests.length

  // Same /data, different GITHUB_REPOSITORY: issue 1 here is a different issue.
  env.github.root = '/repos/Example/production'
  const warnings = []
  const moved = createBridge({
    store: env.store,
    github: env.github,
    relay: env.relay,
    logger: { debug() {}, warn: (message) => warnings.push(message) },
  })
  await moved.poll()
  await moved.runJobs()
  await moved.publish(env.report.id)
  await moved.relayReply({ reportId: env.report.id, messageId: 9, body: 'x' })

  assert.equal(
    env.requests.length,
    before,
    'the bridge must not touch the new repository with stored mappings'
  )
  assert.equal(warnings.length, 1)
  assert.equal(
    env.store.db.prepare('SELECT status FROM jobs WHERE id = ?').get(jobId)
      .status,
    'pending'
  )
  env.github.root = '/repos/example/SCRATCH'
  await moved.runJobs()
  assert.equal(env.comments.length, 1)
  assert.equal(
    env.store.db.prepare('SELECT status FROM jobs WHERE id = ?').get(jobId)
      .status,
    'completed'
  )
})

test('unbound GitHub history is not silently assigned to a configured repository', async (t) => {
  for (const history of ['issue', 'attempt', 'sync', 'cursor']) {
    const env = setup(t)
    if (history === 'issue')
      env.store.db
        .prepare(
          "UPDATE reports SET state = 'published', issue_number = 7 WHERE id = ?"
        )
        .run(env.report.id)
    else if (history === 'attempt') {
      env.reports.requestPublish(env.report.id, {
        staff: true,
        guildId: 'scratch-guild',
      })
      env.store.claimBatch({ now: Date.now() + 60000 })
    } else if (history === 'sync')
      env.store.db
        .prepare('INSERT INTO sync VALUES (?, ?, ?, ?, ?)')
        .run('discord-github', '1', env.report.id, '7', 0)
    else env.store.setCursor('github:issues', '2026-11-02T00:00:00Z')
    const bridge = env.bridge()
    await bridge.poll()
    await bridge.runJobs()
    await bridge.publish(env.report.id)
    await bridge.relayReply({
      reportId: env.report.id,
      messageId: 9,
      body: 'A reply',
    })
    assert.equal(env.requests.length, 0, history)
    assert.equal(env.store.getCursor('github:repository'), undefined)
  }
})
