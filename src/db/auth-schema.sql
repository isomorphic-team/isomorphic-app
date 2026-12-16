-- Product-native identity + org/role model.
--
-- REFERENCE ONLY: the current shape, gathered in one place for reading. The
-- canonical schema is `migrations/` (wrangler's migrations framework): apply it
-- locally with `pnpm db:migrate`; the deploy workflow applies it to the remote
-- database. Never apply this file to a database.
--
-- NOTE: Auth.js's OWN tables (users, accounts, sessions, verification_tokens) are
-- in src/db/authjs-schema.sql; these are the APP-LEVEL tables layered on top. See
-- docs/design/org-roles-permissions.md.

-- An organization: a personal org minted at first sign-in ('platform', Model A), a
-- customer's own GitHub org ('customer', Model B), or a named team org created on
-- the platform installation by create_org ('hosted').
CREATE TABLE IF NOT EXISTS orgs (
  org_id           TEXT PRIMARY KEY,          -- our uuid, NOT a GitHub id
  name             TEXT NOT NULL,
  model            TEXT NOT NULL,             -- 'platform' | 'customer' | 'hosted'
  installation_id  INTEGER NOT NULL,          -- written, never read (see below)
  brain_owner      TEXT NOT NULL,             -- written, never read
  github_org_login TEXT,                      -- written, never read
  default_connection_id TEXT,                 -- storage_connections: where its brains live
  created_by       TEXT NOT NULL,             -- app_users.user_id of the owner
  created_at       TEXT NOT NULL DEFAULT (datetime('now')),
  suspended_at     TEXT
);

-- App-level projection of the Auth.js user (user_id == Auth.js user id). Kept
-- separate from the adapter's `users` table so app columns don't collide with it.
CREATE TABLE IF NOT EXISTS app_users (
  user_id      TEXT PRIMARY KEY,              -- Auth.js user id
  email        TEXT UNIQUE NOT NULL,
  name         TEXT,
  github_login TEXT,                          -- set ONLY for GitHub-connected owners
  person_id    TEXT,                          -- identity-linking equivalence class (NULL = solo)
  created_at   TEXT NOT NULL DEFAULT (datetime('now'))
);

CREATE INDEX IF NOT EXISTS app_users_person_idx ON app_users (person_id);

-- Membership + role: which users belong to which org.
CREATE TABLE IF NOT EXISTS memberships (
  org_id   TEXT NOT NULL REFERENCES orgs(org_id),
  user_id  TEXT NOT NULL REFERENCES app_users(user_id),
  role     TEXT NOT NULL,                     -- owner | admin | editor | viewer
  added_at TEXT NOT NULL DEFAULT (datetime('now')),
  PRIMARY KEY (org_id, user_id)
);

CREATE INDEX IF NOT EXISTS memberships_user_idx ON memberships (user_id);

-- A storage credential (migration 0010): today one GitHub App installation. A brain's
-- token is minted from its binding, not from its org, so a brain moved between orgs
-- keeps the credential its repo is reachable by. owner_org_id NULL = platform-owned;
-- otherwise it decides which org may list and adopt repos through it.
CREATE TABLE IF NOT EXISTS storage_connections (
  connection_id TEXT PRIMARY KEY,           -- e.g. 'github-app:<installation id>'
  provider      TEXT NOT NULL,              -- 'github'
  kind          TEXT NOT NULL,              -- 'github-app-installation'
  external_id   TEXT NOT NULL,              -- the provider's id (installation id)
  account       TEXT NOT NULL,              -- the account it reaches (GitHub login)
  owner_org_id  TEXT REFERENCES orgs(org_id),
  created_at    TEXT NOT NULL DEFAULT (datetime('now')),
  UNIQUE (provider, kind, external_id)
);

-- The secret a connection reads its storage with (a Google refresh token), sealed with a
-- key the database never holds. A GitHub connection has no row.
CREATE TABLE IF NOT EXISTS storage_credentials (
  connection_id TEXT PRIMARY KEY REFERENCES storage_connections(connection_id),
  sealed        TEXT NOT NULL,              -- ciphertext; never the secret itself
  connected_by  TEXT,                       -- app_users.user_id of who connected it
  updated_at    TEXT NOT NULL DEFAULT (datetime('now'))
);

-- Brains owned by an org (more than one per org).
CREATE TABLE IF NOT EXISTS brains (
  brain_id   TEXT PRIMARY KEY,
  org_id     TEXT NOT NULL REFERENCES orgs(org_id),
  repo_owner TEXT NOT NULL,
  repo_name  TEXT NOT NULL,              -- immutable slug (the GitHub repo name)
  name       TEXT,                       -- human display name (user-given); NULL = derive from repo
  created_by TEXT,                       -- app_users.user_id of the creator (audit)
  visibility TEXT NOT NULL DEFAULT 'org',     -- 'org' (every org member) | 'private' (grants only);
                                              -- create_brain / connect_brain write 'private'
  created_at TEXT NOT NULL DEFAULT (datetime('now')),
  archived_at TEXT,                      -- set = gone from every listing (existence, not policy)
  read_only  INTEGER NOT NULL DEFAULT 0, -- caps the resolved role at viewer, for everyone
  storage_connection_id TEXT REFERENCES storage_connections(connection_id),
                                         -- the credential for this brain; NULL = use the org's
  storage_root TEXT,                     -- where its files start in that storage (a Drive folder id)
  UNIQUE (repo_owner, repo_name)
);

-- Per-brain access grants: the access authority for a 'private' brain, and an
-- additive override on an 'org' one. Separate from `memberships`: that is the
-- ORG role (manage members, create/connect brains), this is the BRAIN role
-- (read, write, configure, share). effectiveBrainRole() in src/lib/orgs.ts is
-- the single resolution rule. 'owner' is not a brain role. An org owner/admin
-- STEWARDS every brain in the org (sees it, shares it) but opens a private one
-- only through a grant here, which they may write for themselves.
CREATE TABLE IF NOT EXISTS brain_memberships (
  brain_id   TEXT NOT NULL REFERENCES brains(brain_id),
  user_id    TEXT NOT NULL REFERENCES app_users(user_id),
  role       TEXT NOT NULL,                  -- viewer | editor | admin
  granted_by TEXT,                           -- app_users.user_id (audit)
  granted_at TEXT NOT NULL DEFAULT (datetime('now')),
  PRIMARY KEY (brain_id, user_id)
);

CREATE INDEX IF NOT EXISTS brain_memberships_user_idx ON brain_memberships (user_id);

-- Pending email invitations, claimed by claimPendingInvites (src/lib/invites.ts).
-- brain_id NULL = an org invite (claimed as a membership); set = a brain invite
-- (claimed as a brain_memberships grant, never a membership; org_id is the brain's org).
CREATE TABLE IF NOT EXISTS invitations (
  invite_id   TEXT PRIMARY KEY,
  org_id      TEXT NOT NULL REFERENCES orgs(org_id),
  brain_id    TEXT REFERENCES brains(brain_id),
  email       TEXT NOT NULL,
  role        TEXT NOT NULL,
  invited_by  TEXT NOT NULL,
  token_hash  TEXT NOT NULL,                  -- store a hash, never the raw token
  invited_at  TEXT NOT NULL DEFAULT (datetime('now')),
  expires_at  TEXT NOT NULL,
  accepted_at TEXT
);

CREATE INDEX IF NOT EXISTS invitations_email_idx ON invitations (email);

-- Domains an org has claimed (src/lib/org-domains.ts). Several orgs may claim one domain;
-- one may hold it verified. verified_at is cleared when a re-check finds the TXT record gone.
CREATE TABLE IF NOT EXISTS org_domains (
  org_id          TEXT NOT NULL,
  domain          TEXT NOT NULL,            -- lowercased, no trailing dot
  challenge       TEXT NOT NULL,            -- the token the domain's TXT record must carry
  created_at      INTEGER NOT NULL,         -- epoch ms
  created_by      TEXT,                     -- app_users.user_id
  verified_at     INTEGER,                  -- epoch ms; NULL = not verified
  last_checked_at INTEGER,                  -- epoch ms of the last conclusive TXT lookup
  sso_enforced    INTEGER NOT NULL DEFAULT 0,
  PRIMARY KEY (org_id, domain)
);

CREATE UNIQUE INDEX IF NOT EXISTS org_domains_verified_idx
  ON org_domains (domain) WHERE verified_at IS NOT NULL;

-- The identity provider an org signs in through (src/lib/sso.ts). Never a credential.
CREATE TABLE IF NOT EXISTS identity_connections (
  org_id     TEXT PRIMARY KEY,
  provider   TEXT NOT NULL,                 -- 'microsoft-entra-id'
  tenant_id  TEXT NOT NULL,                 -- the directory's tenant id
  created_at INTEGER NOT NULL,              -- epoch ms
  created_by TEXT                           -- app_users.user_id
);

-- Private derived fields awaiting review. Never part of the rebuildable index.
CREATE TABLE pending_records (
    brain_id TEXT NOT NULL,
    actor TEXT NOT NULL,
    table_path TEXT NOT NULL,
    source TEXT NOT NULL,
    record_key TEXT NOT NULL,
    batch_id TEXT NOT NULL,
    ordinal INTEGER NOT NULL,
    fields TEXT NOT NULL,
    expires_at INTEGER NOT NULL,
    PRIMARY KEY (brain_id, actor, table_path, source, record_key)
);
CREATE INDEX pending_records_expiry ON pending_records(expires_at);
