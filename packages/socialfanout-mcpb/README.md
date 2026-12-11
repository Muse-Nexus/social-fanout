# Social Fanout for Claude Desktop

This extension lets Claude Desktop publish and schedule posts through
[Social Fanout](https://socialfanout.com/?ref=g1-mcpb). You write the post with
Claude, dry-run it, approve it, and Claude sends it to one of the social
accounts connected to your Social Fanout API key. Each call returns that
account's result.

It packages version 0.1.7 of the Social Fanout MCP server. The server runs on
your computer over stdio and has no npm dependencies.

## Install

1. Download `socialfanout.mcpb` from
   <https://socialfanout.com/quickstart?ref=g1-mcpb#claude>, where its SHA-256 is
   listed next to the link.
2. Open the file. Claude Desktop for macOS or Windows shows the install screen.
   Claude Desktop runs the server with the Node.js it ships with, so there is
   nothing else to install.
3. Paste your Social Fanout API key into the masked field. Use the key your
   social accounts are connected to. No key yet?
   [Start for $0](https://socialfanout.com/signup?ref=g1-mcpb).
4. Ask Claude to list your connections, then dry-run a post with
   `dryRun: true` before you approve a live one.

If you added Social Fanout to `claude_desktop_config.json` by hand earlier,
remove that entry after you install the extension so the tools do not appear
twice.

This extension runs locally in Claude Desktop. It does not add a connector to
claude.ai on the web or on mobile.

## Settings

| Setting | Required | Default | Notes |
| --- | --- | --- | --- |
| Social Fanout API key | yes | none | Starts with `spk_`. Entered in a masked field marked sensitive and passed to the server as `FANOUT_API_KEY`. |

The API key is the only setting. The extension always connects to
`https://socialfanout.com`; that address is fixed in the extension and is not
a setting you can change.

## Tools

| Tool | What it does | Marked as |
| --- | --- | --- |
| `fanout_health` | Checks that the Social Fanout API is reachable. | Read-only |
| `fanout_list_providers` | Lists the destination types Social Fanout supports and what each one can post. | Read-only |
| `fanout_list_connections` | Lists the social accounts connected to your API key. | Read-only |
| `fanout_publishing_capabilities` | Shows formats, media limits and required fields for each connected account. Makes no requests to the social platforms. | Read-only |
| `fanout_list_posts` | Reviews recent posts: published, scheduled, queued, failed, action required and canceled. | Read-only |
| `fanout_get_job` | Reads one post's current status and its receipt. | Read-only |
| `fanout_cancel_job` | Cancels a scheduled post before the worker picks it up. The canceled receipt is kept. | Destructive |
| `fanout_start_oauth` | Creates a link for connecting a new social account. You sign in to Social Fanout and confirm before the platform asks for access. | Creates a link only |
| `fanout_publish_post` | Dry-runs, publishes now or schedules one post to one connected account. An optional `requestKey`, kept the same across retries of one approved post, guards against sending it twice. | Destructive, reaches your audience |
| `fanout_first_comment_capability` | Shows whether automatic Facebook Page first comments are available to your key, and which Page and Comments connections can be paired. Does not turn the feature on or publish. | Read-only |
| `fanout_first_comment_status` | Reads the post, comment and accounting status of a first-comment command by its job ID or original request key. Never reposts. | Read-only |
| `fanout_publish_with_first_comment` | Publishes one approved Facebook Page post with an exact first comment. Listed only when your key has that feature. | Destructive, reaches your audience |

Always dry-run first. `dryRun: true` checks routing and plan limits without
contacting the social platform or using publish quota. Omitted or `false`
publishes live, so approve the exact text, account and time first. A dry-run
receipt is not proof that a post is live. For several accounts in one request,
use the REST API's `targets` array (up to 20).

Publishing is available for eligible connected accounts on Instagram, Threads,
Facebook Pages, LinkedIn member profiles, TikTok, X, Reddit, Bluesky, Discord
and Email. Availability depends on provider approval, account permissions and
upstream availability.

## Privacy Policy

This extension runs on your computer and connects to one external service: the
Social Fanout API, operated by Muse Nexus LLC, at `https://socialfanout.com`.
That address is fixed in the extension. The full policy is at
<https://socialfanout.com/privacy>.

**What it sends.** Your Social Fanout API key, in a request header over HTTPS,
only to `https://socialfanout.com`. For each tool Claude calls, it also sends
what that call needs: post text, public media URLs, the account or connection
ID, platform, schedule time, options such as `dryRun`, a request key if Claude
supplies one, and the comment text for a first-comment post. Read tools request
your connections, publishing capabilities, recent posts and job receipts.

**What it does not do.** It has no analytics or telemetry of its own, writes no
files, and never contacts a social platform directly. Social platform tokens
stay on Social Fanout's servers and are never passed to Claude or to this
extension.

**Where your key lives.** Claude Desktop keeps the key you enter in a field
marked sensitive. Social Fanout stores API keys only as one-way hashes.

**Retention, export and deletion.** How Social Fanout handles posts, receipts,
connections and account data is described in the policy above. For questions,
export or deletion requests, email
[hello@socialfanout.com](mailto:hello@socialfanout.com).

## Support

- Setup guide: <https://socialfanout.com/quickstart?ref=g1-mcpb#claude>
- Questions: <https://socialfanout.com/faq?ref=g1-mcpb> or
  [hello@socialfanout.com](mailto:hello@socialfanout.com)

## License

MIT © Muse Nexus
