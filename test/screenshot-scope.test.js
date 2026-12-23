import test from 'node:test'
import assert from 'node:assert/strict'
import { ChannelType, MessageFlags } from 'discord.js'
import { allowsScreenshot } from '../src/capabilities/testmedia/scope.js'
import testmedia from '../src/capabilities/testmedia/index.js'
import support from '../src/capabilities/support/index.js'
import { openDatabase } from '../src/db.js'
import { payload, section, rule } from './helpers.js'

function capture(register, ctx) {
  const handlers = {}
  register(
    { user: { id: 'bot' }, on: (event, fn) => (handlers[event] = fn) },
    ctx
  )
  return handlers.messageCreate
}

test('screenshots require a DM, configured support channel or explicit bot mention', () => {
  const config = { featureScreenshots: true, supportChannelIds: ['support'] }
  const base = {
    author: { bot: false },
    guildId: 'guild',
    channelId: 'general',
    mentions: { users: new Set() },
  }
  assert.equal(allowsScreenshot(base, config, 'bot'), false)
  assert.equal(
    allowsScreenshot({ ...base, content: 'Test Media meme' }, config, 'bot'),
    false
  )
  assert.equal(
    allowsScreenshot(
      { ...base, mentions: { everyone: true, users: new Set() } },
      config,
      'bot'
    ),
    false
  )
  assert.equal(
    allowsScreenshot(
      { ...base, mentions: { users: new Set(['other-user']) } },
      config,
      'bot'
    ),
    false
  )
  assert.equal(
    allowsScreenshot({ ...base, guildId: null }, config, 'bot'),
    true
  )
  assert.equal(
    allowsScreenshot({ ...base, channelId: 'support' }, config, 'bot'),
    true
  )
  assert.equal(
    allowsScreenshot(
      { ...base, channelId: 'post', channel: { parentId: 'support' } },
      config,
      'bot'
    ),
    true
  )
  assert.equal(
    allowsScreenshot(
      { ...base, mentions: { users: new Set(['bot']) } },
      config,
      'bot'
    ),
    true
  )
  assert.equal(
    allowsScreenshot(
      { ...base, guildId: null },
      { ...config, featureScreenshots: false },
      'bot'
    ),
    false
  )
})

test('channel pastes are decoded only in support channels and their forum posts', async () => {
  const content = JSON.stringify(
    payload([section([rule()])], { title: 'The Lantern Orchard' })
  )
  const onMessage = capture(testmedia.register, {
    config: {
      featureSmartDecoder: true,
      featureScreenshots: false,
      supportChannelIds: ['support'],
    },
    logger: { debug() {} },
    docs: { ruleLink() {} },
  })
  const sent = []
  const paste = (channelId, parentId, thread) => ({
    content,
    channelId,
    author: { bot: false },
    channel: {
      type: thread ? ChannelType.PublicThread : ChannelType.GuildText,
      parentId,
      isThread: () => thread,
      send: async () => sent.push(channelId),
    },
    startThread: async () => ({ send: async () => sent.push(channelId) }),
  })
  await onMessage(paste('general', null, false))
  assert.deepEqual(sent, [], 'a paste outside support channels was decoded')
  await onMessage(paste('post', 'support', true))
  assert.ok(
    sent.includes('post'),
    'a paste in a support forum post was ignored'
  )
})

test('support answers each forum post once, using its title, and leaves pastes to the decoder', async (t) => {
  const store = openDatabase(':memory:')
  t.after(() => store.close())
  const asked = []
  const config = {
    featureScreenshots: false,
    featureSmartDecoder: true,
    supportChannelIds: ['support'],
    attachmentMaxBytes: 1048576,
  }
  let downloads = 0
  t.mock.method(globalThis, 'fetch', async () => {
    downloads += 1
    return new Response(paste)
  })
  const onMessage = capture(support.register, {
    config,
    store,
    logger: { debug() {} },
    answer: async (question) => {
      asked.push(question)
      return 'An answer.'
    },
  })
  const answered = []
  // A separate author per message, so the per-user cooldown cannot hide a reply.
  const message = (id, channelId, parentId, author, content, name) => ({
    id,
    channelId,
    channel: { parentId, name },
    content,
    author: { id: author, bot: false, tag: author },
    attachments: [],
    reply: async (payload) => answered.push({ id, payload }),
  })
  const paste = JSON.stringify(payload([section([rule()])]))
  await onMessage(
    message(
      'post',
      'post',
      'support',
      'first',
      'help',
      'Why is my collection empty?'
    )
  )
  await onMessage(message('reply', 'post', 'support', 'second', 'More detail.'))
  await onMessage(
    message('elsewhere', 'elsewhere', 'other', 'third', 'A question?')
  )
  await onMessage(message('direct', 'support', null, 'fourth', 'A question?'))
  await onMessage(
    message(
      'pasted',
      'pasted',
      'support',
      'fifth',
      `My result:\n\n${paste}`,
      'Rule help'
    )
  )
  assert.deepEqual(
    answered.map((entry) => entry.id),
    ['post', 'direct']
  )
  assert.equal(asked[0], 'Why is my collection empty?\nhelp')
  assert.equal(answered[0].payload.flags, MessageFlags.SuppressEmbeds)
  assert.match(answered[0].payload.content, /Tip: paste your Test Media output/)
  // Without the decoder, a pasted result would not be explained.
  config.featureSmartDecoder = false
  await onMessage(
    message('later', 'later', 'support', 'sixth', 'More help?', 'Question')
  )
  assert.doesNotMatch(answered.at(-1).payload.content, /Tip:/)
  // So a post holding one is answered like any other, and the file Discord
  // makes of a long result is not downloaded.
  await onMessage({
    ...message('unread', 'unread', 'support', 'seventh', '', 'Rule help'),
    attachments: [
      {
        name: 'message.txt',
        contentType: 'text/plain; charset=utf-8',
        size: paste.length,
        url: 'https://cdn.discordapp.com/attachments/1/2/message.txt',
      },
    ],
  })
  assert.deepEqual(
    answered.map((entry) => entry.id),
    ['post', 'direct', 'later', 'unread']
  )
  assert.equal(asked.at(-1), 'Rule help')
  assert.equal(downloads, 0)
  assert.doesNotMatch(answered.at(-1).payload.content, /Tip:/)
})

test('a screenshot in a support post is decoded only when it holds a Test Media result', async (t) => {
  t.mock.timers.enable({ apis: ['Date'] })
  const store = openDatabase(':memory:')
  t.after(() => store.close())
  const config = {
    featureScreenshots: true,
    supportChannelIds: ['support'],
    attachmentMaxBytes: 1048576,
  }
  const ctx = {
    config,
    store,
    logger: { debug() {} },
    docs: { ruleLink() {} },
    answer: async () => 'An answer.',
  }
  const listeners = [testmedia, support].map((capability) =>
    capture(capability.register, ctx)
  )
  let used
  // A PNG signature is all the download checks.
  t.mock.method(globalThis, 'fetch', async () => {
    used.downloads += 1
    return new Response(Buffer.from([137, 80, 78, 71, 13, 10, 26, 10]))
  })
  // Each post has its own author, so the cooldown cannot hide an answer.
  const post = async (
    id,
    {
      extracted,
      mentions = [],
      content = 'Sonarr says the root folder is missing, see screenshot.',
    } = {}
  ) => {
    used = { downloads: 0, calls: 0 }
    ctx.provider = extracted && {
      vision: true,
      complete: async () => {
        used.calls += 1
        return extracted
      },
    }
    const replies = []
    const sent = []
    const message = {
      id,
      channelId: id,
      guildId: 'guild',
      content,
      author: { id, bot: false, tag: id },
      channel: {
        parentId: 'support',
        name: 'Root folder error',
        type: ChannelType.PublicThread,
        isThread: () => true,
        send: async (body) => sent.push(body),
      },
      mentions: { users: new Set(mentions) },
      attachments: [
        {
          name: 'error.png',
          contentType: 'image/png',
          size: 8,
          url: 'https://cdn.discordapp.com/attachments/1/2/error.png',
        },
      ],
      reply: async (body) => replies.push(body.content),
    }
    await Promise.all(listeners.map((onMessage) => onMessage(message)))
    return {
      replies,
      decoded: sent.some((body) => body.embeds?.length > 0),
      ...used,
    }
  }
  const result = JSON.stringify(
    payload([section([rule()])], { title: 'The Lantern Orchard' })
  )
  const other = 'A Sonarr error dialog.'
  const unread = { replies: ['An answer.'], decoded: false }
  // Both listeners share one download and one model call per image.
  const readOnce = { downloads: 1, calls: 1 }
  assert.deepEqual(await post('no-model'), {
    ...unread,
    downloads: 0,
    calls: 0,
  })
  assert.deepEqual(await post('other', { extracted: other }), {
    ...unread,
    ...readOnce,
  })
  assert.deepEqual(await post('result', { extracted: result }), {
    replies: [],
    decoded: true,
    ...readOnce,
  })
  // A mention is still told why, and support leaves it to the decoder.
  assert.deepEqual(
    await post('mention', { extracted: other, mentions: ['bot'] }),
    {
      replies: [
        'I could not extract a complete Test Media result. Please paste the copied text instead.',
      ],
      decoded: false,
      ...readOnce,
    }
  )
  // A result pasted as text is decoded from the text; nobody reads the image.
  config.featureSmartDecoder = true
  assert.deepEqual(
    await post('pasted', {
      extracted: other,
      content: `My result:\n${result}`,
    }),
    { replies: [], decoded: true, downloads: 0, calls: 0 }
  )
})

test('This Did Not Help pings the support role once per answer, only in support channels, and retries a failed ping', async (t) => {
  const store = openDatabase(':memory:')
  t.after(() => store.close())
  const handlers = {}
  support.register(
    { user: { id: 'bot' }, on: (event, fn) => (handlers[event] = fn) },
    {
      config: {
        featureReports: true,
        supportRoleId: 'helpers',
        supportChannelIds: ['support'],
      },
      store,
      logger: { debug() {}, warn() {} },
    }
  )
  const pings = []
  const replies = []
  let unreachable = true
  const click = (user, answer, channelId, parentId) =>
    handlers.interactionCreate({
      isButton: () => true,
      customId: 'support:unhelpful',
      user: { id: user, tag: user },
      guildId: 'guild',
      channelId,
      channel: {
        parentId,
        isThread: () => Boolean(parentId),
        parent: { name: 'support' },
        name: channelId,
        send: async (message) => {
          if (unreachable) {
            unreachable = false
            throw Object.assign(new Error('Missing Access'), { code: 50001 })
          }
          pings.push(message)
        },
      },
      message: { id: answer },
      deferReply: async () => {},
      editReply: async (message) => replies.push(message),
    })
  // The first ping fails, so nobody is told a maintainer was notified, and the
  // next click on the same answer tries again.
  await click('first', 'answer', 'post', 'support')
  await click('second', 'answer', 'post', 'support')
  await click('third', 'answer', 'post', 'support')
  await click('fourth', 'other-answer', 'general', null)
  assert.equal(pings.length, 1)
  assert.deepEqual(
    replies.map((reply) => reply.content.includes('has been notified')),
    [false, true, true, false]
  )
  assert.match(pings[0].content, /^<@&helpers>/)
  assert.deepEqual(pings[0].allowedMentions, {
    parse: [],
    roles: ['helpers'],
    users: [],
  })
  for (const reply of replies)
    assert.equal(
      reply.components[0].toJSON().components[0].custom_id,
      'report:bug'
    )
})

test('support answers a message once and a member at most every 30 seconds, and prunes expired reservations', async (t) => {
  t.mock.timers.enable({ apis: ['Date'] })
  const store = openDatabase(':memory:')
  t.after(() => store.close())
  const onMessage = capture(support.register, {
    config: { supportChannelIds: ['support'] },
    store,
    logger: { debug() {} },
    answer: async () => 'An answer.',
  })
  const answered = []
  // A resumed gateway session can deliver a message id again.
  const ask = (id, author) =>
    onMessage({
      id,
      channelId: 'support',
      channel: { parentId: null },
      content: 'Why is my collection empty?',
      author: { id: author, bot: false, tag: author },
      attachments: [],
      reply: async () => answered.push(id),
    })
  const rows = () =>
    store.db
      .prepare('SELECT key FROM poll_cursor ORDER BY key')
      .all()
      .map((row) => row.key)
  // A This Did Not Help ping is kept for as long as its button exists.
  store.setCursor('support:escalated:answer', '')
  await ask('first', 'ann')
  // The cooldown ends at 30 seconds; a replayed message is still not answered.
  t.mock.timers.setTime(29999)
  await ask('second', 'ann')
  assert.deepEqual(answered, ['first'])
  t.mock.timers.setTime(30000)
  await ask('first', 'ann')
  await ask('second', 'ann')
  assert.deepEqual(answered, ['first', 'second'])
  assert.deepEqual(rows(), [
    'support:escalated:answer',
    'support:question:first',
    'support:question:second',
    'support:user:ann',
  ])
  // Once her cooldown has passed, the next question removes her user row.
  t.mock.timers.setTime(60001)
  await ask('third', 'ben')
  assert.deepEqual(rows(), [
    'support:escalated:answer',
    'support:question:first',
    'support:question:second',
    'support:question:third',
    'support:user:ben',
  ])
  // A day on, the first question's row goes too, and a message answered less
  // than a day ago is still not answered twice.
  t.mock.timers.setTime(24 * 60 * 60 * 1000 + 15000)
  await ask('fourth', 'cal')
  assert.deepEqual(rows(), [
    'support:escalated:answer',
    'support:question:fourth',
    'support:question:second',
    'support:question:third',
    'support:user:cal',
  ])
  await ask('second', 'ann')
  assert.deepEqual(answered, ['first', 'second', 'third', 'fourth'])
})
