import test from 'node:test'
import assert from 'node:assert/strict'
import { parse } from 'dotenv'
import { parse as parseYaml } from 'yaml'
import { redactSecrets, redactObject } from '../src/lib/redaction.js'

const envSecrets = {
  PLEX_TOKEN: 'fakePlex111',
  JELLYFIN_API_KEY: 'fakeJf222',
  EMBY_API_KEY: 'fakeEmby333',
  RADARR_API_KEY: 'fakeRadarr333',
  SONARR_APIKEY: 'fakeSonarr444',
  TAUTULLI_APIKEY: 'fakeTaut555',
  OVERSEERR_API_KEY: 'fakeSeerr666',
  SEERR_API_KEY: 'fakeSeerr777',
  QBITTORRENT_PASSWORD: 'fakeQbit888',
}

test('a complete env paste redacts prefixed credentials and preserves non-secret settings', () => {
  const input = [
    '# diagnostic configuration',
    'PORT=1234',
    ...Object.entries(envSecrets).map(([key, value]) => `${key}=${value}`),
    'FEATURE_REPORTS=true',
  ].join('\n')
  const output = redactSecrets(input)
  for (const [key, value] of Object.entries(envSecrets)) {
    assert.ok(!output.includes(value), `${key} leaked`)
    assert.ok(output.includes(`${key}=[redacted]`), `${key} label was lost`)
  }
  assert.ok(output.startsWith('# diagnostic configuration\nPORT=1234\n'))
  assert.ok(output.endsWith('\nFEATURE_REPORTS=true'))
})

test('bare secrets, prefixed secrets, compose assignments and Token authorization are redacted', () => {
  const cases = [
    'token=fakeToken123',
    '"token": "fakeToken123"',
    'secret=fakeToken123',
    'client_secret: fakeToken123',
    'Authorization: Token fakeToken123',
    'Authorization: Bearer fakeToken123',
    'Authorization: Basic fakeToken123',
    'HTTP_AUTHORIZATION: Token fakeToken123',
    'MY-SERVICE-AUTHORIZATION=Bearer fakeToken123',
    'MY-SERVICE-API-KEY=fakeToken123',
    'radarr_api_key: "fakeToken123"',
    '- SONARR_APIKEY=fakeToken123',
    'GITHUB_PRIVATE_KEY="fakeToken123"',
    'MY_SERVICE_CLIENT_SECRET=fakeToken123',
  ]
  for (const assignment of cases) {
    const output = redactSecrets(`before ${assignment} after`)
    assert.ok(!output.includes('fakeToken123'), assignment)
    assert.ok(output.startsWith('before '), assignment)
    assert.ok(output.endsWith(' after'), assignment)
  }
})

test('environment values redact completely while log context and URL parameters survive', () => {
  for (const secret of [
    'fakeStart;fakeRemainder',
    'fakeOne,fakeTwo',
    'fake one two',
    'fakeOne&fakeRemainder',
    'fakeOne\"fakeTwo\'fakeThree<>}]',
  ]) {
    assert.equal(
      parse(`QBITTORRENT_PASSWORD=${secret}`).QBITTORRENT_PASSWORD,
      secret
    )
    for (const [prefix, separator] of [
      ['', '='],
      ['export ', '='],
      ['  - ', '='],
      ['  ', ': '],
    ]) {
      const output = redactSecrets(
        `before\n${prefix}QBITTORRENT_PASSWORD${separator}${secret}\nafter`
      )
      assert.equal(
        output,
        `before\n${prefix}QBITTORRENT_PASSWORD${separator}[redacted]\nafter`
      )
      assert.equal(redactSecrets(output), output)
    }
  }
  assert.equal(
    redactSecrets('https://plex.local/l?X-Plex-Token=fakeTok,tail;rest&page=2'),
    'https://plex.local/l?X-Plex-Token=[redacted]&page=2'
  )
  assert.equal(
    redactSecrets('log api_key=fakeToken, status=ok'),
    'log api_key=[redacted], status=ok'
  )
  assert.equal(
    redactSecrets('I set PASSWORD=fakeStart;fakeRemainder in my env'),
    'I set PASSWORD=[redacted] in my env'
  )
  assert.equal(
    redactSecrets('API_KEY=`fakeStart\nfakeEnd`\nPORT=1234'),
    'API_KEY=`[redacted]`\nPORT=1234'
  )
})

test('structured and repeatedly escaped JSON use the same prefixed-key policy', () => {
  const input = {
    ...envSecrets,
    nested: { client_secret: 'nestedFakeSecret', token: 'nestedFakeToken' },
    PORT: 1234,
  }
  const clean = redactObject(input)
  for (const key of Object.keys(envSecrets))
    assert.equal(clean[key], '[redacted]')
  assert.equal(clean.PORT, 1234)
  let encoded = JSON.stringify(input)
  for (let depth = 0; depth < 3; depth += 1) {
    assert.doesNotMatch(
      redactSecrets(encoded),
      /fakePlex111|fakeJf222|nestedFakeSecret|nestedFakeToken/
    )
    encoded = JSON.stringify(encoded)
  }
})

test('quoted env values redact escaped quotes and multiline private keys', () => {
  const input =
    'before QBITTORRENT_PASSWORD="fakeStart\\"fakeEnd" after\nGITHUB_PRIVATE_KEY="fakeKeyStart\nfakeKeyEnd"'
  const output = redactSecrets(input)
  assert.doesNotMatch(output, /fakeStart|fakeEnd|fakeKeyStart|fakeKeyEnd/)
  assert.ok(output.startsWith('before QBITTORRENT_PASSWORD="[redacted]" after'))
  // YAML: a doubled quote escapes a quote, and block scalars span lines.
  const compose = redactSecrets(
    [
      "  QBITTORRENT_PASSWORD: 'fakeStart''fakeRemainder'",
      '  PLEX_TOKEN: |-',
      '    fakeBlockOne',
      '',
      '    fakeBlockTwo',
      '  - SONARR_API_KEY: >',
      '      fakeFolded',
      '  TZ: Europe/Stockholm',
    ].join('\n')
  )
  assert.doesNotMatch(compose, /fake/)
  assert.match(compose, /TZ: Europe\/Stockholm$/)
  for (const quote of ['', "'", '"']) {
    for (const style of ['|', '|-', '|+2', '>', '>-', '>2-']) {
      const input = [
        'environment:',
        `  ${quote}QBITTORRENT_PASSWORD${quote}: ${style} # credential`,
        '    fakeBlockOne',
        '',
        '    fakeBlockTwo',
        '  TZ: Europe/Stockholm',
      ].join('\n')
      assert.match(parseYaml(input).environment.QBITTORRENT_PASSWORD, /fake/)
      const clean = redactSecrets(input)
      assert.doesNotMatch(clean, /fake/, input)
      assert.ok(clean.includes(`${quote}QBITTORRENT_PASSWORD${quote}:`))
      assert.ok(clean.endsWith('  TZ: Europe/Stockholm'))
      assert.equal(redactSecrets(clean), clean)
    }
  }
})

test('standalone and incomplete PEM private keys are removed before egress', () => {
  const complete =
    'before -----BEGIN PRIVATE KEY-----\nfakePrivateBytes\n-----END PRIVATE KEY----- after'
  assert.equal(redactSecrets(complete), 'before [redacted private key] after')
  assert.equal(
    redactSecrets('before -----BEGIN RSA PRIVATE KEY-----\nfakePrivateBytes'),
    'before [redacted private key]'
  )
})

test('service identifiers survive while login names and credential pairs are redacted', () => {
  const identifiers = {
    plex_username: 'daniel',
    github_username: 'triage-helper',
  }
  assert.deepEqual(redactObject(identifiers), identifiers)
  assert.equal(
    redactSecrets(JSON.stringify(identifiers)),
    JSON.stringify(identifiers)
  )
  assert.equal(
    redactSecrets('plex_username=daniel\ngithub_username=triage-helper'),
    'plex_username=daniel\ngithub_username=triage-helper'
  )
  const cases = [
    'qbittorrent_username=fakeLogin',
    'username=fakeLogin&password=fakePassword',
    'plex_username=fakeLogin&password=fakePassword',
    'plex_username=fakeLogin\nplex_password=fakePassword',
    'github-password: fakePassword\ngithub-username: fakeLogin',
    'https://fakeLogin:fakePassword@example.test',
    JSON.stringify({ username: 'fakeLogin', password: 'fakePassword' }),
    JSON.stringify({
      plex_username: 'fakeLogin',
      plex_password: 'fakePassword',
    }),
    JSON.stringify({ github_username: 'fakeLogin', password: 'fakePassword' }),
    JSON.stringify({ qbittorrent_username: 'fakeLogin' }),
    'log: \\"plex_username\\": \\"fakeLogin\\", \\"plex_password\\": \\"fakePassword\\"',
  ]
  for (const input of cases)
    assert.doesNotMatch(redactSecrets(input), /fakeLogin|fakePassword/, input)
})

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
