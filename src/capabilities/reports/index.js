import { createReportDiscord } from './discord.js'
import { createDiscordRelay } from '../../github/discord-relay.js'
import { createBridge } from '../../github/bridge.js'
import { createGitHub } from '../../github/client.js'
import { describeError } from '../../lib/logging.js'

export default {
  name: 'reports',
  enabled: (config) => config.featureReports,
  commands: [],
  register(client, ctx) {
    ctx.relay = createDiscordRelay(client, ctx)
    ctx.reports = createReportDiscord(client, ctx)
    client.on('interactionCreate', (interaction) =>
      ctx.reports.interaction(interaction)
    )
    client.on('messageCreate', (message) => ctx.reports.message(message))
    client.once('clientReady', async () => {
      try {
        await ctx.reports.ready()
      } catch (err) {
        ctx.logger.warn(
          'Report setup failed. Check the forum, launcher, and bot permissions.'
        )
        ctx.logger.debug(describeError(err))
        // No GitHub sync: its failure notices fall back to the launcher, and
        // only ready() checks that the launcher is in the forum's server.
        return
      }
      if (!ctx.config.githubEnabled) {
        ctx.logger.debug(
          'GitHub publishing is disabled. Reports stay in Discord.'
        )
        return
      }
      try {
        const bridge = createBridge({
          ...ctx,
          github: createGitHub(ctx.config),
        })
        ctx.cleanup.push(() => bridge.stop())
        bridge.start()
      } catch (err) {
        ctx.logger.warn(
          'GitHub sync could not start. Check GITHUB_PRIVATE_KEY.'
        )
        ctx.logger.debug(describeError(err))
      }
    })
  },
}
