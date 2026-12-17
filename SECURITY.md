# Security

## Report a vulnerability

Report it in private: open the repository's Security tab on GitHub and choose "Report a
vulnerability". Do not open a public issue for a vulnerability, and do not include diary data or
secrets in any issue.

This is a personal project with one maintainer. Expect an answer in days, not hours. Only the
`main` branch is supported.

## Security model

Know these points before you install macros.

- **The host is the administrator.** macros has no admin account. Anyone who can run `docker` on
  the host can invite users, issue recovery links, and read the database. Invite links, recovery
  links and Health export tokens are printed to that person's terminal.
- **Sign-in uses passkeys only.** There are no passwords. A passkey is bound to the host name of
  the server (`RP_ID`).
- **The network boundary is your tailnet.** By default, only devices on your tailnet can reach
  macros, and the stack publishes no port on the host. Anyone on your tailnet can reach the sign-in
  page.
- **Funnel removes that boundary.** With `MACROS_EXPOSURE=funnel` and the `funnel` node attribute
  in your tailnet policy, the sign-in page is on the internet. Authentication, single-use links and
  rate limits then protect the data.
- **The server trusts one proxy.** It reads the client address from `X-Forwarded-For` only when
  the request comes from the Tailscale sidecar's fixed address.
- **Backups are secrets.** A database dump holds every diary and every sign-in record. The
  Tailscale node state lets its holder act as the `macros` node on your tailnet.
  `deploy/backup.sh` does not encrypt.
- **The assistant sends data out.** With `OPENROUTER_API_KEY` set, chat messages, diary context
  and label photos go to OpenRouter and to a model provider. Text from the web is untrusted: a chat
  turn that searched the web or read a page cannot change the diary. The lookup spending limits
  are counted in memory and reset on a restart, so set a limit at the provider too.
- **MCP clients act as the user.** A connected Claude or ChatGPT can read and change that user's
  diary, within the consent the user gave. The user can disconnect a client on the Account page.

## What a restore does

After a database restore, run `deploy/restore/revoke-restored-auth.sql` before the server starts.
It ends every session and revokes every grant and token, so nothing that was authenticated against
the old database works against the restored one. See [docs/restore-test.md](docs/restore-test.md).
