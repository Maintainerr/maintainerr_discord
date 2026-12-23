import test from 'node:test'
import assert from 'node:assert/strict'
import { readConfig } from '../src/config.js'
import { isDigits } from '../src/lib/http.js'

test('only the Discord token is required and logging defaults to debug', () => {
  const { config, errors } = readConfig({ DISCORD_TOKEN: 'fake-token' })
  assert.deepEqual(errors, [])
  assert.equal(config.discordToken, 'fake-token')
  assert.equal(config.discordGuildId, null)
  assert.equal(config.logLevel, 'debug')
  for (const key of [
    'featureReports',
    'featureSupport',
    'featureSmartDecoder',
    'featureScreenshots',
  ])
    assert.equal(config[key], false)
})

test('configuration reports all errors without echoing invalid values', () => {
  const invalid = {
    DISCORD_TOKEN: ' ',
    DISCORD_GUILD_ID: 'invalid-guild',
    LOG_LEVEL: 'invalid-level',
    GITHUB_REPOSITORY: 'invalid-repository',
    DOCS_REPOSITORY: 'invalid-docs',
    GITHUB_APP_ID: 'invalid-app',
    GITHUB_INSTALLATION_ID: 'invalid-installation',
    LLM_BASE_URL: 'invalid-llm',
    DOCS_ORIGIN: 'invalid-origin',
  }
  const { errors } = readConfig({
    ...invalid,
    GITHUB_PRIVATE_KEY: 'fake-key',
    LLM_MODEL: 'fake-model',
  })

  assert.equal(errors.length, Object.keys(invalid).length)
  for (const variable of Object.keys(invalid)) {
    assert.ok(errors.some((error) => error.startsWith(variable)))
  }
  assert.ok(!errors.join('\n').includes('invalid-'))
})

test('optional configuration accepts valid IDs and documented log levels', () => {
  for (const id of ['12345678901234567', '12345678901234567890']) {
    for (const level of ['debug', 'info', 'warn', 'error', 'silent']) {
      const { config, errors } = readConfig({
        DISCORD_TOKEN: ' fake-token ',
        DISCORD_GUILD_ID: ` ${id} `,
        LOG_LEVEL: level,
      })
      assert.deepEqual(errors, [])
      assert.equal(config.discordToken, 'fake-token')
      assert.equal(config.discordGuildId, id)
      assert.equal(config.logLevel, level)
    }
  }

  assert.deepEqual(
    readConfig({
      DISCORD_TOKEN: 'fake-token',
      DISCORD_GUILD_ID: ' ',
      LOG_LEVEL: '',
    }),
    readConfig({ DISCORD_TOKEN: 'fake-token' })
  )
  for (const id of [
    '1234567890123456',
    '123456789012345678901',
    'guild-name',
    '+12345678901234567',
    '-12345678901234567',
    '123456789 12345678',
    '1234567890123456.7',
    '\u0661'.repeat(17),
  ]) {
    // One variable for each place that checks a Discord ID.
    for (const variable of [
      'DISCORD_GUILD_ID',
      'DISCORD_FORUM_CHANNEL_ID',
      'DISCORD_WELCOME_ROLE_ID',
      'DISCORD_SUPPORT_CHANNEL_IDS',
    ]) {
      const { errors } = readConfig({
        DISCORD_TOKEN: 'fake-token',
        [variable]: id,
      })
      assert.equal(errors.length, 1, `${variable} ${id}`)
    }
  }
  // Numbers are one or more ASCII digits: no sign, space, decimal point or
  // exponent.
  assert.equal(isDigits(''), false)
  for (const value of ['+1', '-1', '1 2', '1.5', '1e3', '\u0661']) {
    const { errors } = readConfig({
      DISCORD_TOKEN: 'fake-token',
      GITHUB_APP_ID: value,
      GITHUB_INSTALLATION_ID: '1',
      GITHUB_PRIVATE_KEY: 'fake-key',
      LLM_DAILY_LIMIT: value,
    })
    assert.equal(errors.length, 2, value)
  }
})

test('reports cannot be enabled without naming the target repository', () => {
  const base = {
    DISCORD_TOKEN: 'fake-token',
    FEATURE_REPORTS: 'true',
    DISCORD_FORUM_CHANNEL_ID: '123456789012345678',
    DISCORD_LAUNCHER_CHANNEL_ID: '123456789012345679',
    DISCORD_STAFF_ROLE_ID: '123456789012345670',
  }
  // No default target: enabling reports with no repository must not silently
  // fall back to the production tracker.
  const missing = readConfig(base)
  assert.equal(missing.config.githubRepository, '')
  assert.ok(missing.errors.some((error) => error.includes('GITHUB_REPOSITORY')))

  const scratch = readConfig({ ...base, GITHUB_REPOSITORY: 'someone/scratch' })
  assert.equal(scratch.config.githubRepository, 'someone/scratch')
  assert.ok(
    !scratch.errors.some((error) => error.includes('GITHUB_REPOSITORY'))
  )
})

test('support channels are a comma-separated list of Discord IDs', () => {
  const { config, errors } = readConfig({
    DISCORD_TOKEN: 'fake-token',
    DISCORD_SUPPORT_CHANNEL_IDS: '123456789012345678, 223456789012345678',
  })
  assert.deepEqual(config.supportChannelIds, [
    '123456789012345678',
    '223456789012345678',
  ])
  assert.deepEqual(errors, [])
  assert.ok(
    readConfig({
      DISCORD_TOKEN: 'fake-token',
      DISCORD_SUPPORT_CHANNEL_IDS: '123456789012345678,support',
    }).errors.some((error) => error.includes('DISCORD_SUPPORT_CHANNEL_IDS'))
  )
})

test('welcome cannot be enabled without its channel', () => {
  const base = { DISCORD_TOKEN: 'fake-token', FEATURE_WELCOME: 'true' }
  assert.ok(
    readConfig(base).errors.some((error) =>
      error.includes('DISCORD_WELCOME_CHANNEL_ID')
    )
  )
  assert.deepEqual(
    readConfig({ ...base, DISCORD_WELCOME_CHANNEL_ID: '123456789012345678' })
      .errors,
    []
  )
  for (const [env, rejected] of [
    [{ DISCORD_WELCOME_ROLE_ID: '223456789012345678' }, false],
    [{ DISCORD_WELCOME_ROLE_ID: 'everyone' }, true],
    [
      {
        DISCORD_WELCOME_ROLE_ID: '223456789012345678',
        DISCORD_STAFF_ROLE_ID: '223456789012345678',
      },
      true,
    ],
  ])
    assert.equal(
      readConfig({ DISCORD_TOKEN: 'fake-token', ...env }).errors.some((error) =>
        error.includes('DISCORD_WELCOME_ROLE_ID')
      ),
      rejected
    )
  assert.ok(
    readConfig({
      DISCORD_TOKEN: 'fake-token',
      DISCORD_SUPPORT_ROLE_ID: 'helpers',
    }).errors.some((error) => error.includes('DISCORD_SUPPORT_ROLE_ID'))
  )
})
