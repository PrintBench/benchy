# Benchy

Benchy is the PrintBench Discord bot. It announces releases, posts newly opened GitHub issues and pull requests, welcomes new members, and gives moderators tools to run the Support forum, moderate members, and recognize contributors.

| Command                                       | What it does                                                                                                         |
| --------------------------------------------- | -------------------------------------------------------------------------------------------------------------------- |
| `/setup rules`                                | Opens a private Markdown preview and publishes to the configured rules channel.                                      |
| `/announce [channel] [post]`                  | Previews a Markdown announcement, or one from the community repository, privately before publishing it.              |
| [`/community`](#community-publishing)         | Manage scheduled posts and weekly GitHub digests when enabled.                                                       |
| `/info`                                       | Shares official PrintBench links with the channel.                                                                   |
| **Apps → Send to Support**                    | Creates an attributed forum post from a selected message and replies with the new link.                              |
| `/ban member reason`                          | Privately confirms a ban and queues an audit entry after Discord accepts it.                                         |
| `/kick member reason`                         | Privately confirms a kick and queues an audit entry.                                                                 |
| `/timeout member minutes reason`              | Privately confirms a timeout of 1 minute to 28 days and queues an audit entry.                                       |
| `/untimeout member reason`                    | Privately confirms removal of a timeout and queues an audit entry.                                                   |
| `/resolve [solved]`                           | Marks an active Support post as Solved. Use `solved:false` to clear the tag.                                         |
| `/contributor claim`                          | Checks a verified GitHub connection for a merged PR in the PrintBench organization.                                  |
| `/contributor grant member evidence [reason]` | Lets a moderator recognize a contribution after reviewing the evidence.                                              |
| `/lock`                                       | Locks and archives the current forum post.                                                                           |
| `/unlock [post]`                              | Reopens a forum post. Run it in another channel with the post URL or ID if the archived post cannot accept commands. |

## Discord setup

1. Create a Discord application and bot named **Benchy** for the server. In the Developer Portal, enable **Server Members Intent**. Install as a server app with the `bot` and `applications.commands` scopes. Restrict installation to administrators you trust.
2. Give Benchy **Ban Members**, **Kick Members**, and **Timeout Members**, which the Discord API calls **Moderate Members**. Put its role above members it needs to moderate and below protected staff roles. Configure staff roles in `DISCORD_MODERATOR_ROLE_IDS`. Moderators need the corresponding Discord permission for each command, including **Manage Threads** for forum tags and **Manage Messages** for Support redirects.
3. Configure channels and channel overrides using the table below. Reuse existing channels where suitable. Use Developer Mode to copy IDs into the environment. Variables ending in `_IDS` take comma-separated IDs.

| Channel                 | Channel settings                                                                                                                                                                                                                                                                                                |
| ----------------------- | --------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------- |
| `#releases`             | Give Benchy View Channel, Send Messages, Embed Links, and Read Message History. Stable releases ping `Release Pings`.                                                                                                                                                                                           |
| `#pull-requests`        | Set `DISCORD_GITHUB_PULL_CHANNEL_ID` and `DISCORD_GITHUB_PULL_ROLE_ID` to the pull request channel and its opt-in role.                                                                                                                                                                                         |
| `#issues`               | Set `DISCORD_GITHUB_ISSUE_CHANNEL_ID` and `DISCORD_GITHUB_ISSUE_ROLE_ID` to the issue channel and its opt-in role.                                                                                                                                                                                              |
| `#support`              | Use a forum and create one moderator-only tag named **Solved**. Give Benchy View Channel, Send Messages, Read Message History, and Manage Threads. Give intended members View Channel and Send Messages in Threads. If a tag is required, Benchy uses the first available non-moderated tag other than Solved.  |
| Support source channels | Give Benchy View Channel, Send Messages, Embed Links, and Read Message History. Use text channels with universal view and message history, or channels with the same view overwrites as Support and universal message history. Benchy checks these permissions and the original author's access before copying. |
| `#mod-log`              | Deny View Channel to `@everyone`, and allow it for only Benchy's bot role and configured staff roles. Give Benchy Send Messages, Embed Links, and Read Message History. Server administrators retain Discord's inherent access.                                                                                 |
| `#welcome-and-rules`    | Set `DISCORD_RULES_CHANNEL_ID`. Give Benchy View Channel, Send Messages, Embed Links, Attach Files and Read Message History.                                                                                                                                                                                    |
| `#welcome`              | Make it visible to new members after screening. Give Benchy View Channel, Send Messages, Embed Links, and Read Message History. Set the rules channel ID for the greeting link.                                                                                                                                 |
| Other forums            | Grant Benchy View Channel and Manage Threads wherever staff should be able to use `/lock` and `/unlock`.                                                                                                                                                                                                        |

Welcome can also be a Support source when it meets the same channel visibility and message history checks.

For each GitHub feed, deny View Channel to `@everyone`. Allow it for its matching opt-in role, Benchy's bot role, and configured staff roles that should see the feed. Give Benchy Send Messages, Embed Links, and Read Message History. Offer each role as a separate Community Onboarding choice.

Keep the ping roles unmentionable by members. In the release, pull request, and issue channels, grant **Mention @everyone, @here, and All Roles** through a channel permission override for the Benchy bot role. Benchy allows only the matching role mention in each feed. A GitHub feed missing mention permission still posts quietly and logs `github_ping_unavailable`.

Turn off Discord's built-in system-channel join messages if they duplicate the new greeting. Leave your existing Community Onboarding questions and release role options in place.

[Discord application setup](https://docs.discord.com/developers/quick-start/getting-started) · [Discord Community Onboarding](https://support.discord.com/hc/en-us/articles/11074987197975-Community-Onboarding-FAQ)

## Welcome and rules

With community publishing enabled, Benchy reads `welcome.json` and `assets/weekly-schedule.png` from the configured community repository. Set `DISCORD_RULES_CHANNEL_ID` to the read-only welcome-and-rules channel and `DISCORD_WELCOME_CHANNEL_ID` to the channel where members are greeted after screening. The greeting links back to welcome-and-rules. If the repository is unavailable and no valid copy is cached, a short built-in greeting still links there.

The supplied copy needs IDs for general, releases, install-help, bugs-and-ideas, dev-updates, feature-spotlight, print-talk and show-your-prints. Use `#channel-name` in descriptions. Benchy resolves names to Discord mentions. Unmapped names, invalid content or missing artwork leave the existing post intact.

Run `/community validate` to check the content without posting. On startup, periodic refresh and `/community sync`, an unpaused Benchy maintains one message containing the ordered embeds and a single schedule image. You can pin it. Edits preserve the message ID and a deleted message is recreated. The guide is independent of the scheduled queue, Sunday digest and manual rules posts. Review any existing manual rules before enabling the guide to avoid duplicate rules.

## Publish the rules manually

Run `/setup rules` with **Manage Server** and access to the rules channel. Enter an embed title and paste Markdown into the first field. Use the optional second field for longer rules. Each field accepts up to 4,000 characters. Benchy splits longer text into embeds, using section or paragraph breaks where possible. It previews separate Discord messages when the combined embed text exceeds the 6,000-character limit for a single message.

Use **Edit**, **Publish**, or **Cancel** from the private preview. The first publish creates a Benchy-managed rules post that you can pin. Later publishes update it in place with pings suppressed, so links to the primary message stay valid. When a shorter version fits in one message, the preview indicates that publishing removes Benchy's previous continuation.

## Publish an announcement

Run `/announce` with **Manage Server**. It publishes to `DISCORD_ANNOUNCEMENTS_CHANNEL_ID` when set, otherwise to the current text or announcement channel. Choose another with the optional `channel` argument. You need to be able to view it. Give Benchy View Channel, Send Messages, Embed Links, Attach Files and Read Message History there.

Enter a title and up to 4,000 characters in each Markdown field. Benchy previews the branded embed privately and splits long announcements across embeds or messages. Use **Edit**, **Publish**, or **Cancel**. Publishing queues a new post, with Markdown mentions disabled.

### Repository announcements

With [community publishing](#community-publishing) enabled, write announcements in `content/announcements/*.md` in the community repository with `channel: announcements`. They use the built-in `announcement` series, so a leading bold line becomes the embed title and the post carries the same **PrintBench · Announcement** branding without a banner. Give announcements a far-future `publish_at`, such as `2099-01-01T12:00:00+00:00`, to publish them only by hand, or a real time to publish them automatically at that time.

Run `/announce post:` and pick the ID from the autocomplete list. Benchy shows a private preview with **Publish** and **Cancel**. Edit the content in the repository and run `/community sync` to refresh it. Publishing goes through the community delivery history, so each announcement posts once and appears in `/community history`. `/community publish id:` works too.

[Discord embed limits](https://docs.discord.com/developers/resources/message#embed-limits)

## Contributor recognition

Create a cosmetic **Contributor** role with all guild permissions off and keep it below Benchy's role. Give Benchy **Manage Roles** and set `DISCORD_CONTRIBUTOR_ROLE_ID`. Moderators with **Manage Roles** above Contributor can grant it after reviewing a link to work in any repository in the organization. This covers issues, reviews, co-authored or direct commits, and other contributions where a moderator can verify the credit. Grants are recorded in `#mod-log`.

To enable self-service, use the HTTPS origin serving Benchy. Compose uses the URL generated by Coolify by default. Set `BENCHY_PUBLIC_URL` to supply a custom HTTPS origin. Under **OAuth2** in the same Discord application, register that origin followed by `/oauth/discord/callback` as a redirect URL. Set its client secret as `DISCORD_OAUTH_CLIENT_SECRET` in Coolify. Exclude OAuth callback query strings from proxy access logs.

A member connects GitHub in Discord's **Connections** settings and runs `/contributor claim`. Benchy checks the verified account for a merged public pull request in any repository under the owner of `GITHUB_REPOSITORY`, which defaults to the PrintBench organization. This covers code, docs, and other merged changes. Benchy saves the two account IDs to keep each verified association unique. Benchy uses the OAuth access token in memory for that verification request.

[Discord OAuth2](https://docs.discord.com/developers/topics/oauth2) · [GitHub pull request search](https://docs.github.com/en/search-github/searching-on-github/searching-issues-and-pull-requests)

## Watched repositories

Benchy announces releases, opened issues and opened pull requests from `GITHUB_REPOSITORY` and from every repository in `GITHUB_REPOSITORIES`. All repositories share the existing release, pull request and issue channels and ping roles. Each embed links to its own repository.

`GITHUB_REPOSITORIES` takes comma-separated entries:

| Entry                          | Meaning                                                                                       |
| ------------------------------ | --------------------------------------------------------------------------------------------- |
| `PrintBench/printbench-pocket` | Watch one repository. Benchy also polls its releases every 5 minutes.                         |
| `PrintBench/*`                 | Watch every **public** repository the owner has, including ones created later. Webhooks only. |
| `!PrintBench/benchy`           | Never announce this repository, even when a wildcard matches it.                              |

To watch the whole organization without redeploying Benchy for each new repository:

1. Set `GITHUB_REPOSITORIES=PrintBench/*`, plus any `!owner/name` exclusions, and redeploy.
2. In the organization's **Settings → Webhooks**, add the same URL and secret used for the repository webhook. Subscribe to **Issues**, **Pull requests** and **Releases**.
3. Remove the repository webhook from `GITHUB_REPOSITORY`, or its events arrive twice. Benchy ignores the duplicates, but GitHub still sends them.

An organization webhook also reports private repositories. Benchy announces a wildcard match only when the payload marks the repository public. A repository listed by name is announced even if it is private, so list private repositories only when their titles may be shared with the feed audience.

Benchy answers `204` to events from repositories it does not watch, so they do not show as failed deliveries. Releases arrive through the **Releases** webhook event. Exactly listed repositories are also polled. The first poll of a newly listed repository records its existing releases silently. Unauthenticated polling costs about 12 GitHub requests an hour per repository against a limit of 60, so keep the exact list short and use a wildcard for the rest.

Stable releases ping `Release Pings` for every repository. The release embed shows the repository's product name, such as **PrintBench Pocket · Release**, and the release title when it differs from the tag. Its download button links `compose.yaml` when present, otherwise the release's single downloadable asset. Checksums and signatures are ignored, and a release with several downloads shows release notes only.

## Deploy on Coolify

1. Start with a test Discord server, its own Discord application and token, and a test public GitHub repository. Create a separate Coolify application for each environment. Set `GITHUB_REPOSITORY` to the test repository's full name. The production default is `PrintBench/printbench`.
2. Create an application from `PrintBench/benchy` using the **Docker Compose** build pack. Set the base directory to `/` and the Compose location to `/compose.yaml`. The [Compose file](compose.yaml) builds the Dockerfile, runs one Benchy instance on internal port **3000**, and creates a writable named volume at `/data`. Coolify recreates the Compose container in place on redeploy.
3. With a wildcard domain configured, Coolify generates a URL that routes to Benchy. For a custom HTTPS URL, attach `https://benchy.example.com:3000` to the `benchy` service under **Domains**. The public URL omits `:3000`. Enter the required Discord IDs and runtime secrets under **Environment Variables**, using [`.env.example`](.env.example) as a reference. Generate the webhook secret with `openssl rand -hex 32`.
4. Deploy and check `GET /ready` and the runtime logs. The Docker health check uses `GET /health` so GitHub deliveries can still queue during Discord reconnects. `/ready` reports whether Benchy has validated its channels and registered its Discord commands.
5. In the source GitHub repository's **Settings → Webhooks**, add `https://YOUR-HOST/webhooks/github`. Use `application/json`, the matching secret, and SSL verification. Subscribe to **Issues**, **Pull requests** and **Releases**. A successful opened event returns `202` once durably queued. Release polling starts automatically and establishes a silent baseline on the first successful check. To announce more repositories, see [Watched repositories](#watched-repositories).
6. Run the [staging checks](#staging-checks). Repeat the deployment with production IDs and a fresh volume once the checks pass. Confirm role/channel permissions before activating the production webhook.

For an existing deployment with a shared GitHub feed, set all four feed variables and update both channel permission overwrites before redeploying. Keep the same SQLite volume so queued notifications and their delivery history are retained.

For an existing Dockerfile deployment, stop the old app and back up its SQLite volume before switching build packs. Restore the backup to the Compose volume before starting Benchy so it can reuse the notification history and rules message IDs.

[Coolify Docker Compose deployment](https://coolify.io/docs/applications/builds/docker-compose) · [GitHub webhook setup](https://docs.github.com/en/webhooks/using-webhooks/creating-webhooks)

## Staging checks

- Wait for the initial release baseline, publish a prerelease, then promote it to stable. Check descriptions, links, and that only the stable message mentions the test role. Restart the container with the same volume and confirm the announcements stay single.
- Open an issue and pull request. Confirm each embed appears in its assigned channel and pings only the matching role. Verify that a regular member with one opt-in role can see their chosen feed. Redeliver a successful webhook and check for duplicate messages and pings. Confirm an incorrect signature gets `401`.
- Route a message with an attachment from an allowed channel. Check the excerpt, author, both links, and repeat routing. Try it from a restricted source or with a member who cannot reply in Support. Lock the new post, confirm regular members cannot reopen it, then use `/unlock post:<link>`.
- Cancel a ban, then confirm a ban on a disposable test member. Try a target above the moderator or Benchy in the hierarchy. Confirm the private audit entry and Discord audit reason, and check that message history survives. A delivery queued before a Discord interruption should appear once service is restored.
- Preview a long rules post, cancel it, then publish it. Edit it down to one message and check that the primary message link stays the same and the continuation is removed.
- Mark a Support post solved and then clear the tag. Check that its other tags remain. Confirm a timeout, remove it, then kick a disposable test member. Check all three entries in the private moderation log.
- Test a Contributor claim with a linked GitHub account that authored a merged PR in a test organization and with an account that has no merged PR there. Grant Contributor manually using an issue or review link and confirm the audit entry.
- Join as a test member with screening enabled and verify the welcome arrives after acceptance. Repeat with screening off. Check that a rejoin gets a new welcome and open all `/info` links.

## Operate Benchy

- In GitHub **Settings → Webhooks → Recent Deliveries**, redeliver events that failed during a Benchy outage. GitHub does not automatically resend failed attempts. If GitHub got a `202`, inspect Benchy's queue instead.
- On the Docker host, run `docker exec <benchy-container> /nodejs/bin/node /app/dist/src/maintenance.js status` to see delivery counts, failed deliveries, and unresolved moderation operations. After fixing a permission or configuration issue, run the same command with `retry-job JOB_ID` in place of `status`. Successful sends are reconciled by a delivery marker when the send response was interrupted.
- An uncertain Support post creation is checked against Benchy's forum posts when a moderator repeats the action. If it stays unresolved, first verify in Discord that the original has no matching post, then run the maintenance command with `reset-route SOURCE_MESSAGE_ID` and repeat **Send to Support**.
- Back up the data volume using a SQLite-aware backup, or stop the application while making a copy. Keep the same volume when rolling back the image. If moving to a fresh volume, the release snapshot establishes a fresh baseline and the previous delivery and welcome history is lost.
- The SQLite volume contains delivery state and pending moderation reasons. Restrict access to the deployment and backups. Keep the webhook secret and Discord token out of the repository.

[GitHub failed delivery recovery](https://docs.github.com/en/webhooks/using-webhooks/handling-failed-webhook-deliveries)

## Development

Use Node.js 24.17 or newer within the Node.js 24 series.

```sh
npm ci
npm run check
npm run build
node --env-file=.env dist/src/index.js
```

Copy `.env.example` to `.env` for local development and use test-server IDs and a test token.

## Follow-ups

Support forum guidelines can ask for the PrintBench version, deployment method, steps tried, and redacted logs. Discord's native AutoMod can catch mention spam and alert a private staff channel. [PrintBench support guidance](https://github.com/PrintBench/printbench/blob/main/SUPPORT.md) · [Discord AutoMod](https://support.discord.com/hc/en-us/articles/4421269296535-AutoMod-FAQ)

## Community publishing

Publishing is off by default. Benchy uses the existing Discord connection, task runner and SQLite volume. It reads GitHub over HTTPS and never pushes content or publishing history. The existing release poller and issue and PR webhooks run independently.

### Safe rollout

1. Disable any legacy publishing workflows, cron jobs and webhook scripts in the content repository. Revoke unused webhook URLs. Review previously sent IDs before enabling automatic delivery. Benchy does not import `state/published.json`.
2. Set `COMMUNITY_GITHUB_TOKEN` in deployment secrets. Use a fine-grained token or GitHub App installation token with read-only Contents access to the community repository. Include read access to Contents, Issues and Pull requests for the digest repositories. Rotate short-lived tokens externally and restart Benchy with the replacement. Public repositories also work anonymously within GitHub's rate limits. Only include repositories whose activity may be shared with the destination audience.
3. Set `COMMUNITY_ENABLED=true` and configure your destinations and publishing options in the deployment environment or Compose `.env`. Use text, announcement or forum channel IDs from the server identified by `DISCORD_GUILD_ID`. Leave unused variables empty. Give Benchy **View Channel**, **Read Message History**, **Send Messages**, **Embed Links** and **Attach Files** in each destination. In a forum, **Send Messages** is Discord's **Create Posts** permission. It needs no Administrator permission.
4. Deploy with the existing volume. On first enablement, `COMMUNITY_START_PAUSED=true` allows review before any automatic sends. The saved pause state takes precedence on later restarts. Run `/community validate`, inspect `/community queue`, preview posts and skip any IDs previously sent by another publisher. Run `/community resume confirm:true` when ready. Manual sends are live even while paused.

**Forum destinations.** A post sent to a forum channel becomes a new forum post instead of a message. Its name is the post's `title`, or for a series without a title, the series name and local date, such as `Showcase Saturday · 2026-12-26`. Names are limited to 100 characters. If the forum requires tags, Benchy applies the first available tag that is not moderated and is not **Solved**, and `/community validate` reports a forum with no such tag. The welcome-and-rules channel must still be a text channel because Benchy edits one message in place. Benchy does not follow up in the thread or pin it.

| Logical destination | Environment variable                   |
| ------------------- | -------------------------------------- |
| `general`           | `DISCORD_GENERAL_CHANNEL_ID`           |
| `dev-updates`       | `DISCORD_DEV_UPDATES_CHANNEL_ID`       |
| `feature-spotlight` | `DISCORD_FEATURE_SPOTLIGHT_CHANNEL_ID` |
| `print-talk`        | `DISCORD_PRINT_TALK_CHANNEL_ID`        |
| `show-your-prints`  | `DISCORD_SHOW_YOUR_PRINTS_CHANNEL_ID`  |
| `install-help`      | `DISCORD_INSTALL_HELP_CHANNEL_ID`      |
| `roadmap`           | `DISCORD_ROADMAP_CHANNEL_ID`           |
| `bugs-and-ideas`    | `DISCORD_BUGS_AND_IDEAS_CHANNEL_ID`    |
| `announcements`     | `DISCORD_ANNOUNCEMENTS_CHANNEL_ID`     |

Keep logical names like `general` in Markdown and series settings. Publishing remains off until enabled. The following example starts paused and enables the weekly digest. Set the Discord IDs above and supply the GitHub token separately.

```dotenv
# Publishing
COMMUNITY_ENABLED=true
COMMUNITY_START_PAUSED=true
COMMUNITY_MENTION_ROLES=

# Content repository
COMMUNITY_REPOSITORY_ENABLED=true
COMMUNITY_REPOSITORY_OWNER=PrintBench
COMMUNITY_REPOSITORY_NAME=printbench-community
COMMUNITY_REPOSITORY_BRANCH=main
COMMUNITY_REPOSITORY_SYNC_INTERVAL_MINUTES=15

# Scheduling
COMMUNITY_SCHEDULING_TIMEZONE=Europe/London
COMMUNITY_SCHEDULING_START_DATE=
COMMUNITY_SCHEDULING_DEFAULT_PUBLISH_TIME=12:00
COMMUNITY_SCHEDULING_CHECK_INTERVAL_SECONDS=60
COMMUNITY_SCHEDULING_MAX_POSTS_PER_DAY=1
COMMUNITY_SCHEDULING_MIN_INTERVAL_MINUTES=240
COMMUNITY_SCHEDULING_MAX_ATTEMPTS=3

# Weekly digest
COMMUNITY_DIGEST_ENABLED=true
COMMUNITY_DIGEST_CHANNEL=general
COMMUNITY_DIGEST_DAY=sunday
COMMUNITY_DIGEST_TIME=18:00
COMMUNITY_DIGEST_PERIOD_DAYS=7
COMMUNITY_DIGEST_SKIP_EMPTY=true
COMMUNITY_DIGEST_REPOSITORIES=PrintBench/printbench
COMMUNITY_DIGEST_EXCLUDED_REPOSITORIES=
COMMUNITY_DIGEST_EXCLUDED_AUTHORS=dependabot[bot],github-actions[bot]
COMMUNITY_DIGEST_EXCLUDED_LABELS=dependencies,housekeeping
COMMUNITY_DIGEST_EXCLUDED_EVENTS=

# Roadmap RSS
COMMUNITY_ROADMAP_ENABLED=false
COMMUNITY_ROADMAP_CHANNEL=roadmap
COMMUNITY_ROADMAP_BATCH_SIZE=3
COMMUNITY_ROADMAP_BACKLOG_INTERVAL_MINUTES=1440
COMMUNITY_ROADMAP_POLL_MINUTES=15
```

Use `true` or `false` for switches, decimal integers for counts and durations, and comma-separated values for lists. Set a list to `none` to clear it. Leave the start date blank to read it from the content repository. See [.env.example](.env.example) for the environment template.

**Migration.** Existing `COMMUNITY_CONFIG` JSON still works. Each non-empty variable overrides only its corresponding setting. Blank or omitted variables preserve existing values or defaults. Remove the JSON once you have migrated all settings. Restart Benchy after changing environment variables.

#### Series overrides

Use `COMMUNITY_SERIES_<ID>_<FIELD>` to change one setting at a time. All nine built-in series are wired through Compose. For example, to customise Spotlight, set any of these variables.

```dotenv
COMMUNITY_SERIES_SPOTLIGHT_NAME=PrintBench Spotlight
COMMUNITY_SERIES_SPOTLIGHT_CHANNEL=feature-spotlight
COMMUNITY_SERIES_SPOTLIGHT_ASSET=printbench-spotlight.png
COMMUNITY_SERIES_SPOTLIGHT_COLOR=2867100
COMMUNITY_SERIES_SPOTLIGHT_EMOJI=🔎
COMMUNITY_SERIES_SPOTLIGHT_FOOTER=PrintBench
COMMUNITY_SERIES_SPOTLIGHT_ENABLED=true
COMMUNITY_SERIES_SPOTLIGHT_TIME=12:00
```

Use `ASSET=none` to remove an inherited image. New series need at least a name and channel. For example, `COMMUNITY_SERIES_WORKSHOP_NOTES_NAME` and `COMMUNITY_SERIES_WORKSHOP_NOTES_CHANNEL` define `workshop-notes`. In Compose, add custom series variables to the service's `environment` section so they reach the container.

### Series banners

Place each banner in `assets/` on the configured branch of the community repository. Benchy uses the same rich embed for private previews and channel posts. The series name and PrintBench logo sit above the post title and Markdown, with the banner displayed at full width below. Each series has its own accent colour.

| Series ID      | Default banner             |
| -------------- | -------------------------- |
| `development`  | `development-monday.png`   |
| `tips`         | `tuesday-tips.png`         |
| `spotlight`    | `printbench-spotlight.png` |
| `labs`         | `labs.png`                 |
| `filament`     | `filament-friday.png`      |
| `showcase`     | `showcase-saturday.png`    |
| `weekly`       | `weekly.png`               |
| `installation` | `installation-tips.png`    |
| `announcement` | none                       |

Set `series` explicitly on new posts. Benchy also recognises the original campaign's bold headings and banner filenames. A leading bold series label is removed from the body, and a distinct heading becomes the embed title when no title is specified. Spotlight accepts the original `spotlight.png` as well as the new filename, preferring the requested file when both exist. Run `/community sync` and `/community preview` after updating banners. Existing published IDs stay published.

### Authoring

Store UTF-8 Markdown in `content/<channel>/*.md` and static images in `assets/`. For example, `content/feature-spotlight/003.md` could contain

```markdown
---
id: "spotlight-001"
title: "Your Library, Your Storage"
channel: feature-spotlight
series: spotlight
day: 2
enabled: true
priority: 1
tags: [storage]
---

PrintBench supports S3-compatible object storage.

📚 https://docs.printbench.app/deploy/s3
```

- Quote IDs, especially numeric ones. IDs remain unique across files, campaigns and edits within the guild. Reusing a published ID never creates a second delivery. Invalid files and collisions appear in validation results.
- Specify exactly one of `day` or `publish_at`. Day zero is the local campaign start date. If omitted from configuration, the start date comes from `schedule.json`'s `start_date`. The bot's local publication time takes precedence over the starter's legacy `time_utc`. Calendar days follow daylight saving changes. For local times that are missing or ambiguous, use an explicit timestamp instead. Both `publish_at` and optional `expires_at` require an ISO timestamp with an offset, such as `2027-03-28T12:00:00+01:00`.
- Use a mapped `channel`, or `channel: default` to inherit a series destination. Benchy posts every community post as an embed. Files with `format: message` fail validation, and `format: embed` is accepted but unnecessary. Give posts outside a series a `title`, because only series posts turn a leading bold line into the embed title. Built-in series are `development`, `tips`, `spotlight`, `labs`, `filament`, `showcase`, `weekly`, `installation` and `announcement`. Use the [series overrides](#series-overrides) to customise them or add more. Series accept name, channel, asset, decimal RGB color, emoji, footer, enabled and local time. Absolute dates take precedence over series times.
- Override a series banner with `asset: example.png` or suppress with `asset: null`. Use simple filenames with letters, numbers, underscores or hyphens. PNG, JPEG and WebP files have a 10 MiB limit. Markdown files have a 64 KiB limit. Keep the body within 4,096 embed description characters. Oversized posts fail validation.
- All pings are suppressed unless the file explicitly specifies a quoted `mention_role` ID in `COMMUNITY_MENTION_ROLES` and Benchy can mention that role. Keep repository write access limited to trusted editors.
- Use `publish_at` for posts that must go out on time, such as announcements. They publish at the next scheduler check after that time, one per check. They ignore the daily limit, minimum interval and digest hold, and do not count towards them. Posts already overdue when Benchy starts, syncs or resumes follow the same rule, so skip or expire any you no longer want.
- Use `day` for regular campaign posts. These follow the daily limit and minimum interval, so extra `day` posts wait in a queue and can go out later than their date. Posts left over from earlier days have a separate daily limit of the same size, so they catch up without taking the slot of a post due today. With the default limit, Benchy sends at most one post due today and one late post per day, still separated by the minimum interval. Rescheduling a `day` post changes when it is due, but it still follows the limits.
- Automatic delivery takes posts due today before late ones, then the oldest first, breaking ties by descending priority and then ID. Due `publish_at` posts go before `day` posts. Limits use the configured local day and elapsed minutes. Skipped, disabled and expired posts stay out of automatic delivery. Manual publishing can send early and ignores automatic quotas. It still checks enabled state, expiry, permissions and delivery history.

### Weekly reporting

Automatic generation is opt-in. It disables authored `weekly` posts and recognizes the starter's untagged `weekly.png` post. With a one-post daily limit, Benchy holds `day` posts on the scheduled weekday until digest time. The latest completed reporting period ends at the configured local weekday and time, exclusive. It starts `COMMUNITY_DIGEST_PERIOD_DAYS` calendar days earlier. Automatic generation starts with the configured campaign date or the first active scheduler day. Manual preview and publication use the latest completed period, including when automatic generation is off.

Weekly graphics come from `assets/weekly.png` in the configured community repository. If the image is missing from the local cache, digest preview and generation refresh it automatically. Use `/community validate` to inspect the configured branch and asset errors. Check that `COMMUNITY_REPOSITORY_ENABLED=true` and the token has Contents read access to that repository. Setting `COMMUNITY_SERIES_WEEKLY_ASSET=none` or disabling repository sync produces a text-only digest embed.

Benchy groups published releases, merged PRs and opened or closed issues. It identifies features, fixes and documentation from PR titles, labels and documentation repository names. It checks prior merged PRs per repository before crediting new contributors. Only linked GitHub activity that fits the single embed is included. Empty periods are skipped by default. Event filters accept `release`, `pull` (all merged PRs), `feature`, `fix`, `docs`, `opened`, `closed` and `contributor`. Period IDs prevent repeat sends and recorded event IDs prevent repeats across overlapping windows.

### Administration and recovery

Commands require **Manage Server** and reply privately. Supply `confirm:true` for actions that change the queue or publish. Content IDs support autocomplete.

| Command under `/community`                 | Use                                                                                                                                    |
| ------------------------------------------ | -------------------------------------------------------------------------------------------------------------------------------------- |
| `status`, `queue [page]`, `history [page]` | Check scheduler activity, overdue work, delivery IDs and failures.                                                                     |
| `sync`, `validate [page]`                  | Refresh GitHub content. Sync maintains the welcome post when unpaused. Validation checks destinations and permissions without posting. |
| `preview id`, `publish id`                 | Check the formatted post and attachment, then send it manually.                                                                        |
| `skip id`, `reschedule id at`              | Skip an item or set a persistent ISO timestamp override. Rescheduling reopens skipped posts.                                           |
| `pause`, `resume`                          | Stop or restart automatic publishing while keeping sync active.                                                                        |
| `retry id`                                 | Retry a failed delivery after correcting its cause and waiting for any rate limit.                                                     |
| `resolve id [absent]`                      | Search Discord for the original delivery marker.                                                                                       |
| `digest preview`, `digest publish`         | Generate a private preview or publish the weekly report.                                                                               |

If a send times out, Benchy looks for its own message marker in the recorded channel. An interrupted claim becomes eligible for reconciliation after two minutes. Unmatched sends stay **uncertain** and block repeat delivery. Run `/community resolve id:… confirm:true` to check again. Only after manually verifying that the message is absent and waiting at least five minutes from the attempt, repeat with `absent:true`, then use `retry`. There is no force-send shortcut.

Check structured `community_*` logs for configuration, validation, sync, scheduler, digest and delivery errors. If GitHub returns 401, check the runtime value of `COMMUNITY_GITHUB_TOKEN`. Supply the raw token without a Bearer prefix or literal quotes, replace expired or revoked tokens and redeploy. Run `/community sync` and `/community digest preview` to verify access. A 401 does not start a retry timer or consume automatic digest attempts. Automatic digest generation waits for a successful GitHub request or a restart. For 403/404 errors check repository access and branch settings. Respect the reported retry time for rate limits. An interrupted sync keeps the last complete snapshot. Configuration changes require a successful refresh before publishing. A failed digest generation can be retried with `digest publish` after the cause is fixed. Invalid community configuration leaves the existing bot commands active.

The first enabled startup creates `community_state`, `community_files`, `community_history` and `community_audit` in the existing SQLite database. Times are UTC epoch milliseconds. Keep the volume and its backups private. The cache includes repository content. Run one Compose replica. SQLite claims protect workers sharing the same local database file, and separate volumes have independent histories. Use `npm run check` for offline tests with mocked GitHub and Discord and temporary SQLite databases.

### Roadmap RSS

Benchy can publish the [PrintBench roadmap](https://printbench.app/roadmap/) directly from its [RSS feed](https://printbench.app/roadmap/rss.xml). This is opt-in. For an existing community deployment, set `COMMUNITY_ROADMAP_ENABLED=true` and `DISCORD_ROADMAP_CHANNEL_ID`. Keep your existing channel and repository settings. For a roadmap-only deployment use the example below with your actual channel ID. Disabling the content repository leaves Benchy's release and issue integrations intact.

```dotenv
COMMUNITY_ENABLED=true
COMMUNITY_START_PAUSED=true
DISCORD_ROADMAP_CHANNEL_ID=100000000000000007
COMMUNITY_REPOSITORY_ENABLED=false
COMMUNITY_ROADMAP_ENABLED=true
COMMUNITY_ROADMAP_CHANNEL=roadmap
COMMUNITY_ROADMAP_BATCH_SIZE=3
COMMUNITY_ROADMAP_BACKLOG_INTERVAL_MINUTES=1440
COMMUNITY_ROADMAP_POLL_MINUTES=15
```

On an existing active deployment, pause before enabling RSS if you want to review the first batch. Run `/community sync`, check `/community status` for the current batch ID and remaining count, then use `/community preview`. Resume to send the first batch on the next scheduler check. The roadmap has its own cadence and does not consume regular post or weekly digest slots.

Each embed contains one to five linked entries with short descriptions. The feed currently lists the newest shipped versions first without publication dates. Benchy reverses that order, or sorts by publication date when every entry has one. After a successful send, the next queued batch waits the configured interval. Once caught up, new entries go out on the next successful poll without waiting to fill a batch. The scheduler checks the poll interval on each tick.

SQLite retains the pending entries and feed identifiers across restarts. An edit with the same GUID stays deduplicated. A status change with a new GUID becomes a new update. Only the current batch appears in the Discord queue. Preview, publish, reschedule, skip, retry and resolve operate on the whole batch. Skipping advances past all its entries. A failed or uncertain batch holds its place until it succeeds or an administrator resolves or skips it. Feed failures appear in status and leave the saved queue intact.
