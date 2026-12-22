// Member-management tools: the org-admin surface for the roster.
//
// One roster tool, two audiences: `members` both opens the interactive roster in
// the Isomorphic app (MCP Apps / SEP-1865, where an admin gets inline role dropdowns
// and an invite box) AND returns the roster as text, so the user can say "who's on
// my team?" and the model can reason over it. The mutations (`invite_member` /
// `set_member_role` / `remove_member`) are conversational; the app drives edits by
// calling them back through the host, riding the same OAuth token.
//
// Authorization (enforced here, not in the lib):
//   • Reading the roster is open to any member (viewer+).
//   • Mutations require ORG admin+ (getContext({ requiresOrg: 'admin' })), and the
//     `Org` matters: `requires` is the caller's role on the resolved BRAIN, which
//     someone can hold by having had a single brain shared with them. Gating the
//     roster on that would let one brain share confer the whole organization. Read
//     ctx.orgRole here, never ctx.role. See docs/design/brain-level-permissions.md.
//   • Lockout-proof guardrails: the OWNER role is never assignable, never
//     removable, and never demotable through these tools, so every org keeps one
//     recoverable super-user. An actor can't edit or remove THEMSELVES (the owner
//     can always fix a mistake), and can't grant a role above their own.
//
// Scope: everything is bound to the caller's resolved org (ctx.orgId). Single-tenant
// deployments do not register these tools (`hasOrgModel` in worker.ts); requireOrg's
// "organization accounts only" error is the backstop if one is reached without an org.

import type { McpServer } from '@modelcontextprotocol/server';
import { registerAppTool } from '@modelcontextprotocol/ext-apps/server';
import { z } from 'zod';
import type { BrainContext } from './brain-context.ts';
import { BRAIN_APP_URI } from './apps.ts';
import {
	type TenantOpts,
	type Role,
	type Member,
	type Invite,
	listMembers,
	listPendingInvites,
	getMemberRole,
	getAppUserByEmail,
	addMembership,
	setMemberRole,
	removeMembership,
	deleteUserBrainGrantsInOrg,
	createInvitation,
	revokeInvite,
	roleAtLeast,
	roleLabel,
	parseRole
} from '../lib/orgs.ts';
import { brainArgFor, fail } from './shared.ts';
import type { MembersWire } from '../lib/tool-payloads.ts';
import { toolAnnotations } from '../lib/tool-annotations.ts';

// Member tools are org-scoped; the org follows the selected brain, so `brain` picks
// which brain's org roster to act on (defaults to the active brain).
const brainArg = brainArgFor(
	"Which brain's organization to target (name/handle). Defaults to the active brain."
);

// Resolve the org scope, or throw the caller-facing "org accounts only" error. The
// product-native (authjs) path always sets both; the single-tenant paths never do.
// The single place "this caller belongs to an organization" is established, which is
// why the org ROLE comes back through it too. `ctx.orgRole` is null for a caller who
// holds no membership in the org that owns the brain they reached, so none of the
// ceilings below have anything to compare against. Narrowing it here rather than at
// each use means a new member tool cannot forget.
//
// In practice the `requiresOrg: 'admin'` gate on every mutation rejects such a caller
// first. This is the backstop for the day one of those gates is relaxed.
function requireOrg(ctx: BrainContext): {
	orgId: string;
	actorUserId: string;
	orgRole: Role;
} {
	if (!ctx.orgId || !ctx.actorUserId) {
		throw new Error(
			'Member management is only available for organization accounts (this connection is a single-tenant install).'
		);
	}
	if (!ctx.orgRole) {
		throw new Error('You are not a member of this organization, so you cannot manage it.');
	}
	return { orgId: ctx.orgId, actorUserId: ctx.actorUserId, orgRole: ctx.orgRole };
}

// The roster payload shared by every member tool's structuredContent, so the app
// renders identically whether it was opened (members) or refreshed after a
// mutation. `me` lets the UI gate affordances (admin+ manages; you can't edit your
// own row) without a second round-trip.
async function roster(ctx: BrainContext, orgId: string, actorUserId: string): Promise<MembersWire> {
	const { orgRole } = requireOrg(ctx);
	const [members, invites] = await Promise.all([
		listMembers(ctx.db, orgId),
		listPendingInvites(ctx.db, orgId)
	]);
	return {
		view: 'members' as const,
		members,
		invites,
		me: { user_id: actorUserId, role: orgRole },
		activeBrain: ctx.activeBrain
	};
}

// Plain-text roster for non-UI hosts (Claude Code, Inspector) and as the readable
// summary the model narrates back.
function rosterText(members: Member[], invites: Invite[]): string {
	const lines = members.map((m) => {
		const who = m.name ? `${m.name} <${m.email}>` : m.email;
		return `- ${who} — ${roleLabel(m.role)}`;
	});
	let text = members.length ? `Members (${members.length}):\n${lines.join('\n')}` : 'No members.';
	if (invites.length) {
		text +=
			`\n\nPending invites (${invites.length}):\n` +
			invites.map((i) => `- ${i.email} — ${roleLabel(i.role)} (invited)`).join('\n');
	}
	return text;
}

export function registerMemberTools(
	server: McpServer,
	getContext: (opts?: TenantOpts) => Promise<BrainContext>
) {
	// ---------- members (roster: interactive widget + data) ----------
	// One tool, both modes: it renders the inline roster for the user AND returns the
	// roster as text the model can reason over (e.g. before a member mutation). The
	// widget always renders (its _meta.ui is static), which is acceptable for a
	// low-frequency admin surface.
	registerAppTool(
		server,
		'members',
		{
			...toolAnnotations('Organization members', 'read'),
			description:
				"The organization's members and roles (Viewer / Editor / Admin / Owner) plus pending invites, shown inline as the interactive Isomorphic roster (admins get controls to invite, change roles, and remove people) AND returned as text you can reason over. Call members whenever the user wants to see, check, or manage the organization's people or their team, and whenever YOU need the roster as data, e.g. before changing someone's membership. This is ORGANIZATION membership, not who can reach a particular brain.",
			inputSchema: { brain: brainArg },
			_meta: { ui: { resourceUri: BRAIN_APP_URI } }
		},
		async ({ brain }) => {
			const ctx = await getContext({ brain });
			const { orgId, actorUserId } = requireOrg(ctx);
			const sc = await roster(ctx, orgId, actorUserId);
			return {
				content: [{ type: 'text' as const, text: rosterText(sc.members, sc.invites) }],
				structuredContent: sc
			};
		}
	);

	// ---------- invite_member (admin+) ----------
	server.registerTool(
		'invite_member',
		{
			...toolAnnotations('Invite a person to the organization', 'additive'),
			description:
				"Invite someone to the organization by email at a given role (Viewer, Editor, or Admin; default Editor). If they already have an account, they're added immediately; otherwise they join automatically as soon as they sign in with that address. Admin only.",
			inputSchema: z.object({
				email: z.string().describe("The invitee's email address."),
				role: z
					.enum(['viewer', 'editor', 'admin'])
					.optional()
					.describe('Role to grant (viewer | editor | admin). Defaults to editor.'),
				brain: brainArg
			})
		},
		async ({ email, role, brain }) => {
			const ctx = await getContext({ requiresOrg: 'admin', brain });
			const { orgId, actorUserId, orgRole } = requireOrg(ctx);
			const emailTrim = email.trim();
			if (!emailTrim || !emailTrim.includes('@'))
				return fail(`"${email}" is not a valid email address.`);
			const target: Role = role ?? 'editor';
			if (!roleAtLeast(orgRole, target)) {
				return fail(`You can't grant a role higher than your own (${roleLabel(orgRole)}).`);
			}

			const existing = await getAppUserByEmail(ctx.db, emailTrim);
			if (existing) {
				const current = await getMemberRole(ctx.db, orgId, existing.user_id);
				if (current) {
					return fail(
						`${existing.email} is already a member (${roleLabel(current)}). Use set_member_role to change their role.`
					);
				}
				// Has an account but is not in this org: add directly, so the membership
				// exists now rather than when claimPendingInvites next runs for them.
				await addMembership(ctx.db, { org_id: orgId, user_id: existing.user_id, role: target });
				const sc = await roster(ctx, orgId, actorUserId);
				return {
					content: [
						{
							type: 'text' as const,
							text: `Added ${existing.email} as ${roleLabel(target)}.`
						}
					],
					structuredContent: sc
				};
			}

			// No account for this address: a pending invitation, claimed by
			// claimPendingInvites (src/lib/invites.ts) whenever the address is proven,
			// by signing in or by linking it to an existing account.
			await createInvitation(ctx.db, {
				invite_id: crypto.randomUUID(),
				org_id: orgId,
				email: emailTrim,
				role: target,
				invited_by: actorUserId
			});
			const sc = await roster(ctx, orgId, actorUserId);
			return {
				content: [
					{
						type: 'text' as const,
						text: `Invited ${emailTrim} as ${roleLabel(target)}: they'll join automatically when they sign in with that address.`
					}
				],
				structuredContent: sc
			};
		}
	);

	// ---------- set_member_role (admin+) ----------
	server.registerTool(
		'set_member_role',
		{
			...toolAnnotations("Change a member's role", 'destructive'),
			description:
				"Change an existing member's role to Viewer, Editor, or Admin. Admin only. You can't change your own role or the owner's.",
			inputSchema: z.object({
				email: z.string().describe('Email of the member to change.'),
				role: z.enum(['viewer', 'editor', 'admin']).describe('New role: viewer | editor | admin.'),
				brain: brainArg
			})
		},
		async ({ email, role, brain }) => {
			const ctx = await getContext({ requiresOrg: 'admin', brain });
			const { orgId, actorUserId, orgRole } = requireOrg(ctx);
			const next = parseRole(role);
			if (!next || next === 'owner') return fail(`"${role}" is not an assignable role.`);
			if (!roleAtLeast(orgRole, next)) {
				return fail(`You can't grant a role higher than your own (${roleLabel(orgRole)}).`);
			}

			const user = await getAppUserByEmail(ctx.db, email.trim());
			const current = user ? await getMemberRole(ctx.db, orgId, user.user_id) : null;
			if (!user || !current) return fail(`${email.trim()} is not a member of this organization.`);
			if (user.user_id === actorUserId) return fail("You can't change your own role.");
			if (current === 'owner') return fail("The owner's role can't be changed here.");
			if (current === next) {
				return fail(`${user.email} is already ${roleLabel(next)}.`);
			}

			await setMemberRole(ctx.db, orgId, user.user_id, next);
			const sc = await roster(ctx, orgId, actorUserId);
			return {
				content: [{ type: 'text' as const, text: `${user.email} is now ${roleLabel(next)}.` }],
				structuredContent: sc
			};
		}
	);

	// ---------- remove_member (admin+) ----------
	// Removes a person from the org whether they're an accepted member (delete the
	// membership) or only a pending invite (revoke it). Owner is never removable;
	// you can't remove yourself.
	server.registerTool(
		'remove_member',
		{
			...toolAnnotations('Remove a person from the organization', 'destructive'),
			description:
				"Remove someone from the organization by email: revokes their access, or cancels a pending invitation if they haven't joined yet. Admin only. You can't remove yourself or the owner.",
			inputSchema: z.object({
				email: z.string().describe('Email of the member or pending invite to remove.'),
				brain: brainArg
			})
		},
		async ({ email, brain }) => {
			const ctx = await getContext({ requiresOrg: 'admin', brain });
			const { orgId, actorUserId } = requireOrg(ctx);
			const emailTrim = email.trim();
			const user = await getAppUserByEmail(ctx.db, emailTrim);
			const current = user ? await getMemberRole(ctx.db, orgId, user.user_id) : null;

			if (user && current) {
				if (user.user_id === actorUserId) return fail("You can't remove yourself.");
				if (current === 'owner') return fail("The owner can't be removed.");
				// Membership AND every per-brain grant they hold in this org. Leaving the
				// grants behind would make removal a no-op for any brain they had been
				// shared individually; they would still resolve access to it.
				await removeMembership(ctx.db, orgId, user.user_id);
				await deleteUserBrainGrantsInOrg(ctx.db, orgId, user.user_id);
				const sc = await roster(ctx, orgId, actorUserId);
				return {
					content: [
						{ type: 'text' as const, text: `Removed ${user.email} from the organization.` }
					],
					structuredContent: sc
				};
			}

			// Not an accepted member — maybe a pending invite for this email.
			const invites = await listPendingInvites(ctx.db, orgId);
			const pending = invites.filter((i) => i.email.toLowerCase() === emailTrim.toLowerCase());
			if (pending.length) {
				for (const inv of pending) await revokeInvite(ctx.db, orgId, inv.invite_id);
				const sc = await roster(ctx, orgId, actorUserId);
				return {
					content: [
						{ type: 'text' as const, text: `Revoked the pending invite for ${emailTrim}.` }
					],
					structuredContent: sc
				};
			}

			return fail(`No member or pending invite found for ${emailTrim}.`);
		}
	);
}
