# Security Policy

## Reporting a vulnerability

**Do not open a public issue.** Report privately, either way:

- **GitHub Security Advisories**, the **Report a vulnerability** button on the
  [Security tab](https://github.com/isomorphic-team/isomorphic-app/security/advisories/new).
  Preferred: it gives us a private thread with you, and a CVE if one is warranted.
- **security@isomorphic.sh**, if you would rather not use GitHub or do not have an account.

Please include what you found, how to reproduce it, and what an attacker gets out of it. A
proof of concept helps. If you are unsure whether something counts, report it anyway.

**What to expect:** acknowledgement within 3 business days, an assessment within 10, and a fix
or a documented decision not to fix before we ask you to disclose. We will credit you in the
advisory unless you would rather stay anonymous. There is no bug bounty.

Please give us 90 days before public disclosure, or less if we ask for less. If we go quiet for
30 days, disclose.

## Scope

**In scope:** this repository's code, including the MCP Worker, the bootstrap server, the
in-client app bundle and the web app that serves it, the D1 schema and migrations, and the
brain-repo write path. Also our
hosted service at `mcp.isomorphic.sh`, as long as you test only against brains and accounts you
own.

**Out of scope:** findings that require a compromised Cloudflare account or a leaked GitHub App
private key (that is the threat model, not a bug); rate limiting on endpoints where the absence
is documented; missing hardening headers on pages that serve no content; and vulnerabilities in
third-party dependencies with no exploitable path in this code (report those upstream, and tell
us so we can bump).

Please do not run automated scanners against the hosted service, do not attempt denial of
service, and do not access, modify, or exfiltrate data in a brain you do not own. Testing
against your own self-hosted instance is always fine.

## Areas worth your attention

Parts of the system where a bug would matter most:

- **Tenant and brain isolation.** Every request resolves an org, a role, and a brain
  (`tenantContext` in `src/worker.ts`, `src/lib/orgs.ts`). A path that returns content from a
  brain the caller cannot reach, or that resolves the wrong storage credential
  (`src/lib/storage-connections.ts`), is the most serious class of bug in this codebase. The content index is keyed by `owner/repo` and is meant
  to make crossing brains impossible; verify that.
- **Guests across org boundaries.** A brain can be shared with someone outside its org
  (`share_brain`, `src/tools/brain-access.ts`). A guest holds a grant on that one brain and is
  capped at editor by `effectiveBrainRole` (`GUEST_ROLE_CAP`). A guest who reaches a second
  brain, anything at org scope (the roster, analytics, org settings), or `admin` on the shared
  brain is a finding.
- **Role enforcement on write tools.** Write tools pass `requires: 'editor'`; reads are open to
  `viewer`. A write reachable by a viewer is a finding. So is a member-management guard that can
  be walked around: `src/tools/members.ts` makes `owner` unassignable and forbids editing your
  own membership, and those guards exist to prevent lockout and privilege escalation.
- **The OAuth bridge.** `src/oauth/` and `src/auth/config.ts` implement an OAuth 2.1 server in
  front of an upstream magic-link or GitHub identity, with the pending request stashed in KV
  across an email hop. State handling, nonce reuse, and redirect-URI validation are worth
  scrutiny. Email-based magic links are known to be weaker than a redirect-based provider (email
  prefetch, cross-browser flows); we say so in `CLAUDE.md` and are moving toward OIDC. A
  concrete exploit is still a finding.
- **The web app and its cookie.** `/b/<owner>/<repo>/<path>` serves the app bundle as a web
  page, authenticated by the Auth.js session cookie, and its `/mcp` calls carry that cookie
  rather than a bearer token. That makes the cookie branch of `/mcp` a credential-bearing write
  endpoint reached with an ambient cookie, which is the shape CSRF exploits.
  `checkWebMcpRequest` in `src/lib/web-app.ts` is the gate: it refuses a request that also
  carries a bearer token, a mismatched `Origin`, a cross-site `Sec-Fetch-Site`, and any
  content type but JSON. A cross-site request that gets a tool call through, or a way to make
  the cookie stand in for a bearer token, is a finding.
- **Markdown rendering.** Page bodies are written by anyone with editor access, including
  guests, and rendered as HTML on our own origin next to that session cookie, so a sanitizer
  bypass is stored XSS. `src/lib/render.ts` allows a short list of raw HTML tags with no
  attributes at all, escapes everything else, and checks link and image URL schemes after
  decoding entities. Any page body that produces a script, an event handler, or a
  `javascript:` URL in the rendered output is a finding.
- **User-defined (brain-authored) tools.** A page under `tools/` in a brain becomes an MCP tool
  (`src/lib/custom-tools.ts`, `src/tools/custom.ts`). The security claim is that arguments are
  interpolated as **data** and never evaluated, the operation whitelist is read-only, and a
  custom tool cannot exceed the caller's existing access or shadow a first-party tool. Breaking
  any part of that, especially by escaping interpolation into an executed path or reaching a
  write, is what we most want to hear about.
- **The write path's blast radius.** `write_page`, `move_page`, and `delete_page` repoint inbound
  links across a brain. An input that makes a write touch pages the caller did not name, or that
  writes outside the configured content root, is in scope. Note that `write_page` anchors must
  match exactly once by design, so a batch is never half-applied.
- **Secret handling.** The GitHub App private key, the Auth.js secret, and the Resend key live in
  Worker secrets and `.dev.vars`. Any code path that logs, returns, or reflects one of these into
  a tool response, an error message, or the app bundle is a finding. The generated app bundle is
  compiled into the Worker, so anything embedded there is public.

## For self-hosters

The things most likely to hurt you:

- `.dev.vars` is gitignored. Keep it that way. If you commit a GitHub App private key, rotate it
  at GitHub rather than deleting the commit.
- `AUTH_MODE=static` uses a single shared bearer token with no per-user identity and no roles.
  It is fine for one person on a private brain and is not an access-control model. Generate the
  token with `openssl rand -hex 32` and do not reuse it anywhere.
- A brain in a GitHub repository is protected by GitHub's own permissions too, so they are part
  of your security boundary. A brain that should be private should be a private repo. For a brain
  in Google Drive, the same goes for who can open the folder.
- Access inside a brain is all or nothing: anyone who can open a brain can read every page and
  file in it, whatever folder it sits in. Material only some people should see belongs in a
  separate brain.
- The GitHub App's `administration: write` permission lets it create repositories in the
  installed org. Install it on an org that holds only brains, not on your main engineering org.

Security fixes are announced in GitHub Security Advisories on this repository. Watch the repo's
releases if you self-host.
