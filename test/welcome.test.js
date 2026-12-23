import test from 'node:test'
import assert from 'node:assert/strict'
import { Client, GatewayIntentBits, Partials, Status } from 'discord.js'
import { gatewayIntents } from '../src/capabilities/index.js'
import welcome, { GUIDE_URL } from '../src/capabilities/welcome/index.js'

test('the privileged member intent is requested only while welcome is on', () => {
  const members = GatewayIntentBits.GuildMembers
  assert.ok(!gatewayIntents({ featureWelcome: false }).includes(members))
  assert.ok(gatewayIntents({ featureWelcome: true }).includes(members))
})

test('a new member is greeted once, and only they are mentioned', async () => {
  const handlers = {}
  const sent = []
  const client = {
    on: (event, fn) => (handlers[event] = fn),
    channels: {
      fetch: async () => ({
        guildId: 'guild',
        send: async (message) => sent.push(message),
      }),
    },
  }
  const logger = { debug() {}, warn() {} }
  welcome.register(client, {
    config: {
      featureSupport: true,
      featureSmartDecoder: true,
      welcomeChannelId: 'welcome',
      supportChannelIds: ['support', 'rule-help'],
    },
    logger,
  })
  const member = (id, guild, bot = false) => ({
    id,
    user: { bot, tag: id },
    guild: { id: guild, rulesChannelId: 'rules' },
  })
  await handlers.guildMemberAdd(member('newcomer', 'guild'))
  await handlers.guildMemberAdd(member('helper-bot', 'guild', true))
  await handlers.guildMemberAdd(member('stranger', 'other-guild'))
  assert.equal(sent.length, 1)
  assert.deepEqual(sent[0].allowedMentions, {
    parse: [],
    roles: [],
    users: ['newcomer'],
  })
  for (const part of [
    '<@newcomer>',
    '<#rules>',
    '<#support>',
    '<#rule-help>',
    '/ask',
    '/testmedia',
    '/help',
    GUIDE_URL,
  ])
    assert.ok(sent[0].content.includes(part), part)
  // Without support or the decoder, neither /ask nor paste decoding is offered.
  welcome.register(client, {
    config: { welcomeChannelId: 'welcome', supportChannelIds: ['support'] },
    logger,
  })
  await handlers.guildMemberAdd(member('newcomer', 'guild'))
  assert.doesNotMatch(sent[1].content, /\/ask|Paste your Test Media/)
})

test('new members get the welcome role once they have accepted the rules', async () => {
  const handlers = {}
  const granted = []
  welcome.register(
    {
      on: (event, fn) => (handlers[event] = fn),
      channels: {
        fetch: async () => ({ guildId: 'guild', send: async () => {} }),
      },
    },
    {
      config: {
        welcomeChannelId: 'welcome',
        welcomeRoleId: 'member-role',
        supportChannelIds: [],
      },
      logger: { debug() {}, warn() {} },
    }
  )
  const member = (
    id,
    { pending = false, bot = false, guild = 'guild' } = {}
  ) => ({
    id,
    pending,
    user: { bot, tag: id },
    guild: {
      id: guild,
      roles: {
        cache: new Map(
          guild === 'guild'
            ? [['member-role', { id: 'member-role', name: 'everyone' }]]
            : []
        ),
      },
    },
    roles: { add: async (role) => granted.push(`${id} ${role?.id}`) },
  })
  await handlers.guildMemberAdd(member('ready'))
  await handlers.guildMemberAdd(member('screening', { pending: true }))
  await handlers.guildMemberAdd(member('helper-bot', { bot: true }))
  await handlers.guildMemberAdd(member('stranger', { guild: 'other-guild' }))
  await handlers.guildMemberUpdate(
    member('screening', { pending: true }),
    member('screening')
  )
  // Any later update, such as after a moderator removed the role, is ignored.
  await handlers.guildMemberUpdate(member('ready'), member('ready'))
  assert.deepEqual(granted, ['ready member-role', 'screening member-role'])
})

test('members pending at startup or at a new gateway session get the welcome role once they accept the rules', async (t) => {
  // No GuildMember partial, as in src/index.js.
  const client = new Client({
    intents: gatewayIntents({ featureWelcome: true }),
    partials: [Partials.Channel, Partials.Message],
  })
  t.after(() => client.destroy())
  const warnings = []
  welcome.register(client, {
    config: { welcomeRoleId: 'member-role', supportChannelIds: [] },
    logger: { debug() {}, warn: (message) => warnings.push(message) },
  })
  const writes = []
  client.rest.put = async (route) => writes.push(route)
  const member = (id, pending) => ({
    user: { id, username: id, discriminator: '0' },
    roles: [],
    joined_at: '2026-12-01T00:00:00.000Z',
    pending,
  })
  const pending = new Set(['newcomer', 'latecomer'])
  const requests = []
  const shard = {
    id: 0,
    status: Status.Ready,
    checkReady() {},
    // Discord answers a member request with chunks; here, one.
    send({ d }) {
      requests.push(d.guild_id)
      setImmediate(() =>
        packet('GUILD_MEMBERS_CHUNK', {
          guild_id: d.guild_id,
          nonce: d.nonce,
          chunk_index: 0,
          chunk_count: 1,
          members: [...pending].map((id) => member(id, true)),
        })
      )
    },
  }
  client.ws.shards.set(0, shard)
  const packet = (type, d) => client.ws.handlePacket({ t: type, d }, shard)
  const settle = () => new Promise((resolve) => setImmediate(resolve))
  // Each session's READY lists the guilds as unavailable, then GUILD_CREATE
  // brings each back with only the bot as a member.
  const connect = async () => {
    packet('READY', {
      user: member('bot').user,
      guilds: ['guild', 'other'].map((id) => ({ id, unavailable: true })),
      application: { id: 'bot', flags: 0 },
    })
    for (const [id, roles] of [
      ['guild', [{ id: 'member-role', name: 'Member' }]],
      ['other', []],
    ])
      packet('GUILD_CREATE', {
        id,
        unavailable: false,
        roles,
        members: [member('bot', false)],
      })
    await settle()
  }
  const accept = async (id) => {
    pending.delete(id)
    packet('GUILD_MEMBER_UPDATE', { guild_id: 'guild', ...member(id, false) })
    await settle()
  }
  await connect()
  client.ws.triggerClientReady()
  await accept('newcomer')
  await connect()
  await accept('latecomer')
  assert.deepEqual(
    writes,
    ['newcomer', 'latecomer'].map(
      (id) => `/guilds/guild/members/${id}/roles/member-role`
    )
  )
  // Only the guild that holds the welcome role is loaded, once per session.
  assert.deepEqual(requests, ['guild', 'guild'])
  assert.deepEqual(warnings, [])
})

test('a failed member load warns once unless a newer load replaced it, and keeps the detail at debug', async () => {
  const handlers = {}
  const logged = []
  welcome.register(
    { on: (event, fn) => (handlers[event] = fn) },
    {
      config: { welcomeRoleId: 'member-role', supportChannelIds: [] },
      logger: {
        debug: (...args) => logged.push(['debug', ...args]),
        warn: (...args) => logged.push(['warn', ...args]),
      },
    }
  )
  const warnings = () => logged.filter(([level]) => level === 'warn')
  const loads = []
  const guild = {
    roles: { cache: new Map([['member-role', { id: 'member-role' }]]) },
    members: {
      fetch: () =>
        new Promise((resolve, reject) => loads.push({ resolve, reject })),
    },
  }
  const timeout = new Error("Members didn't arrive in time.")
  // A new session's load succeeds; the load it cut off times out afterwards.
  const cutOff = handlers.guildAvailable(guild)
  const replacement = handlers.guildAvailable(guild)
  loads[1].resolve(new Map())
  loads[0].reject(timeout)
  await Promise.all([cutOff, replacement])
  assert.deepEqual(warnings(), [])
  const latest = handlers.guildAvailable(guild)
  loads[2].reject(timeout)
  await latest
  assert.deepEqual(warnings(), [
    [
      'warn',
      'Loading members for the welcome role failed. Members who accept the rules before the next restart may not get the role.',
    ],
  ])
  const details = logged.filter(
    ([, detail]) => detail.message === timeout.message
  )
  assert.deepEqual(
    details.map(([level]) => level),
    ['debug', 'debug']
  )
})
