// Golden test for per-brain access: no network. Two halves:
//
//   1. The RULE (`effectiveBrainRole`), pure: its whole input space.
//   2. The QUERIES that apply it, against the real schema in an in-memory SQLite
//      (node:sqlite, a Node builtin) shimmed to the D1 surface.
//
// `effectiveBrainRole` is the single function deciding whether a caller can reach
// a brain at all and at what role. Everything downstream trusts it:
// listAccessibleBrains admits or drops each row by its verdict, getDefaultBrainForUser
// picks a landing brain with it, listBrainAccess renders the sharing panel from it,
// and tenantContext gates every write on what it returned. A wrong answer here is
// not a bug in a feature, it is someone reading a brain they were never shared.
//
// Half 1 alone would not be enough. The rule is applied by SQL joining brains →
// memberships → brain_memberships, and a wrong column or a dropped LEFT JOIN is an
// access bug no amount of testing the pure function can see, which is why half 2
// runs the real exported functions rather than restating their queries.
//
// Half 2 also covers what decides where a call lands and what it reads through:
// the org and brain a call resolves to (chooseOrg, chooseBrain, resolveOrgForPerson,
// brain handles), the storage binding that picks a brain's credential (with the 0010
// and 0013 backfills), moving a brain between orgs, a customer org from a GitHub
// install, and the single-user deployment's org (staticAuth, ensureStaticTenant).
//
//   pnpm test:access

import {
	effectiveBrainRole,
	stewardsBrain,
	sharingAuthority,
	roleAtLeast,
	ASSIGNABLE_BRAIN_ROLES,
	type Role
} from '../src/lib/orgs.ts';
import { staticAuth } from '../src/lib/github.ts';

import { checker, errorOf, rejects, throws } from './check.ts';

const { check, done } = checker('access-rule checks');

const ORG_ROLES: Role[] = ['viewer', 'editor', 'admin', 'owner'];
const GRANTS: (Role | null)[] = [null, 'viewer', 'editor', 'admin'];

// ---------------------------------------------------------------------------
console.log('\nOrg-visible brain: every member reaches it at their org role');
// ---------------------------------------------------------------------------
// Brains created before per-brain access are visibility='org', so these cases are
// what every member of an older brain still holds.
for (const orgRole of ORG_ROLES) {
	const got = effectiveBrainRole({ visibility: 'org', orgRole });
	check(`${orgRole} in org → ${orgRole}`, got === orgRole, `got ${got}`);
}

// ---------------------------------------------------------------------------
console.log('\nPrivate brain: closed without a grant, to org admins too');
// ---------------------------------------------------------------------------
check(
	'viewer, no grant → NO ACCESS',
	effectiveBrainRole({ visibility: 'private', orgRole: 'viewer' }) === null
);
check(
	'editor, no grant → NO ACCESS',
	effectiveBrainRole({ visibility: 'private', orgRole: 'editor' }) === null
);
// People expect a private brain to be private from the org's admins too. An admin
// STEWARDS it (below) and opens it only by sharing it with themselves.
check(
	'org admin, no grant → NO ACCESS',
	effectiveBrainRole({ visibility: 'private', orgRole: 'admin' }) === null
);
check(
	'org owner, no grant → NO ACCESS',
	effectiveBrainRole({ visibility: 'private', orgRole: 'owner' }) === null
);
check(
	'org owner with a viewer grant → viewer (no floor lifts it)',
	effectiveBrainRole({ visibility: 'private', orgRole: 'owner', grant: 'viewer' }) === 'viewer'
);

// ---------------------------------------------------------------------------
console.log('\nStewardship: org admins administer access without reading content');
// ---------------------------------------------------------------------------
for (const orgRole of ORG_ROLES) {
	const steward = orgRole === 'admin' || orgRole === 'owner';
	check(
		`${orgRole} ${steward ? 'stewards' : 'does not steward'} the org's brains`,
		stewardsBrain(orgRole) === steward
	);
}
check('a guest stewards nothing', stewardsBrain(null) === false);
check(
	'a steward with no brain role may share up to admin',
	sharingAuthority({ role: null, orgRole: 'owner' }) === 'admin'
);
check(
	'a steward holding viewer may still share up to admin',
	sharingAuthority({ role: 'viewer', orgRole: 'admin' }) === 'admin'
);
check(
	'a brain admin who is an org viewer shares at admin',
	sharingAuthority({ role: 'admin', orgRole: 'viewer' }) === 'admin'
);
check(
	'an org owner on an org-visible brain keeps owner as their ceiling',
	sharingAuthority({ role: 'owner', orgRole: 'owner' }) === 'owner'
);
check(
	'a brain editor in the org shares at editor (below the admin share_brain needs)',
	sharingAuthority({ role: 'editor', orgRole: 'editor' }) === 'editor'
);
check(
	'a guest editor shares at editor',
	sharingAuthority({ role: 'editor', orgRole: null }) === 'editor'
);
check(
	'no role anywhere → no sharing authority',
	sharingAuthority({ role: null, orgRole: 'viewer' }) === null
);

// ---------------------------------------------------------------------------
console.log('\nA grant lets access into a private brain, at the granted role');
// ---------------------------------------------------------------------------
for (const grant of ASSIGNABLE_BRAIN_ROLES) {
	check(
		`viewer in org + ${grant} grant → ${grant}`,
		effectiveBrainRole({ visibility: 'private', orgRole: 'viewer', grant }) === grant
	);
}
// The case that motivated per-brain roles at all: sharing your brain read-only
// with someone the org already trusts to write elsewhere.
check(
	'org EDITOR shared read-only → viewer (org role does not leak in)',
	effectiveBrainRole({ visibility: 'private', orgRole: 'editor', grant: 'viewer' }) === 'viewer'
);

// ---------------------------------------------------------------------------
console.log('\nResolution is ADDITIVE: a share can raise, never demote');
// ---------------------------------------------------------------------------
// If a grant could lower an effective role, a "share" would become a way to strip
// someone's existing access, and worse, an org admin could be demoted on a brain
// and lose the recovery path. Every combination must be >= what each source alone
// would have given.
for (const visibility of ['org', 'private']) {
	for (const orgRole of ORG_ROLES) {
		for (const grant of GRANTS) {
			const got = effectiveBrainRole({ visibility, orgRole, grant });
			const alone = effectiveBrainRole({ visibility, orgRole });
			const grantAlone = grant ?? null;
			if (alone && got) {
				check(
					`${visibility}/${orgRole}/${grant ?? 'no grant'} never demotes below ${alone}`,
					roleAtLeast(got, alone),
					`got ${got}`
				);
			}
			if (grantAlone && got) {
				check(
					`${visibility}/${orgRole}/${grantAlone} is at least the grant`,
					roleAtLeast(got, grantAlone),
					`got ${got}`
				);
			}
		}
	}
}

// ---------------------------------------------------------------------------
console.log("\n'owner' is never a brain role");
// ---------------------------------------------------------------------------
// A brain share makes someone admin OF THAT BRAIN at most. Ownership is an org
// role, and the member tools gate on the org role (TenantOpts.requiresOrg), which
// test-scope pins.
check('owner is not an assignable brain role', !ASSIGNABLE_BRAIN_ROLES.includes('owner' as Role));

// ---------------------------------------------------------------------------
console.log('\nUnknown visibility fails OPEN to org-visible');
// ---------------------------------------------------------------------------
// Only the exact string 'private' restricts. A future visibility value (or a row
// written by an older/newer deploy) must degrade to today's behavior rather than
// making a brain unreachable by everyone: an over-restrictive default here means
// a brain nobody, including its owner, can open.
check(
	"unrecognized visibility behaves as 'org'",
	effectiveBrainRole({ visibility: 'team-only', orgRole: 'editor' }) === 'editor'
);
check(
	"empty visibility behaves as 'org'",
	effectiveBrainRole({ visibility: '', orgRole: 'viewer' }) === 'viewer'
);

// ---------------------------------------------------------------------------
console.log('\nNo org role at all: the sources that need a membership are skipped');
// ---------------------------------------------------------------------------
// A caller who holds no membership in the organization that owns a brain. Source (1),
// org visibility, has nobody to apply to, so it contributes nothing. Before this was explicit the function returned `undefined` for
// an org-visible brain with a null org role: neither a role nor null, and it only
// failed closed because the caller happened to test `if (!role)`.
for (const visibility of ['org', 'private', 'team-only', '']) {
	check(
		`${visibility || '(empty)'}: no membership, no grant → NO ACCESS`,
		effectiveBrainRole({ visibility, orgRole: null }) === null,
		String(effectiveBrainRole({ visibility, orgRole: null }))
	);
}
check(
	'a grant still works with no membership',
	effectiveBrainRole({ visibility: 'private', orgRole: null, grant: 'editor' }) === 'editor'
);
check(
	"and an org-visible brain does not widen a non-member's grant",
	effectiveBrainRole({ visibility: 'org', orgRole: null, grant: 'viewer' }) === 'viewer'
);
// A non-member is a GUEST, and a guest is capped: admin on a brain is the power to
// decide who reaches it, which stays with the organization's own people. share_brain
// refuses to write the row; this is what makes that refusal an invariant, since a
// row can reach the table by more than one path.
check(
	"a guest's admin grant resolves to editor",
	effectiveBrainRole({ visibility: 'private', orgRole: null, grant: 'admin' }) === 'editor'
);
check(
	"a MEMBER's admin grant is not capped",
	effectiveBrainRole({ visibility: 'private', orgRole: 'viewer', grant: 'admin' }) === 'admin'
);
check(
	'read-only still applies on top of the guest cap',
	effectiveBrainRole({ visibility: 'private', orgRole: null, grant: 'admin', readOnly: true }) ===
		'viewer'
);

// ---------------------------------------------------------------------------
console.log('\nRead-only caps the whole computation');
// ---------------------------------------------------------------------------
// A read-only brain has to be inert to EVERYONE, including the admins of the
// organization holding it. A viewer grant cannot do that: source (3) hands an org
// admin their own role straight back, and an org-visible brain hands every member
// theirs. So the cap is applied last, to whatever the sources produced.
for (const orgRole of ORG_ROLES) {
	check(
		`read-only: org ${orgRole} → viewer`,
		effectiveBrainRole({ visibility: 'org', orgRole, readOnly: true }) === 'viewer'
	);
}
check(
	'read-only: an explicit admin grant is still only viewer',
	effectiveBrainRole({
		visibility: 'private',
		orgRole: 'viewer',
		grant: 'admin',
		readOnly: true
	}) === 'viewer'
);
check(
	'read-only does not CREATE access where there was none',
	effectiveBrainRole({ visibility: 'private', orgRole: null, readOnly: true }) === null
);
check(
	'and is off by default',
	effectiveBrainRole({ visibility: 'org', orgRole: 'owner' }) === 'owner'
);

// ===========================================================================
// The QUERIES that apply the rule, run for real against the real schema.
// ===========================================================================
//
// Everything above pins the pure rule. That is necessary and not sufficient: the
// rule is applied by SQL that joins brains → memberships → brain_memberships, and
// a wrong column or a dropped LEFT JOIN is an access bug the pure test cannot see.
// So the schema is loaded into an in-memory SQLite, shimmed to the D1 surface
// (same shim the e2e batteries use), and the real exported functions are called.
// No network: node:sqlite is a Node builtin.

import { localD1, replayMigrations } from '../src/local/d1-sqlite.ts';
import { readFileSync } from 'node:fs';
import {
	BRAIN_PURGED_TABLES,
	BRAIN_REFERENCING_TABLES,
	BRAIN_KEPT_TABLES,
	BRAIN_UNLINKED_TABLES,
	forgetBrain
} from '../src/lib/brain-forget.ts';
import { brainIdFor, brainNameTaken, createBrain, listStoredBrainsInOrg } from '../src/lib/orgs.ts';
import { bindFixtureStorage } from './fixture-storage.ts';
import { brainSlug } from '../src/lib/brain-slug.ts';
import { DatabaseSync } from 'node:sqlite';
import { planBrainMove, loadMovePeople, describeMove, moveBrain } from '../src/lib/brain-move.ts';
import { connectCustomerOrg } from '../src/lib/org-connect.ts';
import { ensureStaticTenant, STATIC_USER_ID } from '../src/lib/static-tenant.ts';
import {
	chooseBrainStorage,
	credentialFor,
	credentialForConnection,
	orgStorage,
	GITHUB_TOKEN_KIND
} from '../src/lib/storage-connections.ts';
import {
	listAccessibleBrains,
	listStewardedBrains,
	closedBrainMessage,
	listAccessibleOrgs,
	listOrgMemberships,
	membershipNote,
	firstSuspendedOrg,
	resolveOrgForPerson,
	linkedUserIds,
	matchOrg,
	chooseOrg,
	chooseBrain,
	isActiveBrain,
	brainRefs,
	matchBrain,
	brainLabel,
	assignBrainHandle,
	getOrgById,
	activeAfterDisconnect,
	getDefaultBrainForUser,
	listBrainAccess,
	listPendingInvites,
	listPendingBrainInvites,
	createInvitation,
	setBrainGrant,
	removeBrainGrant,
	setBrainVisibility,
	deleteUserBrainGrantsInOrg
} from '../src/lib/orgs.ts';

// Schema comes from the REAL migrations, not src/db/auth-schema.sql, which is
// reference only. This battery pins the access rule, so it is the last place that
// should be asserting against a schema production does not run.
const { db, sqlite } = localD1();

// One customer org, three people at three org roles, three brains covering each
// access source: grandfathered org-visible, and two private ones owned by
// different people.
sqlite.exec(`
  INSERT INTO orgs (org_id, name, model, installation_id, brain_owner, created_by, created_at)
    VALUES ('org1', 'Northwind', 'customer', 1, 'northwind', 'alice', '2026-01-01');
  INSERT INTO app_users (user_id, email, name) VALUES
    ('alice', 'alice@example.com', 'Alice'),
    ('bob',   'bob@example.com',   'Bob'),
    ('carol', 'carol@example.com', 'Carol');
  INSERT INTO memberships (org_id, user_id, role) VALUES
    ('org1', 'alice', 'owner'),
    ('org1', 'bob',   'editor'),
    ('org1', 'carol', 'viewer');
  INSERT INTO brains (brain_id, org_id, repo_owner, repo_name, name, visibility, created_at) VALUES
    ('b-legacy',  'org1', 'northwind', 'legacy',  'Legacy',      'org',     '2026-01-01'),
    ('b-alice',   'org1', 'northwind', 'alicep',  'Alice Notes', 'private', '2026-02-01'),
    ('b-bob',     'org1', 'northwind', 'bobp',    'Bob Notes',   'private', '2026-03-01');
  INSERT INTO brain_memberships (brain_id, user_id, role) VALUES
    ('b-alice', 'alice', 'admin'),
    ('b-bob',   'bob',   'admin');
`);
bindFixtureStorage(sqlite);

// Which repo a listed brain is: the access fixtures name brains by repo.
const repoOf = (b: { repo_owner: string; repo_name: string }) => `${b.repo_owner}/${b.repo_name}`;
const ids = async (user: string) =>
	(await listAccessibleBrains(db, [user])).map((b) => repoOf(b)).sort();
const roleOn = async (user: string, id: string) =>
	(await listAccessibleBrains(db, [user])).find((b) => repoOf(b) === id)?.role;

console.log('\nlistAccessibleBrains: the real query');
check(
	"org owner sees the org brain + their own, NOT another member's private brain",
	JSON.stringify(await ids('alice')) === JSON.stringify(['northwind/alicep', 'northwind/legacy'])
);

console.log('\nlistStewardedBrains: what an org admin administers but cannot open');
const stewardedIds = async (user: string) =>
	(await listStewardedBrains(db, [user])).map((b) => repoOf(b)).sort();
check(
	"the org owner stewards the other member's private brain",
	JSON.stringify(await stewardedIds('alice')) === JSON.stringify(['northwind/bobp'])
);
check(
	'a stewarded brain carries no brain role, only the org role',
	(await listStewardedBrains(db, ['alice'])).every((b) => b.role === null && b.org_role === 'owner')
);
check('an org editor stewards nothing', (await stewardedIds('bob')).length === 0);
check('an org viewer stewards nothing', (await stewardedIds('carol')).length === 0);
{
	const closed = await listStewardedBrains(db, ['alice']);
	const msg = closedBrainMessage(closed, 'bob notes');
	check(
		'naming a stewarded brain says it is private and how to open it',
		!!msg && msg.includes('"Bob Notes" is private') && msg.includes('share_brain'),
		String(msg)
	);
	check(
		'naming a brain that is not stewarded is no closed-brain message',
		closedBrainMessage(closed, 'legacy') === null
	);
}
check(
	"org editor sees the org brain + their own, NOT the other person's private brain",
	JSON.stringify(await ids('bob')) === JSON.stringify(['northwind/bobp', 'northwind/legacy'])
);
check(
	'org viewer sees only the org-visible brain',
	JSON.stringify(await ids('carol')) === JSON.stringify(['northwind/legacy'])
);
check('editor is editor on the org brain', (await roleOn('bob', 'northwind/legacy')) === 'editor');
check(
	'editor is admin on their own private brain',
	(await roleOn('bob', 'northwind/bobp')) === 'admin'
);
check(
	'org role rides alongside the brain role',
	(await listAccessibleBrains(db, ['bob'])).every((b) => b.org_role === 'editor')
);

// A GUEST: a grant on a brain in an organization they hold no membership in.
// Reachable only because the query walks grants as well as memberships; it used
// to begin at memberships, and a guest produced no row at all.
console.log('\nlistAccessibleBrains: a guest reaches the one brain and nothing else');
sqlite.exec(`
  INSERT INTO app_users (user_id, email, name) VALUES ('gus', 'gus@client.example', 'Gus');
  INSERT INTO brain_memberships (brain_id, user_id, role, granted_by) VALUES
    ('b-alice', 'gus', 'admin', 'alice');
`);
{
	const gus = await listAccessibleBrains(db, ['gus']);
	check(
		'the shared brain is listed',
		JSON.stringify(gus.map((b) => repoOf(b))) === JSON.stringify(['northwind/alicep']),
		JSON.stringify(gus.map((b) => repoOf(b)))
	);
	check('with a null org role, since they are not a member', gus[0]?.org_role === null);
	check('and capped at editor whatever the row says', gus[0]?.role === 'editor');
	check(
		'the org-visible brain is NOT among them: visibility is for members',
		!gus.some((b) => repoOf(b) === 'northwind/legacy')
	);
	// A member with a grant reached by both legs folds to one row that keeps the
	// membership: the union must not turn a member into a guest.
	const bob = await listAccessibleBrains(db, ['bob']);
	check(
		"a member's own brain is listed once",
		bob.filter((b) => repoOf(b) === 'northwind/bobp').length === 1
	);
	check(
		'...still carrying their org role',
		bob.find((b) => repoOf(b) === 'northwind/bobp')?.org_role === 'editor'
	);
}

// whoami reports these to an OAuth client that admits "members of org X", so a guest
// must not read as a member and a viewer must not be dropped.
console.log('\nlistOrgMemberships: what whoami reports as the caller\u2019s orgs');
check(
	'a guest grant adds no organization',
	(await listOrgMemberships(db, ['gus'])).length === 0,
	'a guest of one brain would pass a client-side membership gate'
);
check(
	'an editor is a member, at editor',
	JSON.stringify(await listOrgMemberships(db, ['bob'])) ===
		JSON.stringify([{ orgId: 'org1', orgLabel: 'Northwind', role: 'editor' }]),
	JSON.stringify(await listOrgMemberships(db, ['bob']))
);
check(
	'a viewer is a member too, with no brain of their own needed',
	(await listOrgMemberships(db, ['carol']))[0]?.role === 'viewer'
);
check(
	'whoami says so in words',
	membershipNote(await listOrgMemberships(db, ['bob'])) === ' Member of Northwind (editor).' &&
		membershipNote([]) === ' Not a member of any organization.' &&
		membershipNote(undefined) === ''
);
sqlite.exec(`DELETE FROM brain_memberships WHERE user_id = 'gus'`);

console.log('\ngetDefaultBrainForUser: never lands someone in a brain they cannot open');
check(
	'viewer lands on the org-visible brain',
	(await getDefaultBrainForUser(db, 'org1', 'carol', 'viewer'))?.brain_id === 'b-legacy'
);
check(
	"editor lands on the oldest brain they can reach, skipping the other person's private one",
	(await getDefaultBrainForUser(db, 'org1', 'bob', 'editor'))?.brain_id === 'b-legacy'
);

console.log('\nlifecycle columns through the real query: archived is gone, read-only is viewer');
// archived_at is filtered in SQL (existence, not policy); read_only reaches the rule
// as its ceiling. Both ride the row every consumer already reads, so a wrong column
// name here would surface as an owner writing to a frozen brain, or a retired brain
// still in the switcher.
sqlite.exec(`
  INSERT INTO brains (brain_id, org_id, repo_owner, repo_name, name, visibility, created_at, read_only, archived_at) VALUES
    ('b-frozen', 'org1', 'northwind', 'frozen', 'Frozen', 'org', '2026-04-01', 1, NULL),
    ('b-gone',   'org1', 'northwind', 'gone',   'Gone',   'org', '2026-05-01', 0, '2026-06-01');
`);
bindFixtureStorage(sqlite);
check(
	'an archived brain is invisible to everyone, the org owner included',
	!(await ids('alice')).includes('northwind/gone'),
	JSON.stringify(await ids('alice'))
);
{
	const stored = await listStoredBrainsInOrg(db, 'org1');
	const everyone = (
		await db
			.prepare("SELECT brain_id FROM brains WHERE org_id = 'org1' AND archived_at IS NULL")
			.all<{
				brain_id: string;
			}>()
	).results.map((r) => r.brain_id);
	check(
		'the organization pass lists every brain the org holds, private ones included, but no archived one',
		stored.length === everyone.length &&
			stored.some((b) => b.brain_id === 'b-frozen') &&
			!stored.some((b) => b.brain_id === 'b-gone') &&
			everyone.every((id) => stored.some((b) => b.brain_id === id)),
		JSON.stringify(stored.map((b) => b.brain_id))
	);
	check(
		'each with what opening its storage takes',
		stored.every(
			(b) => !!b.storage_connection_id && !!b.storage_kind && !!b.repo_owner && !!b.repo_name
		),
		JSON.stringify(stored[0])
	);
	sqlite.exec("UPDATE orgs SET suspended_at = '2026-06-01' WHERE org_id = 'org1'");
	check(
		'and none for a suspended organization',
		(await listStoredBrainsInOrg(db, 'org1')).length === 0
	);
	sqlite.exec("UPDATE orgs SET suspended_at = NULL WHERE org_id = 'org1'");
}
check(
	'a read-only brain is still listed',
	(await ids('carol')).includes('northwind/frozen'),
	JSON.stringify(await ids('carol'))
);
check(
	'and the org OWNER holds only viewer on it',
	(await roleOn('alice', 'northwind/frozen')) === 'viewer',
	String(await roleOn('alice', 'northwind/frozen'))
);
check(
	'the flag rides on the row so the app can say so',
	(await listAccessibleBrains(db, ['alice'])).find((b) => repoOf(b) === 'northwind/frozen')
		?.read_only === true
);
check(
	'getDefaultBrainForUser never lands on an archived brain',
	(await getDefaultBrainForUser(db, 'org1', 'carol', 'viewer'))?.brain_id !== 'b-gone'
);
sqlite.exec(`DELETE FROM brains WHERE brain_id IN ('b-frozen', 'b-gone')`);

console.log('\nshare_brain round trip: grant, change, revoke');
await setBrainGrant(db, {
	brain_id: 'b-alice',
	user_id: 'carol',
	role: 'viewer',
	granted_by: 'alice'
});
check('after sharing, the viewer can reach the private brain', (await ids('carol')).length === 2);
check(
	'...at the granted role, not their org role',
	(await roleOn('carol', 'northwind/alicep')) === 'viewer'
);
await setBrainGrant(db, {
	brain_id: 'b-alice',
	user_id: 'carol',
	role: 'editor',
	granted_by: 'alice'
});
check(
	're-sharing upgrades in place (upsert, not a duplicate row)',
	(await roleOn('carol', 'northwind/alicep')) === 'editor' && (await ids('carol')).length === 2
);
await removeBrainGrant(db, 'b-alice', 'carol');
check('after revoking, the brain disappears again', (await ids('carol')).length === 1);

console.log('\nlistBrainAccess: the sharing panel');
const aliceAccess = await listBrainAccess(db, 'b-alice', 'org1', 'private');
check(
	'a private brain lists only its grantees, not the org admins who steward it',
	aliceAccess.length === 1 && aliceAccess[0].user_id === 'alice'
);
check('...and says HOW they got in', aliceAccess[0].via === 'grant');
const legacyAccess = await listBrainAccess(db, 'b-legacy', 'org1', 'org');
check('an org-visible brain lists every org member', legacyAccess.length === 3);
check(
	'...each at their org role, marked as inherited',
	legacyAccess.every((e) => e.via === 'org') &&
		legacyAccess.find((e) => e.user_id === 'carol')?.role === 'viewer'
);
// The panel shows guests, after members, and says so. `guest` is derived from
// the absence of a membership rather than stored, so the same row reads `grant`
// the day its holder joins the organization.
await setBrainGrant(db, {
	brain_id: 'b-alice',
	user_id: 'gus',
	role: 'editor',
	granted_by: 'alice'
});
{
	const panel = await listBrainAccess(db, 'b-alice', 'org1', 'private');
	const gus = panel.find((e) => e.user_id === 'gus');
	check('a guest appears on the panel', !!gus);
	check(
		'...marked as a guest, at the granted role',
		gus?.via === 'guest' && gus?.role === 'editor'
	);
	check('...after the members', panel.findIndex((e) => e.user_id === 'gus') === panel.length - 1);
	sqlite.exec(`INSERT INTO memberships (org_id, user_id, role) VALUES ('org1', 'gus', 'viewer')`);
	const joined = (await listBrainAccess(db, 'b-alice', 'org1', 'private')).find(
		(e) => e.user_id === 'gus'
	);
	check('the day they join the org, the same row reads as a direct share', joined?.via === 'grant');
	sqlite.exec(`DELETE FROM memberships WHERE user_id = 'gus'`);
	const gone = await listBrainAccess(db, 'b-legacy', 'org1', 'org');
	check(
		'a guest of one brain is not on the panel of another',
		!gone.some((e) => e.user_id === 'gus')
	);
}
sqlite.exec(`DELETE FROM brain_memberships WHERE user_id = 'gus'`);

// Opening someone else's private brain is a grant the steward writes for themselves,
// and the panel says so to everyone on it. A creator's own grant is not that.
console.log('\nlistBrainAccess: a steward sharing a brain with themselves is marked');
sqlite.exec(`UPDATE brains SET created_by = 'bob' WHERE brain_id = 'b-bob'`);
sqlite.exec(
	`UPDATE brain_memberships SET granted_by = 'bob' WHERE brain_id = 'b-bob' AND user_id = 'bob'`
);
await setBrainGrant(db, {
	brain_id: 'b-bob',
	user_id: 'alice',
	role: 'viewer',
	granted_by: 'alice'
});
{
	const panel = await listBrainAccess(db, 'b-bob', 'org1', 'private');
	check(
		'the org owner who shared it with themselves is marked self_granted',
		panel.find((e) => e.user_id === 'alice')?.self_granted === true
	);
	check(
		"the creator's own grant is not",
		panel.find((e) => e.user_id === 'bob')?.self_granted === undefined
	);
	check(
		'...and once self-granted, the owner opens it at the granted role',
		(await roleOn('alice', 'northwind/bobp')) === 'viewer'
	);
	check(
		'...and it leaves the stewarded list',
		!(await listStewardedBrains(db, ['alice'])).some((b) => b.brain_id === 'b-bob')
	);
}
await removeBrainGrant(db, 'b-bob', 'alice');
sqlite.exec(`UPDATE brains SET created_by = NULL WHERE brain_id = 'b-bob'`);

// A brain invite carries the brain's org_id, so the two pending lists have to
// tell them apart: the roster must not show a member who was never invited to
// join, and the panel must not show the org's own invites.
console.log('\npending invites: a brain invite is on the panel, never on the roster');
await createInvitation(db, {
	invite_id: 'inv-org',
	org_id: 'org1',
	email: 'hire@example.com',
	role: 'editor',
	invited_by: 'alice'
});
await createInvitation(db, {
	invite_id: 'inv-brain',
	org_id: 'org1',
	brain_id: 'b-alice',
	email: 'client@example.com',
	role: 'viewer',
	invited_by: 'alice'
});
{
	const roster = (await listPendingInvites(db, 'org1')).map((i) => i.invite_id);
	check('the roster lists the org invite', roster.includes('inv-org'));
	check('...and NOT the brain invite', !roster.includes('inv-brain'), roster.join(','));
	const panel = (await listPendingBrainInvites(db, 'b-alice')).map((i) => i.invite_id);
	check('the panel lists the brain invite', panel.includes('inv-brain'));
	check('...and NOT the org invite', !panel.includes('inv-org'), panel.join(','));
	check("...nor another brain's", (await listPendingBrainInvites(db, 'b-bob')).length === 0);
}
sqlite.exec(`DELETE FROM invitations WHERE invite_id IN ('inv-org', 'inv-brain')`);

console.log('\nvisibility flip, and grants survive it');
await setBrainVisibility(db, 'b-bob', 'org');
check('going org-visible lets the whole org in', (await ids('carol')).includes('northwind/bobp'));
await setBrainVisibility(db, 'b-bob', 'private');
check('...and going back private shuts it again', !(await ids('carol')).includes('northwind/bobp'));
check(
	"...without dropping the owner's own grant",
	(await roleOn('bob', 'northwind/bobp')) === 'admin'
);

console.log('\nrevocation cleanup: removing someone must actually remove them');
await setBrainGrant(db, {
	brain_id: 'b-alice',
	user_id: 'bob',
	role: 'editor',
	granted_by: 'alice'
});
check('bob is shared in', (await ids('bob')).includes('northwind/alicep'));
await deleteUserBrainGrantsInOrg(db, 'org1', 'bob');
check(
	'removing him from the org drops his per-brain grants too',
	!(await ids('bob')).includes('northwind/alicep')
);

// ---------------------------------------------------------------------------
// Org resolution: which ORGS a person can act in.
// ---------------------------------------------------------------------------
// A different question from listAccessibleBrains, and the reason it needs its own
// query: that one inner-joins `brains`, so an org holding none is invisible to it.
// That is correct for "which brain do I act on" and wrong for "where do I PUT a new
// one", which is the only question asked about an org that has no brains yet.
//
// Dave is one human with two emails: a work identity that owns the brainless org and
// a personal identity that is a viewer in Northwind. Every org query has to see both
// from either, which is what identity linking means.
sqlite.exec(`
  INSERT INTO orgs (org_id, name, model, installation_id, brain_owner, github_org_login, created_by, created_at)
    VALUES ('org2', 'Contoso Group', 'customer', 2, 'contoso-io', 'contoso-io', 'dave-work', '2026-04-01');
  INSERT INTO orgs (org_id, name, model, installation_id, brain_owner, created_by, created_at, suspended_at)
    VALUES ('org3', 'Dormant', 'customer', 3, 'dormant', 'dave-work', '2026-05-01', '2026-06-01');
  INSERT INTO app_users (user_id, email, name, person_id) VALUES
    ('dave-home', 'dave@example.com',      'Dave', 'p-dave'),
    ('dave-work', 'dave@thelab.example',   'Dave', 'p-dave');
  INSERT INTO app_users (user_id, email, name) VALUES
    ('erin', 'erin@example.com', 'Erin');
  INSERT INTO memberships (org_id, user_id, role) VALUES
    ('org1', 'dave-home', 'viewer'),
    ('org1', 'dave-work', 'admin'),
    ('org2', 'dave-work', 'owner'),
    ('org3', 'dave-work', 'owner'),
    ('org3', 'erin',      'owner');
`);
bindFixtureStorage(sqlite);

const orgIds = async (users: string[]) =>
	(await listAccessibleOrgs(db, users)).map((o) => o.org.org_id).sort();

console.log('\nlistAccessibleOrgs: an org with no brains is still somewhere you can act');
check(
	'the brainless org resolves',
	(await orgIds(['dave-work'])).includes('org2'),
	'the first brain in a new org would be unplaceable'
);
check(
	'...while listAccessibleBrains cannot see it at all',
	!(await listAccessibleBrains(db, ['dave-work'])).some((b) => b.org_id === 'org2')
);
check('a suspended org is never offered', !(await orgIds(['dave-work'])).includes('org3'));

// Erin belongs to ONE org and it is suspended, so listAccessibleOrgs returns nothing
// for her and she is indistinguishable from a brand-new user by that call alone.
// orgContext must not read that as "first touch" and provision her a fresh personal
// org: suspension has to keep meaning suspension.
check(
	'someone whose only org is suspended resolves to no orgs',
	(await orgIds(['erin'])).length === 0
);
check(
	'...but is NOT a new user: the suspended org is still findable',
	(await firstSuspendedOrg(db, ['erin']))?.org_id === 'org3',
	'a suspension would auto-provision a replacement org instead of erroring'
);
check(
	'...and someone with a working org reports no suspension',
	(await firstSuspendedOrg(db, ['dave-home'])) === null
);
check(
	'a genuinely new user reports none either',
	(await firstSuspendedOrg(db, ['nobody'])) === null
);

console.log('\n...and it unions across a person’s linked identities');
check(
	'the personal identity alone reaches only Northwind',
	JSON.stringify(await orgIds(['dave-home'])) === JSON.stringify(['org1'])
);
check(
	'the PERSON reaches the work org too',
	JSON.stringify(await orgIds(await linkedUserIds(db, 'dave-home'))) ===
		JSON.stringify(['org1', 'org2'])
);
check(
	'a shared org resolves at the HIGHEST of the two identities’ roles',
	(await listAccessibleOrgs(db, await linkedUserIds(db, 'dave-home'))).find(
		(o) => o.org.org_id === 'org1'
	)?.role === 'admin',
	'the person was demoted to their weaker identity’s role'
);
check(
	'...and each org appears once, not once per identity',
	(await listAccessibleOrgs(db, await linkedUserIds(db, 'dave-home'))).length === 2
);

console.log('\nmatchOrg: naming an org the way a human would');
const daveOrgs = await listAccessibleOrgs(db, await linkedUserIds(db, 'dave-home'));
check('by display name', matchOrg(daveOrgs, 'Contoso Group').org?.org.org_id === 'org2');
check('case-insensitively', matchOrg(daveOrgs, 'contoso group').org?.org.org_id === 'org2');
check('by GitHub owner', matchOrg(daveOrgs, 'contoso-io').org?.org.org_id === 'org2');
check('by substring', matchOrg(daveOrgs, 'ontoso').org?.org.org_id === 'org2');
check('a miss returns neither an org nor candidates', !matchOrg(daveOrgs, 'acme').org);
check('an empty handle never silently picks one', !matchOrg(daveOrgs, '   ').org);
{
	// A personal organization is shown as "Personal" while its stored name is an address.
	const personal = {
		...daveOrgs[0],
		org: {
			...daveOrgs[0].org,
			org_id: 'p-own',
			name: 'dave@example.com',
			model: 'platform' as const
		}
	};
	check(
		'by the label a personal organization is shown under',
		matchOrg([...daveOrgs, personal], 'Personal').org?.org.org_id === 'p-own'
	);
}

console.log('\nactiveAfterDisconnect: the brain a disconnect leaves you in');
// disconnect_brain moved the pointer to a survivor and then reported the brain it
// had just deleted as active, so the refreshed list marked no row at all.
{
	const before = ['o/a', 'o/b', 'o/c'];
	check(
		'removing another brain leaves the active one alone',
		activeAfterDisconnect('o/a', 'o/b', before) === 'o/a'
	);
	check(
		'removing the ACTIVE brain moves to the first survivor, never the removed one',
		activeAfterDisconnect('o/a', 'o/a', before) === 'o/b'
	);
	check(
		'the survivor is the first in list order, wherever the removed one sat',
		activeAfterDisconnect('o/b', 'o/b', before) === 'o/a'
	);
	check('no survivor, no active brain', activeAfterDisconnect('o/a', 'o/a', ['o/a']) === undefined);
	check(
		'no active brain to begin with stays none',
		activeAfterDisconnect(undefined, 'o/a', before) === undefined
	);
}

console.log('\nchooseOrg: where a new brain actually gets written');
check('a named handle wins', chooseOrg(daveOrgs, { org: 'Contoso Group' }).org.org_id === 'org2');
check(
	'...over the org the caller is working in',
	chooseOrg(daveOrgs, { org: 'Contoso Group', activeOrgId: 'org1' }).org.org_id === 'org2'
);
check(
	'with no handle, the org the caller is working in wins',
	chooseOrg(daveOrgs, { activeOrgId: 'org2' }).org.org_id === 'org2'
);
check(
	'with neither, the first org the query returned',
	chooseOrg(daveOrgs, {}).org.org_id === 'org1'
);
// The stability the old `LIMIT 1` lacked lives in the QUERY's ORDER BY, not in the
// pick, so it is asserted there: chooseOrg only promises to take the head.
check(
	'...and that order is the oldest org first, deterministically',
	JSON.stringify(daveOrgs.map((o) => o.org.org_id)) === JSON.stringify(['org1', 'org2'])
);
check(
	'an active brain in an org the caller lost access to falls back, not throws',
	chooseOrg(daveOrgs, { activeOrgId: 'org-gone' }).org.org_id === 'org1'
);
check(
	'an unmatched handle throws rather than picking one',
	throws(() => chooseOrg(daveOrgs, { org: 'acme' }))
);
check(
	'an AMBIGUOUS handle throws too (never silently takes the first)',
	throws(() => chooseOrg(daveOrgs, { org: 'org' })),
	'"org" is a substring of both org ids and must not resolve'
);
check(
	'no orgs at all throws',
	throws(() => chooseOrg([], {}))
);

console.log('\nchooseBrain: which brain a read or a write actually lands on');
// chooseOrg's twin, and until it was extracted it was the untested half: the same
// ladder sat inline in a private method on McpSession. It decides the target of
// every read and every write, so it gets the same treatment as the org side.
{
	// Alice reaches the org-visible brain and her own private one, oldest first.
	const aliceBrains = await listAccessibleBrains(db, ['alice']);
	const ids = aliceBrains.map((b) => b.id);
	// Two, not three: Bob's private brain is closed to her even as org owner.
	check('the fixture gives this caller two brains', aliceBrains.length === 2, ids.join(', '));

	check(
		'a named handle wins',
		chooseBrain(aliceBrains, { brain: 'alicep' }).repo_name === 'alicep'
	);
	check(
		'...over the brain the caller is working in',
		chooseBrain(aliceBrains, { brain: 'alicep', activeBrainId: ids[0] }).repo_name === 'alicep'
	);
	check(
		'with no handle, the brain the caller is working in wins',
		chooseBrain(aliceBrains, { activeBrainId: aliceBrains[1].brain_id }).id === ids[1]
	);
	// A pointer written before brains were keyed by id holds "owner/repo".
	check(
		'...and a pointer from before brain_id keys still finds it',
		chooseBrain(aliceBrains, {
			activeBrainId: `${aliceBrains[1].repo_owner}/${aliceBrains[1].repo_name}`
		}).id === ids[1]
	);
	check(
		'a pointer names exactly one brain, and no pointer names none',
		isActiveBrain(aliceBrains[1], aliceBrains[1].brain_id) &&
			!isActiveBrain(aliceBrains[0], aliceBrains[1].brain_id) &&
			!isActiveBrain(aliceBrains[1], undefined)
	);
	// The index key and the handle are different names for the same brain; a
	// context that indexed under the handle would lose its index whenever the
	// handle changes.
	const refs = brainRefs(aliceBrains[1]);
	check(
		'derived state is keyed by brain_id, and the handle is the id',
		refs.brainId === aliceBrains[1].brain_id && refs.activeBrain.id === ids[1],
		JSON.stringify(refs)
	);
	check(
		'with neither, the first brain the query returned',
		chooseBrain(aliceBrains, {}).id === ids[0]
	);
	// The same fallback chooseOrg has: a stale pointer must not strand the caller.
	check(
		'an active brain the caller lost access to falls back rather than throwing',
		chooseBrain(aliceBrains, { activeBrainId: 'northwind/gone' }).id === ids[0]
	);
	check(
		'an unmatched handle throws rather than picking one',
		throws(() => chooseBrain(aliceBrains, { brain: 'nonexistent' }))
	);
	// The case that matters most: silently taking the first of several would write
	// into a brain the caller did not name.
	check(
		'an AMBIGUOUS handle throws too',
		throws(() => chooseBrain(aliceBrains, { brain: 'northwind' })),
		'the org owns both repos, so the handle cannot pick one'
	);
	check(
		'no brains at all throws',
		throws(() => chooseBrain([], {}))
	);
	for (const reachable of [aliceBrains, [aliceBrains[0]]])
		check(
			`an exact call with no handle is refused with ${reachable.length} reachable, and says what to pass`,
			(() => {
				try {
					chooseBrain(reachable, { exact: true, activeBrainId: reachable[0].brain_id });
					return false;
				} catch (e) {
					return /`brain`.*omit `exact`/.test((e as Error).message);
				}
			})()
		);
	check(
		'...and a wrong handle is refused even with one brain',
		throws(() => chooseBrain([aliceBrains[0]], { exact: true, brain: 'nonexistent' }))
	);
	check(
		'...and no brains throws',
		throws(() => chooseBrain([], { exact: true }))
	);
	// A blank handle THROWS rather than falling through to the active brain. That is
	// the behavior the Worker already had and it matches chooseOrg: a caller who
	// passed a `brain` argument asked for a specific one, and quietly acting on a
	// different brain because their string was empty is the silent-wrong-target case
	// this whole function exists to prevent.
	check(
		'a blank handle throws rather than silently falling back to the active brain',
		throws(() => chooseBrain(aliceBrains, { brain: '   ', activeBrainId: ids[1] }))
	);
}

console.log('\nstaticAuth: what a self-hosted deployment resolves to, or is told');
// AUTH_MODE=static is the documented self-hosting entry point, so these errors are
// the first thing a stranger hits when their config is incomplete.
const REPO = { BRAIN_REPO_OWNER: 'acme', BRAIN_REPO_NAME: 'brain' };
check(
	'a token resolves to the token path',
	staticAuth({ ...REPO, GITHUB_TOKEN: 'ghp_x' }).kind === 'token'
);
{
	const a = staticAuth({ ...REPO, GITHUB_APP_INSTALLATION_ID: '42' });
	check(
		'an installation id resolves to the App path, parsed to a number',
		a.kind === 'installation' && a.installationId === 42
	);
}
check(
	'the token wins when both are set, being the more specific act',
	staticAuth({ ...REPO, GITHUB_TOKEN: 'ghp_x', GITHUB_APP_INSTALLATION_ID: '42' }).kind === 'token'
);
check(
	'the repo travels with the choice',
	staticAuth({ ...REPO, GITHUB_TOKEN: 'x' }).owner === 'acme'
);
check(
	'no repo named at all is refused, whatever the credential',
	throws(() => staticAuth({ GITHUB_TOKEN: 'ghp_x' }))
);
check(
	'half a repo is refused too',
	throws(() => staticAuth({ BRAIN_REPO_OWNER: 'acme', GITHUB_TOKEN: 'ghp_x' }))
);
check(
	'a repo with no credential is refused',
	throws(() => staticAuth(REPO))
);
check(
	'a non-numeric installation id is refused here, not at GitHub',
	throws(() => staticAuth({ ...REPO, GITHUB_APP_INSTALLATION_ID: 'not-a-number' }))
);
check(
	'a whitespace-only credential counts as absent',
	throws(() => staticAuth({ ...REPO, GITHUB_TOKEN: '   ' }))
);

console.log('\nresolveOrgForPerson: the whole decision, against the real schema');
// This is what the Worker's orgContext calls. It lives here rather than inline in the
// Worker so the empty case is drivable, because empty is where the subtlety is:
// "brand new" and "your only org is suspended" look identical to listAccessibleOrgs
// and must not produce the same outcome.
const daveIds = await linkedUserIds(db, 'dave-home');
check(
	'a person with no membership anywhere returns null (the caller provisions)',
	(await resolveOrgForPerson(db, ['nobody'])) === null
);
check(
	'someone whose only org is suspended THROWS instead of returning null',
	await rejects(resolveOrgForPerson(db, ['erin'])),
	'a suspension would be provisioned past, replacing their org with a new one'
);
check(
	'a named org resolves across linked identities',
	(await resolveOrgForPerson(db, daveIds, { org: 'Contoso Group' }))?.org.org_id === 'org2'
);
check(
	'an unknown org name throws rather than falling back to a default',
	await rejects(resolveOrgForPerson(db, daveIds, { org: 'acme' })),
	'writing into the wrong org is worse than refusing'
);

// The active-org lookup is a real query in the Worker: it runs only when it can
// change the answer.
let thunkCalls = 0;
const activeOrgId = async () => {
	thunkCalls++;
	return 'org2';
};
check(
	'with no handle, the org the caller is working in wins',
	(await resolveOrgForPerson(db, daveIds, { activeOrgId }))?.org.org_id === 'org2' &&
		thunkCalls === 1
);
thunkCalls = 0;
await resolveOrgForPerson(db, daveIds, { org: 'Contoso Group', activeOrgId });
check('...and is not even asked for when a handle was named', thunkCalls === 0);
thunkCalls = 0;
check(
	'...nor when the person belongs to exactly one org',
	(await resolveOrgForPerson(db, ['dave-home'], { activeOrgId }))?.org.org_id === 'org1' &&
		thunkCalls === 0
);

// ---------------------------------------------------------------------------
// Storage bindings and moving a brain between orgs
// (docs/design/storage-and-tenancy.md). The binding decides which credential
// reads a brain, so it is an access question in the same sense the rule is: a
// wrong installation is a brain that stops opening, or one read through an
// account that was never meant to reach it.

console.log('\nStorage bindings: the migration backfill');
{
	// A database as production had it before 0010, with rows in it, then 0010
	// applied on top. localD1 applies every migration to an EMPTY database, where a
	// backfill has nothing to do and so proves nothing.
	const pre = new DatabaseSync(':memory:');
	replayMigrations(pre, { to: '0010' });
	pre.exec(`
	  INSERT INTO orgs (org_id, name, model, installation_id, brain_owner, created_by, created_at) VALUES
	    ('p1', 'a@example.com', 'platform', 100, 'platform-org', 'u', '2026-01-01'),
	    ('p2', 'b@example.com', 'platform', 100, 'platform-org', 'u', '2026-01-02'),
	    ('c1', 'Acme', 'customer', 200, 'acme', 'u', '2026-01-03');
	  INSERT INTO brains (brain_id, org_id, repo_owner, repo_name) VALUES
	    ('bp1', 'p1', 'platform-org', 'brain-a'),
	    ('bc1', 'c1', 'acme', 'wiki');
	`);
	replayMigrations(pre, { from: '0010', to: '0011' });
	const conns = pre
		.prepare('SELECT connection_id, account, owner_org_id FROM storage_connections ORDER BY 1')
		.all() as { connection_id: string; account: string; owner_org_id: string | null }[];
	check(
		'one connection per installation, however many orgs share it',
		JSON.stringify(conns.map((c) => c.connection_id)) ===
			JSON.stringify(['github-app:100', 'github-app:200'])
	);
	check(
		'the shared platform installation is owned by no org',
		conns.find((c) => c.connection_id === 'github-app:100')?.owner_org_id === null
	);
	check(
		"a customer installation is owned by the customer's org",
		conns.find((c) => c.connection_id === 'github-app:200')?.owner_org_id === 'c1'
	);
	const bound = pre
		.prepare('SELECT brain_id, storage_connection_id FROM brains ORDER BY 1')
		.all() as { brain_id: string; storage_connection_id: string }[];
	check(
		"every existing brain is bound to its org's installation",
		JSON.stringify(bound) ===
			JSON.stringify([
				{ brain_id: 'bc1', storage_connection_id: 'github-app:200' },
				{ brain_id: 'bp1', storage_connection_id: 'github-app:100' }
			])
	);
}

console.log('\nBrain handles: how a brain is named to tools and URLs');
{
	const aliceBrains = await listAccessibleBrains(db, ['alice']);
	const b = aliceBrains.find((x) => x.repo_name === 'alicep')!;
	check(
		'a listed brain is addressed as <name>-<handle>',
		/^[0-9a-f]{6}$/.test(b.handle) && b.id === brainSlug(brainLabel(b), b.handle),
		b.id
	);
	check(
		'exact references use the accessible handle even after a rename',
		chooseBrain(aliceBrains, { exact: true, brain: 'previous-' + b.handle }).brain_id === b.brain_id
	);
	check(
		'exact references cannot use repository names, fuzzy matches or the active brain',
		[b.repo_name, b.repo_owner + '/' + b.repo_name, b.id.slice(0, -1), undefined].every((brain) =>
			throws(() => chooseBrain(aliceBrains, { exact: true, brain, activeBrainId: b.brain_id }))
		)
	);
	check('its full slug names it', matchBrain(aliceBrains, b.id).brain?.brain_id === b.brain_id);
	check(
		'so does the old owner/repo handle, which every earlier link and pointer used',
		matchBrain(aliceBrains, `${b.repo_owner}/${b.repo_name}`).brain?.brain_id === b.brain_id
	);
	check(
		'a slug with a stale name still finds it by its handle',
		matchBrain(aliceBrains, `renamed-since-${b.handle}`).brain?.brain_id === b.brain_id
	);
	check(
		"a handle no brain of the caller's has matches nothing",
		!matchBrain(aliceBrains, 'nothing-9e9e9e').brain
	);

	// A brain written without a handle (an insert path that sets none, or code older
	// than 0012 during a deploy) is given one the first time it is listed, and keeps it.
	sqlite.exec(`UPDATE brains SET handle = NULL WHERE brain_id = '${b.brain_id}'`);
	const again = (await listAccessibleBrains(db, ['alice'])).find((x) => x.brain_id === b.brain_id)!;
	const stored = sqlite.prepare('SELECT handle FROM brains WHERE brain_id = ?').get(b.brain_id) as {
		handle: string | null;
	};
	check(
		'a brain with no handle gets one when listed',
		/^[0-9a-f]{6}$/.test(again.handle) && stored.handle === again.handle,
		JSON.stringify({ again: again.id, stored })
	);
	const third = (await listAccessibleBrains(db, ['alice'])).find((x) => x.brain_id === b.brain_id)!;
	check('...and keeps it', third.handle === again.handle);
	await assignBrainHandle(db, b.brain_id);
	check(
		'assigning again never replaces a handle a URL may already carry',
		(
			sqlite.prepare('SELECT handle FROM brains WHERE brain_id = ?').get(b.brain_id) as {
				handle: string;
			}
		).handle === again.handle
	);
}

console.log('\nOrgs name their storage: the 0013 backfill');
{
	// Production's shape before 0013: orgs carrying their installation, 0010's
	// connections, and a single-user org whose brain reads through a token.
	const pre = new DatabaseSync(':memory:');
	replayMigrations(pre, { to: '0013' });
	pre.exec(`
	  INSERT INTO orgs (org_id, name, model, installation_id, brain_owner, created_by) VALUES
	    ('p1', 'a@example.com', 'platform', 100, 'platform-org', 'u'),
	    ('c1', 'Acme', 'customer', 200, 'acme', 'u'),
	    ('static', 'Personal', 'platform', 0, 'solo', 'u'),
	    ('c2', 'Beta', 'customer', 400, 'beta', 'u');
	  INSERT INTO storage_connections (connection_id, provider, kind, external_id, account, owner_org_id) VALUES
	    ('github-app:100', 'github', 'github-app-installation', '100', 'platform-org', NULL),
	    ('github-app:200', 'github', 'github-app-installation', '200', 'acme', 'c1'),
	    ('github-token:env', 'github', 'github-token', 'env', 'solo', 'static');
	  INSERT INTO brains (brain_id, org_id, repo_owner, repo_name, storage_connection_id) VALUES
	    ('b-solo', 'static', 'solo', 'notes', 'github-token:env');
	  INSERT INTO tenants (gh_user_id, installation_id, brain_owner, brain_repo) VALUES
	    (1, 100, 'platform-org', 'brain-old');
	`);
	replayMigrations(pre, { from: '0013', to: '0014' });
	const defaults = pre
		.prepare('SELECT org_id, default_connection_id AS conn FROM orgs ORDER BY org_id')
		.all() as { org_id: string; conn: string | null }[];
	check(
		'every org names its storage: its installation, or for a token deployment its brain’s',
		JSON.stringify(defaults) ===
			JSON.stringify([
				{ org_id: 'c1', conn: 'github-app:200' },
				{ org_id: 'c2', conn: 'github-app:400' },
				{ org_id: 'p1', conn: 'github-app:100' },
				{ org_id: 'static', conn: 'github-token:env' }
			]),
		JSON.stringify(defaults)
	);
	const late = pre
		.prepare('SELECT owner_org_id, account FROM storage_connections WHERE connection_id = ?')
		.get('github-app:400') as { owner_org_id: string; account: string } | undefined;
	check(
		'an org created after 0010 with no brain yet gets its connection recorded, owned as 0010 would',
		late?.owner_org_id === 'c2' && late?.account === 'beta',
		JSON.stringify(late)
	);
	check(
		'a token deployment gets no installation-0 connection',
		!pre.prepare('SELECT 1 FROM storage_connections WHERE connection_id = ?').get('github-app:0')
	);
	check(
		'the tenants table of the removed GitHub sign-in is gone',
		!pre.prepare(`SELECT name FROM sqlite_master WHERE type = 'table' AND name = 'tenants'`).get()
	);
	replayMigrations(pre, { from: '0014', to: '0015' });
	check(
		'...and 0014 removes its identity bridge, github_links, with its index',
		!pre
			.prepare(
				`SELECT name FROM sqlite_master WHERE name IN ('github_links', 'github_links_user_idx')`
			)
			.get()
	);
}

console.log('\n0017: private brains keep someone who can open them');
{
	const pre = new DatabaseSync(':memory:');
	replayMigrations(pre, { to: '0017' });
	pre.exec(`
	  INSERT INTO orgs (org_id, name, model, installation_id, brain_owner, created_by, created_at)
	    VALUES ('o', 'Acme', 'customer', 1, 'acme', 'own', '2026-01-01');
	  INSERT INTO app_users (user_id, email) VALUES
	    ('own', 'own@example.com'), ('mem', 'mem@example.com'), ('gone', 'gone@example.com');
	  INSERT INTO memberships (org_id, user_id, role) VALUES ('o', 'own', 'owner'), ('o', 'mem', 'editor');
	  INSERT INTO brains (brain_id, org_id, repo_owner, repo_name, visibility, created_by) VALUES
	    ('b-made',    'o', 'acme', 'made',    'private', 'mem'),
	    ('b-left',    'o', 'acme', 'left',    'private', 'gone'),
	    ('b-seeded',  'o', 'acme', 'seeded',  'private', NULL),
	    ('b-shared',  'o', 'acme', 'shared',  'private', NULL),
	    ('b-open',    'o', 'acme', 'open',    'org',     NULL);
	  INSERT INTO brain_memberships (brain_id, user_id, role) VALUES ('b-shared', 'mem', 'viewer');
	`);
	replayMigrations(pre, { from: '0017', to: '0018' });
	const grants = (brainId: string) =>
		(
			pre
				.prepare('SELECT user_id, role FROM brain_memberships WHERE brain_id = ? ORDER BY user_id')
				.all(brainId) as { user_id: string; role: string }[]
		)
			.map((g) => `${g.user_id}:${g.role}`)
			.join(',');
	check(
		'a member who created a private brain gets admin on it',
		grants('b-made') === 'mem:admin',
		grants('b-made')
	);
	check(
		'a creator who left the org gets nothing, and the owner is not added',
		grants('b-left') === '',
		grants('b-left')
	);
	check(
		'a private brain with no creator and no grant goes to the org owners',
		grants('b-seeded') === 'own:admin',
		grants('b-seeded')
	);
	check(
		'one that already has a grant is left private from the owners',
		grants('b-shared') === 'mem:viewer',
		grants('b-shared')
	);
	check('an org-visible brain gets no grants', grants('b-open') === '', grants('b-open'));
}

console.log('\nStorage bindings: which credential reads a brain');
{
	const { db, sqlite } = localD1();
	sqlite.exec(`
	  INSERT INTO orgs (org_id, name, model, installation_id, brain_owner, created_by, created_at) VALUES
	    ('lab', 'The Lab', 'customer', 1, 'lab-gh', 'jo', '2026-01-01'),
	    ('cli', 'Client Co', 'hosted', 9, 'platform-org', 'jo', '2026-01-02');
	  INSERT INTO app_users (user_id, email) VALUES
	    ('jo', 'jo@example.com'), ('li', 'li@example.com'), ('max', 'max@example.com'),
	    ('cy', 'cy@example.com'), ('ed', 'ed@example.com');
	  INSERT INTO memberships (org_id, user_id, role) VALUES
	    ('lab', 'jo', 'owner'), ('lab', 'li', 'admin'), ('lab', 'max', 'editor'),
	    ('cli', 'jo', 'admin'), ('cli', 'cy', 'editor');
	  INSERT INTO storage_connections (connection_id, provider, kind, external_id, account, owner_org_id)
	    VALUES ('github-app:1', 'github', 'github-app-installation', '1', 'lab-gh', 'lab');
	  INSERT INTO brains (brain_id, org_id, repo_owner, repo_name, name, visibility, created_at,
	                      storage_connection_id) VALUES
	    ('b-bound',   'lab', 'lab-gh', 'client-wiki', 'Client Wiki', 'private', '2026-02-01', 'github-app:1'),
	    ('b-unbound', 'lab', 'lab-gh', 'client-desk', 'Client Desk', 'org',     '2026-02-02', NULL);
	  INSERT INTO brain_memberships (brain_id, user_id, role) VALUES
	    ('b-bound', 'jo', 'admin'), ('b-bound', 'max', 'admin'), ('b-bound', 'ed', 'viewer');
	  INSERT INTO invitations (invite_id, org_id, email, role, invited_by, token_hash, expires_at,
	                           brain_id, accepted_at) VALUES
	    ('i-open', 'lab', 'new@example.com', 'viewer', 'jo', '', '2099-01-01', 'b-bound', NULL),
	    ('i-done', 'lab', 'old@example.com', 'viewer', 'jo', '', '2099-01-01', 'b-bound', '2026-03-01');
	`);
	const brainFor = async (user: string, brainId: string) =>
		(await listAccessibleBrains(db, [user])).find((b) => b.brain_id === brainId);

	check(
		"a bound brain is read through its binding's installation",
		(await brainFor('jo', 'b-bound'))?.installation_id === 1 &&
			(await brainFor('jo', 'b-bound'))?.storage_account === 'lab-gh'
	);
	// No fallback to the org's installation: a brain is read through its binding or
	// not at all, so a moved brain can never silently switch credentials.
	check(
		'a brain with no binding is not listed, rather than read through its org',
		!(await brainFor('jo', 'b-unbound'))
	);

	console.log('\nMoving a brain: who reaches it afterwards (planBrainMove)');
	const people = await loadMovePeople(db, { brainId: 'b-bound', fromOrgId: 'lab', toOrgId: 'cli' });
	const plan = planBrainMove({ visibility: 'private', readOnly: false, people });
	const of = (u: string) => plan.find((c) => c.user_id === u);
	check(
		'an admin of the org it leaves, with no grant, never reached the private brain: not listed',
		of('li') === undefined
	);
	check(
		'a grant holder who is not in the new org becomes a guest, capped at editor',
		of('max')?.outcome === 'changed' &&
			of('max')?.before === 'admin' &&
			of('max')?.after === 'editor' &&
			of('max')?.afterVia === 'guest'
	);
	check(
		'the caller keeps admin through their grant, which moves with the brain',
		of('jo')?.outcome === 'unchanged' &&
			of('jo')?.after === 'admin' &&
			of('jo')?.afterVia === 'grant'
	);
	check('a member of the new org does NOT gain a private brain', of('cy') === undefined);
	check(
		'a guest with a viewer grant is a guest on both sides: unchanged',
		of('ed')?.outcome === 'unchanged' && of('ed')?.after === 'viewer'
	);
	const orgVisible = planBrainMove({
		visibility: 'org',
		readOnly: false,
		people: await loadMovePeople(db, { brainId: 'b-unbound', fromOrgId: 'lab', toOrgId: 'cli' })
	});
	check(
		'on an org-visible brain, a member of the new org gains it at their org role',
		orgVisible.find((c) => c.user_id === 'cy')?.outcome === 'gains' &&
			orgVisible.find((c) => c.user_id === 'cy')?.after === 'editor'
	);
	check(
		'...and a member of the old org who is not in the new one loses it',
		orgVisible.find((c) => c.user_id === 'max')?.outcome === 'loses'
	);
	check('losses sort first, so the preview leads with them', orgVisible[0].outcome === 'loses');
	check(
		'a read-only brain stays capped at viewer on both sides',
		planBrainMove({ visibility: 'org', readOnly: true, people }).every(
			(c) => !c.after || c.after === 'viewer'
		)
	);

	console.log('\nMoving a brain: the preview (describeMove)');
	const text = describeMove({
		brain: 'Client Wiki',
		from: 'The Lab',
		to: 'Client Co',
		storageAccount: 'lab-gh on GitHub',
		changes: plan,
		pendingInvites: 1
	});
	check(
		'says storage stays where it is, and where that is',
		text.includes('Storage stays where it is: lab-gh on GitHub')
	);
	check('names the guest cap', text.includes('max@example.com: Admin → Editor (guest'));
	check(
		'names the loss',
		describeMove({
			brain: 'Client Desk',
			from: 'The Lab',
			to: 'Client Co',
			storageAccount: 'lab-gh on GitHub',
			changes: orgVisible,
			pendingInvites: 0
		}).includes('li@example.com: Admin → no access')
	);
	check('says the pending invitation moves', text.includes('1 pending invitation moves with it'));
	check(
		'ends by saying nothing has changed yet',
		text.includes('Nothing has changed yet') && text.trimEnd().endsWith('confirm: true to move it.')
	);

	console.log('\nMoving a brain: the statements (moveBrain)');
	await moveBrain(db, { brainId: 'b-unbound', toOrgId: 'cli' });
	check(
		"a brain with no binding is not read through its new org's installation: it is not listed",
		!(await brainFor('jo', 'b-unbound')),
		'with a fallback, it would resolve through the destination org (installation 9), which cannot reach it'
	);
	await moveBrain(db, { brainId: 'b-bound', toOrgId: 'cli' });
	const row = sqlite
		.prepare('SELECT org_id, storage_connection_id FROM brains WHERE brain_id = ?')
		.get('b-bound') as { org_id: string; storage_connection_id: string };
	check(
		'an already-bound brain keeps its binding',
		row.org_id === 'cli' && row.storage_connection_id === 'github-app:1'
	);
	check(
		"...and is read through it, not through its new org's installation",
		(await brainFor('jo', 'b-bound'))?.installation_id === 1 &&
			(await brainFor('jo', 'b-bound'))?.storage_account === 'lab-gh'
	);
	const inv = sqlite
		.prepare('SELECT invite_id, org_id FROM invitations WHERE brain_id = ? ORDER BY 1')
		.all('b-bound') as { invite_id: string; org_id: string }[];
	check(
		'a pending brain invite moves with the brain; an accepted one is history and stays',
		JSON.stringify(inv) ===
			JSON.stringify([
				{ invite_id: 'i-done', org_id: 'lab' },
				{ invite_id: 'i-open', org_id: 'cli' }
			])
	);
	check(
		'grants survive the move: the guest still reaches it, capped',
		(await brainFor('max', 'b-bound'))?.role === 'editor' &&
			(await brainFor('max', 'b-bound'))?.org_role === null
	);
	check(
		"the old org's admin no longer reaches it",
		(await brainFor('li', 'b-bound')) === undefined
	);
}

console.log('\nCreating orgs: a customer org from a GitHub install (connectCustomerOrg)');
{
	const { db, sqlite } = localD1();
	sqlite.exec(`INSERT INTO app_users (user_id, email) VALUES ('ann', 'ann@example.com');`);
	const first = await connectCustomerOrg(db, {
		userId: 'ann',
		installationId: 55,
		orgLogin: 'acme-gh',
		name: 'Acme Corp'
	});
	const org = (await getOrgById(db, first.orgId))!;
	check(
		'takes the name chosen in create_org, and the GitHub login as its storage account',
		first.created &&
			org.name === 'Acme Corp' &&
			org.model === 'customer' &&
			(await orgStorage(db, org)).account === 'acme-gh'
	);
	check(
		'its default connection is its installation',
		org.default_connection_id === 'github-app:55'
	);
	const conn = sqlite
		.prepare('SELECT owner_org_id, account FROM storage_connections WHERE connection_id = ?')
		.get('github-app:55') as { owner_org_id: string; account: string } | undefined;
	check(
		'owns the connection its installation makes, so it may list and adopt through it',
		conn?.owner_org_id === first.orgId && conn?.account === 'acme-gh'
	);
	const again = await connectCustomerOrg(db, {
		userId: 'ann',
		installationId: 55,
		orgLogin: 'acme-gh',
		name: 'Something Else'
	});
	check(
		're-installing adopts the same org and does not rename it',
		!again.created &&
			again.orgId === first.orgId &&
			(sqlite.prepare('SELECT COUNT(*) AS n FROM orgs').get() as { n: number }).n === 1 &&
			(sqlite.prepare('SELECT name FROM orgs').get() as { name: string }).name === 'Acme Corp'
	);
	const bare = await connectCustomerOrg(db, {
		userId: 'ann',
		installationId: 56,
		orgLogin: 'beta-gh'
	});
	check(
		'with no chosen name (an install not started from create_org), it is named after the login',
		(sqlite.prepare('SELECT name FROM orgs WHERE org_id = ?').get(bare.orgId) as { name: string })
			.name === 'beta-gh'
	);
}

console.log('\nA single-user (static) deployment runs the org model (ensureStaticTenant)');
{
	const { db, sqlite } = localD1();
	const count = (t: string) =>
		(sqlite.prepare(`SELECT COUNT(*) AS n FROM ${t}`).get() as { n: number }).n;
	const reach = async () => listAccessibleBrains(db, [STATIC_USER_ID]);

	await ensureStaticTenant(db, { owner: 'solo', repo: 'notes', credential: { kind: 'token' } });
	const [b] = await reach();
	check(
		'the operator reaches exactly the configured brain, as owner',
		(await reach()).length === 1 &&
			(b && repoOf(b)) === 'solo/notes' &&
			b.role === 'owner' &&
			b.org_role === 'owner'
	);
	check(
		"whoami reports the operator's single org",
		JSON.stringify(
			(await listOrgMemberships(db, [STATIC_USER_ID])).map((o) => [o.orgId, o.role])
		) === JSON.stringify([['static', 'owner']])
	);
	check(
		'it is read through the token, not an installation',
		credentialFor(b).kind === 'token' && b.storage_kind === GITHUB_TOKEN_KIND
	);
	const secretFree = sqlite
		.prepare('SELECT external_id FROM storage_connections WHERE connection_id = ?')
		.get('github-token:env') as { external_id: string };
	check(
		'the connection names where the token lives and never holds it',
		secretFree.external_id === 'env'
	);
	const staticOrg = () => getOrgById(db, 'static');
	check(
		"the org's own storage is that connection too, so org-scope work reads through the token",
		(await staticOrg())?.default_connection_id === 'github-token:env' &&
			credentialForConnection(await orgStorage(db, (await staticOrg())!)).kind === 'token'
	);

	await ensureStaticTenant(db, { owner: 'solo', repo: 'notes', credential: { kind: 'token' } });
	check(
		'writing it again changes nothing: one org, one member, one brain',
		count('orgs') === 1 && count('memberships') === 1 && count('brains') === 1
	);

	await ensureStaticTenant(db, {
		owner: 'solo',
		repo: 'journal',
		credential: { kind: 'installation', installationId: 42 }
	});
	const after = await reach();
	check(
		'config is the truth: a new repo REPLACES the old brain rather than sitting beside it',
		after.length === 1 && repoOf(after[0]) === 'solo/journal',
		after.map((x) => repoOf(x)).join()
	);
	const cred = credentialFor(after[0]);
	check(
		"...and the org's default connection follows it",
		(await staticOrg())?.default_connection_id === 'github-app:42'
	);
	check(
		'...and a new credential is picked up: now the App installation',
		cred.kind === 'installation' && cred.installationId === 42
	);

	// A database that already had a row for the repo (an oauth deployment turned
	// single-user, say): the unique (owner, repo) constraint must not fail the batch.
	const { db: db2, sqlite: sqlite2 } = localD1();
	sqlite2.exec(`
	  INSERT INTO orgs (org_id, name, model, installation_id, brain_owner, created_by)
	    VALUES ('old', 'Old', 'customer', 5, 'solo', 'x');
	  INSERT INTO brains (brain_id, org_id, repo_owner, repo_name) VALUES ('b-legacy-id', 'old', 'solo', 'notes');
	`);
	const failure = await errorOf(() =>
		ensureStaticTenant(db2, { owner: 'solo', repo: 'notes', credential: { kind: 'token' } })
	);
	const reached = await listAccessibleBrains(db2, [STATIC_USER_ID]);
	check(
		'an existing row for the configured repo is adopted, not a constraint failure',
		failure === null && reached.length === 1 && reached[0].brain_id === 'b-legacy-id',
		String(failure)
	);
}

console.log('\nchooseBrainStorage: where a new brain goes');
{
	const base = { platformOwned: true, canHold: true };
	const where = (o: Parameters<typeof chooseBrainStorage>[0]) => {
		const c = chooseBrainStorage(o);
		return 'storage' in c ? c.storage : `problem: ${c.problem}`;
	};
	check(
		'an org on platform-owned storage gets a brain the deployment holds',
		where(base) === 'isomorphic'
	);
	check(
		'an org that connected its own GitHub account gets a repository there',
		where({ ...base, platformOwned: false }) === 'github'
	);
	check(
		'what the caller asks for wins, in either kind of org',
		where({ ...base, requested: 'github' }) === 'github' &&
			where({ ...base, platformOwned: false, requested: 'isomorphic' }) === 'isomorphic'
	);
	check(
		'a deployment with no files objects falls back to GitHub by default',
		where({ ...base, canHold: false }) === 'github'
	);
	check(
		'...and refuses a caller who asked for storage it does not have',
		where({ ...base, canHold: false, requested: 'isomorphic' }).startsWith('problem:')
	);
}

console.log('\ncredentialFor: which credential reads a brain');
check(
	'a row with no storage kind: the installation id it carries',
	JSON.stringify(credentialFor({ storage_kind: null, installation_id: 7 })) ===
		JSON.stringify({ kind: 'installation', installationId: 7 })
);
check(
	'an installation binding: that installation',
	JSON.stringify(credentialFor({ storage_kind: 'github-app-installation', installation_id: 9 })) ===
		JSON.stringify({ kind: 'installation', installationId: 9 })
);
check(
	'a token binding: the token, whatever installation id the row carries',
	credentialFor({ storage_kind: 'github-token', installation_id: 0 }).kind === 'token'
);
check(
	"an org's connection: its installation, read off the connection's external id",
	JSON.stringify(
		credentialForConnection({ kind: 'github-app-installation', external_id: '77' })
	) === JSON.stringify({ kind: 'installation', installationId: 77 })
);
{
	const { db } = localD1();
	const message = await errorOf(() =>
		orgStorage(db, { org_id: 'o-bare', default_connection_id: null })
	);
	check(
		'an org with no default connection is an error, never a guess at an installation',
		message?.includes('no storage connection') === true,
		String(message)
	);
}

// ---------------------------------------------------------------------------
console.log('\nforgetting a brain: what disconnect deletes, and what it keeps');
// ---------------------------------------------------------------------------
// brain_id is derived from the repo name, so a row left behind re-attaches to the
// next brain on the same repo, from any org. These checks seed one row in EVERY
// table with a brain_id column, generically from the live schema, so a table added
// later is covered without editing this section.
{
	const { db: fdb, sqlite: f } = localD1();
	f.exec(`
	  INSERT INTO orgs (org_id, name, model, installation_id, brain_owner, created_by, created_at)
	    VALUES ('fo', 'Acme', 'customer', 1, 'acme', 'u1', '2026-01-01');
	  INSERT INTO app_users (user_id, email, name) VALUES ('u1', 'u1@example.com', 'U1');
	  INSERT INTO brains (brain_id, org_id, repo_owner, repo_name, name, visibility, created_at) VALUES
	    ('b-gone', 'fo', 'acme', 'gone', 'Gone', 'private', '2026-01-01'),
	    ('b-live', 'fo', 'acme', 'live', 'Live', 'private', '2026-01-01');
	`);
	type Col = { name: string; type: string; notnull: number; dflt_value: unknown };
	const columns = (t: string) => f.prepare(`SELECT * FROM pragma_table_info(?)`).all(t) as Col[];
	const tables = (
		f.prepare(`SELECT name FROM sqlite_master WHERE type = 'table'`).all() as { name: string }[]
	)
		.map((r) => r.name)
		.filter((t) => t !== 'brains' && columns(t).some((c) => c.name === 'brain_id'));
	const listed = new Set<string>([...BRAIN_PURGED_TABLES, ...BRAIN_KEPT_TABLES]);
	const unlisted = tables.filter((t) => !listed.has(t));
	check(
		'every table with a brain_id is listed as purged or kept',
		unlisted.length === 0,
		`unlisted: ${unlisted.join(', ')} (add it to src/lib/brain-forget.ts)`
	);
	const missing = [...listed].filter((t) => !tables.includes(t));
	check('every listed table exists', missing.length === 0, `missing: ${missing.join(', ')}`);
	const linked = tables.filter((t) =>
		(
			f.prepare(`SELECT "table" FROM pragma_foreign_key_list(?)`).all(t) as { table: string }[]
		).some((k) => k.table === 'brains')
	);
	const purgedUnlinked = BRAIN_PURGED_TABLES.filter((t) => !linked.includes(t));
	check(
		'BRAIN_UNLINKED_TABLES is exactly the purged tables with no foreign key to brains',
		purgedUnlinked.length === BRAIN_UNLINKED_TABLES.length &&
			purgedUnlinked.every((t) => (BRAIN_UNLINKED_TABLES as readonly string[]).includes(t))
	);

	let seq = 0;
	const seed = (table: string, brainId: string) => {
		const cols = columns(table).filter(
			(c) => c.name === 'brain_id' || (c.notnull && c.dflt_value === null)
		);
		const vals = cols.map((c) => {
			if (c.name === 'brain_id') return brainId;
			if (c.name === 'org_id') return 'fo';
			if (c.name === 'user_id' || c.name.endsWith('_by')) return 'u1';
			if (c.name === 'role') return 'viewer';
			seq += 1;
			return /INT|REAL|NUM/i.test(c.type) ? seq : `v${seq}`;
		});
		f.prepare(
			`INSERT INTO ${table} (${cols.map((c) => c.name).join(', ')}) VALUES (${cols.map(() => '?').join(', ')})`
		).run(...(vals as []));
	};
	const count = (table: string, brainId: string) =>
		(
			f.prepare(`SELECT COUNT(*) AS n FROM ${table} WHERE brain_id = ?`).get(brainId) as {
				n: number;
			}
		).n;
	const liveIntact = () => tables.every((t) => count(t, 'b-live') === 1);
	// Residue from before the fix: rows under an id no brain holds. Only the unlinked
	// tables can hold it; the others reference brains.
	const seedResidue = (brainId: string) => BRAIN_UNLINKED_TABLES.forEach((t) => seed(t, brainId));
	for (const t of tables) {
		seed(t, 'b-gone');
		seed(t, 'b-live');
	}

	// What another brain holds about the one going away, and about one that stays.
	for (const about of ['b-gone', 'b-live']) {
		f.prepare(
			`INSERT INTO review_findings
			   (brain_id, key, kind, paths, headline, evidence, page_shas, run_id, created_at,
			    updated_at, other_brain_id, other_path, other_sha)
			 VALUES ('b-third', ?, 'conflict', '[]', 'h', '[]', '{}', 'r', 1, 1, ?, 'p.md', 's')`
		).run(`conflict:${about}`, about);
		f.prepare(
			`INSERT INTO brain_passes
			   (brain_id, kind, run_id, status, counters, started_at, updated_at, other_brain_id)
			 VALUES ('b-third', ?, 'r', 'done', '{}', 1, 1, ?)`
		).run(`consolidation:${about}`, about);
		f.prepare(
			`INSERT INTO brain_pass_items (brain_id, kind, item, fingerprint, checked_at, other_brain_id)
			 VALUES ('b-third', 'consolidation:all', ?, 'fp', 1, ?)`
		).run(`pair with ${about}`, about);
	}
	const referencing = tables.filter((t) => columns(t).some((c) => c.name === 'other_brain_id'));
	check(
		'every table that names a second brain is listed as referencing',
		referencing.length === BRAIN_REFERENCING_TABLES.length &&
			referencing.every((t) => (BRAIN_REFERENCING_TABLES as readonly string[]).includes(t)),
		`with the column: ${referencing.join(', ')} (list it in src/lib/brain-forget.ts)`
	);
	const about = (table: string, column: string, value: string) =>
		(
			f.prepare(`SELECT COUNT(*) AS n FROM ${table} WHERE ${column} = ?`).get(value) as {
				n: number;
			}
		).n;

	// invitations and brain_memberships carry a foreign key to brains, so this batch
	// fails outright unless they are purged before the brains row.
	await forgetBrain(fdb, 'b-gone');
	check(
		'forgetBrain deletes what other brains hold about it: findings quoting it and checks against it',
		BRAIN_REFERENCING_TABLES.every((t) => about(t, 'other_brain_id', 'b-gone') === 0)
	);
	check(
		'...and leaves what they hold about a brain that stays',
		BRAIN_REFERENCING_TABLES.every((t) => about(t, 'other_brain_id', 'b-live') === 1)
	);
	const left = BRAIN_PURGED_TABLES.filter((t) => count(t, 'b-gone') > 0);
	check(
		'forgetBrain deletes its rows in every purged table, pending brain invites included',
		left.length === 0,
		`left: ${left.join(', ')}`
	);
	check(
		'...and the brains row',
		f.prepare(`SELECT 1 FROM brains WHERE brain_id = 'b-gone'`).get() === undefined
	);
	check(
		'...keeps the usage and feedback rows',
		BRAIN_KEPT_TABLES.every((t) => count(t, 'b-gone') === 1)
	);
	check('...and touches no other brain', liveIntact());

	seedResidue('brain-acme-old');
	await createBrain(fdb, {
		brain_id: 'brain-acme-old',
		org_id: 'fo',
		repo_owner: 'acme',
		repo_name: 'old'
	});
	check(
		"createBrain starts a reconnected repo empty, not with an earlier brain's rows",
		BRAIN_UNLINKED_TABLES.every((t) => count(t, 'brain-acme-old') === 0)
	);
	await createBrain(fdb, {
		brain_id: 'b-live',
		org_id: 'fo',
		repo_owner: 'acme',
		repo_name: 'live'
	});
	check('...and clears nothing under an id a live brain holds', liveIntact());

	// A name a brain holds stays taken whether or not a repository still exists for it.
	check(
		'brainNameTaken: a repository a brain holds, in any letter case',
		(await brainNameTaken(fdb, 'acme', 'old')) && (await brainNameTaken(fdb, 'ACME', 'Old'))
	);
	check(
		'brainNameTaken: a different repository whose name derives the same brain id',
		brainIdFor('acme-old', 'x') === brainIdFor('acme', 'old-x') &&
			(await createBrain(fdb, {
				brain_id: brainIdFor('acme', 'old-x'),
				org_id: 'fo',
				repo_owner: 'acme',
				repo_name: 'old-x'
			})) &&
			(await brainNameTaken(fdb, 'acme-old', 'x'))
	);
	check(
		'brainNameTaken: a repository held under an id not derived from it, in any letter case',
		await brainNameTaken(fdb, 'ACME', 'Live')
	);
	check('brainNameTaken: a free name is free', !(await brainNameTaken(fdb, 'acme', 'unused')));
	check(
		'createBrain says when it wrote nothing: the repository is held',
		!(await createBrain(fdb, {
			brain_id: 'brain-other-id',
			org_id: 'fo',
			repo_owner: 'acme',
			repo_name: 'old'
		}))
	);
	check(
		'createBrain says when it wrote nothing: the id is held by another repository',
		!(await createBrain(fdb, {
			brain_id: brainIdFor('acme-old', 'x'),
			org_id: 'fo',
			repo_owner: 'acme-old',
			repo_name: 'x'
		}))
	);

	// The migration that deletes what earlier disconnects left behind.
	// Only tables in the pre-0025 schema could have residue at the time.
	const pre = new DatabaseSync(':memory:');
	replayMigrations(pre, { to: '0025' });
	const then = new Set(
		pre
			.prepare("SELECT name FROM sqlite_master WHERE type='table'")
			.all()
			.map((row) => row.name)
	);
	pre.close();
	const unlinkedThen = BRAIN_UNLINKED_TABLES.filter((t) => then.has(t));
	unlinkedThen.forEach((t) => seed(t, 'b-older'));
	const sweep = readFileSync(
		new URL('../migrations/0025_purge_orphaned_brain_rows.sql', import.meta.url),
		'utf8'
	);
	check(
		'0025 covers every purged table present at the time',
		BRAIN_PURGED_TABLES.filter((t) => then.has(t)).every((t) => sweep.includes(`DELETE FROM ${t}`))
	);
	f.exec(sweep);
	check(
		'0025 deletes orphaned rows',
		unlinkedThen.every((t) => count(t, 'b-older') === 0)
	);
	check('...and leaves live brains alone', liveIntact());
}

// A static deployment whose config moves to another repo drops the old brain, and
// its rows go with it in the same batch.
{
	const { db: sdb, sqlite: s2 } = localD1();
	const cred = { kind: 'token' as const };
	await ensureStaticTenant(sdb, { owner: 'acme', repo: 'first', credential: cred });
	s2.exec(`INSERT INTO brain_pages (brain_id, path, title, blob_sha, content)
	         VALUES ('brain-acme-first', 'a.md', 'A', 'sha', 'text')`);
	await ensureStaticTenant(sdb, { owner: 'acme', repo: 'second', credential: cred });
	check(
		"static config change deletes the old brain's index",
		s2.prepare(`SELECT 1 FROM brain_pages WHERE brain_id = 'brain-acme-first'`).get() === undefined
	);
}

done();
