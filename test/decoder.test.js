import test from 'node:test'
import assert from 'node:assert/strict'
import {
  findPaste,
  handleBotCommand,
  handleChannelMessage,
  handleDM,
  isTestMediaText,
} from '../src/capabilities/testmedia/decoder.js'
import { stringify } from 'yaml'
import { payload, section, rule } from './helpers.js'

test('the same channel and DM paste produces identical breakdowns and guidance', async () => {
  const content = JSON.stringify(
    payload(
      [
        section([
          rule({
            firstValueName: 'sw_lastWatched',
            firstValue: null,
            result: false,
          }),
        ]),
      ],
      { title: 'The Lantern Orchard', result: false }
    )
  )
  const ctx = {
    config: { featureSmartDecoder: true },
    docs: { ruleLink: () => 'https://docs.example.test/rules/#last-watched' },
  }
  const capture = (messages) => async (message) =>
    messages.push(JSON.parse(JSON.stringify(message)))
  const dm = []
  await handleDM(
    { content, channel: { send: capture(dm) }, reply: capture(dm) },
    ctx
  )
  const channel = []
  let threads = 0
  assert.equal(
    await handleChannelMessage(
      {
        content,
        channel: { isThread: () => false },
        startThread: async () => {
          threads += 1
          return { send: capture(channel) }
        },
      },
      ctx
    ),
    true
  )
  assert.equal(threads, 1)
  assert.ok(dm.some((message) => message.embeds?.length))
  assert.ok(dm.some((message) => message.content?.includes('**Likely Fix**')))
  assert.deepEqual(channel, dm)
})

test('model guidance names Seerr and keeps legacy links intact', async () => {
  const sent = []
  await handleDM(
    {
      content: JSON.stringify(payload([section([rule()])])),
      channel: { send: async (message) => sent.push(message) },
      reply: async (message) => sent.push(message),
    },
    {
      config: { featureSmartDecoder: true },
      docs: {
        ruleLink: () => 'https://docs.example.test/rules/#rating',
        search: () => [],
      },
      provider: {
        complete: async () =>
          'Check the Overseerr or Jellyseerr connection: https://docs.example.test/overseerr/',
      },
    }
  )
  assert.equal(
    sent.find((message) => message.content?.startsWith('**Likely Fix**'))
      ?.content,
    '**Likely Fix**\n- Check the Seerr or Seerr connection: https://docs.example.test/overseerr/\n\n**Rule Documentation**\nhttps://docs.example.test/rules/#rating'
  )
})

test('a paste after a sentence, inside a code fence or in an attached file is still found', async (t) => {
  const paste = JSON.stringify(payload([section([rule()])]))
  assert.ok(
    isTestMediaText(`I have a rule that gives me this result:\n\n${paste}`)
  )
  // YAML has no braces, so only the fenced-block candidate can find it.
  const yamlPaste = stringify(payload([section([rule()])]))
  assert.ok(
    isTestMediaText('See below:\n```yaml\n' + yamlPaste + '```\nThanks!')
  )
  assert.ok(!isTestMediaText('Why is my collection empty?'))
  const sent = []
  await handleDM(
    {
      content: `Here is my result:\n${paste}`,
      channel: { send: async (message) => sent.push(message) },
      reply: async (message) => sent.push(message),
    },
    { config: {} }
  )
  assert.ok(
    sent.some((message) => message.embeds),
    'the paste was not decoded'
  )

  // Discord turns a long paste into message.txt and leaves the message empty.
  let downloads = 0
  t.mock.method(globalThis, 'fetch', async () => {
    downloads += 1
    return new Response(paste)
  })
  const message = {
    content: '',
    attachments: [
      {
        name: 'message.txt',
        contentType: 'text/plain; charset=utf-8',
        size: paste.length,
        url: 'https://cdn.discordapp.com/attachments/1/2/message.txt',
      },
    ],
  }
  const ctx = {
    config: { attachmentMaxBytes: 1048576 },
    logger: { debug() {} },
  }
  assert.deepEqual(
    await Promise.all([findPaste(message, ctx), findPaste(message, ctx)]),
    [paste, paste]
  )
  assert.equal(downloads, 1, 'both listeners must share one download')
})

test('routine /testmedia failures are logged at debug and the member still hears about a refused DM', async () => {
  // 50007: the member's settings refuse DMs. 10062: the interaction expired.
  const refuse = (code) => async () => {
    throw Object.assign(new Error('Discord refused the request'), { code })
  }
  for (const [stubs, causes, replies] of [
    // The deferral missed its window, so there is nothing to reply with.
    [{ deferReply: refuse(10062) }, [10062], []],
    [
      {},
      [50007],
      [
        "I couldn't send you a DM. Make sure your privacy settings allow DMs from members of this server.",
      ],
    ],
    [{ editReply: refuse(10062) }, [50007, 10062], []],
  ]) {
    const logs = []
    const sent = []
    const log = (level) => (text, cause) =>
      logs.push([level, text.startsWith('[testmedia] '), cause?.code])
    await handleBotCommand(
      {
        user: {
          tag: 'fake-member',
          createDM: async () => ({ send: refuse(50007) }),
        },
        guildId: null,
        deferReply: async () => {},
        editReply: async ({ content }) => sent.push(content),
        ...stubs,
      },
      {
        logger: { debug: log('debug'), warn: log('warn'), error: log('error') },
      }
    )
    assert.deepEqual(logs, [
      ['debug', true, undefined],
      ...causes.map((code) => ['debug', true, code]),
    ])
    assert.deepEqual(sent, replies)
  }
})
