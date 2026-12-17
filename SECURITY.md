# Security

## Report a vulnerability

Report it in private: open the repository's Security tab on GitHub and choose "Report a
vulnerability". If the tab does not offer that, open an issue that asks for a private contact, and
give no details in it. Do not put a vulnerability, diary data or secrets in a public issue.

This is a personal project with one maintainer, and it has no response time commitment. Only the
`main` branch gets fixes.

## Security model

Know these points before you install macros.

- **The host is the administrator.** macros has no admin account. Anyone who can run `docker` on
  the host can invite users, issue recovery links, and read the database. Invite links, recovery
  links and Health export tokens are printed to that person's terminal.
- **People sign in with passkeys only.** There are no passwords. A passkey is bound to the host name
  of the server (`RP_ID`). The iPhone app, MCP clients and the Health Shortcut then use tokens that
  a signed-in user or the host issued.
- **The network boundary is your tailnet policy.** By default the stack publishes no port on the
  host, and Tailscale Serve offers macros to the devices that your tailnet policy lets reach the
  `macros` node. Each of those devices can reach the sign-in page. Processes on the host, and
  containers that share a Docker network with the server, can reach the server directly.
- **Funnel removes that boundary.** With `MACROS_EXPOSURE=funnel` and the `funnel` node attribute
  in your tailnet policy, the whole HTTP service is on the internet: the sign-in page, the API, the
  OAuth endpoints and `/mcp`. Authentication, single-use links and rate limits then protect the
  data.
- **The server trusts one proxy.** It reads the client address from `X-Forwarded-For` only when
  the request comes from the Tailscale sidecar's fixed address.
- **Backups are secrets.** A database dump holds every diary and every sign-in record. The
  Tailscale node state lets its holder act as the `macros` node on your tailnet.
  `deploy/backup.sh` does not encrypt.
- **The assistant sends data out.** With `OPENROUTER_API_KEY` set, the chat conversation, the diary
  data that the assistant reads, and label photos go to OpenRouter and to a model provider. With
  `ASSISTANT_BASE_URL` set, they go to that server, with the API key. Text from the web is
  untrusted: after a chat turn has searched the web or read a page, it cannot change the diary for
  the rest of that turn. Changes that the turn made before it used the web stay.
- **The lookup spending limits are approximate.** They are counted in memory, they reset on a
  restart, and the daily total does not include every search charge. Set a spending limit at the
  provider too.
- **MCP clients act as the user.** A connected Claude or ChatGPT can read and change that user's
  diary, within the consent the user gave. The user can disconnect a client on the Account page.

## What a restore does

After a database restore, run `deploy/restore/revoke-restored-auth.sql` before the server starts.
It ends every session and revokes every grant, link and token that the dump holds. It keeps the
passkeys and the state of each account as they were at the time of the dump. So a passkey that a
user removed later works again, and a user who was disabled later is active again. See
[docs/restore-test.md](docs/restore-test.md).
