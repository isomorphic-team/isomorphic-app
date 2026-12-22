// GENERATED FILE — do not edit by hand.
// Source: brain-template/*. Regenerate with `pnpm gen:templates`.
// This module is imported by the MCP Worker (no filesystem) and the bootstrap
// server alike, so the brain scaffold stays identical across both runtimes.

export const AGENTS_MD = `# AGENTS.md

The schema for this brain. Read this before writing.

## Three layers

- **\`source/\`** — immutable source material (transcripts, docs, emails, articles). Read by agents, never modified by them. (Roles are declared in \`.isomorphic.json\`; a brain can name this area anything.)
- **\`wiki/\`** — LLM- and human-maintained synthesis, in **arbitrary folder structure**. Organize it however fits this brain — there are no predefined folders or entity types. Written via the librarian tools (\`write_page\`, \`move_page\`, \`delete_page\`).
- **This file** — the conventions below.

## Structure

\`wiki/\` is a free-form wiki. Create pages at any path (\`write_page\` takes the target path), nest folders as deep as you like, and name folders however suits the content. Grow structure as the brain grows; don't impose a taxonomy up front.

**Folders are free. Granularity is not.** This brain follows the [Open Knowledge Format](https://github.com/open-knowledge-format/open-knowledge-format/blob/main/SPEC.md) (OKF): where the folders go is your call, but **one page = one concept**.

- Anything another page should be able to link to gets its own file: a person, a vendor, a system, an event series, a project, a decision.
- If you are about to write a list of named things as headings or bullets inside one page, write **a page per thing** and link to them from the parent instead.
- The test: once written, can something link to it? Can search return it as a result? Can a view filter on it? If not, it needs a file.
- **Concept vs. record.** The recurring, named thing is a concept and gets a page ("Annual Meeting", the series). A dated instance is a record ("16th Annual Meeting, March 2026") and lives inside the concept's page, in \`source/\`, or in an imported dataset. Being told not to store instance data is not a reason to leave the concept without a page.

**Match what is already there.** Before adding to an existing folder, read a sibling page and follow it: same \`type:\` values, same frontmatter keys, same granularity. A brain that gives every vendor its own file and then gets one page holding twelve events is worse off than either convention applied consistently. Run \`validate\` after a restructure; it reports drift as advisory notes.

One page is **maintained automatically — never edit it directly**:

- \`wiki/log.md\` — append-only changelog. Every create, update, move, and delete is logged.

## Folder notes

A folder's overview page is named **\`index.md\`** (\`README.md\` is accepted as a fallback on
vaults that already use it). A page at \`<folder>/index.md\` **is** that folder: clicking the
folder in the app opens it instead of just expanding, its row is hidden as a redundant
sibling, and \`kind: folders\` views link each sub-folder through its note.

There is no special file type or frontmatter; the filename is the whole convention. Name it
anything else (\`overview.md\`, \`vendors.md\`, \`about.md\`) and it is just a loose page sitting
next to its siblings, and the folder stays note-less.

So: when you create a folder of related pages, give it \`<folder>/index.md\`. A folder note is
a good place for an \`okf-view\` directory listing so it stays current on its own:

\`\`\`\`markdown
\`\`\`okf-view
kind: pages
under: vendors/
as: table
columns: title, description
\`\`\`
\`\`\`\`

## Page conventions

Frontmatter is free-form and every key but one is optional. When a page has it, the librarian tools preserve and merge it, and bump \`updated\` on save. A common shape:

\`\`\`yaml
---
type: Customer # the one field OKF requires — see below
title: Acme Corp
description: Rocket-parts customer, mid-market, US west
updated: 2026-07-06 # bumped automatically on every save
sources:
  - source/2026-04-26-acme-pricing.md
---
\`\`\`

**\`type:\` — set it on every concept page.** A short, free-form noun phrase saying what kind of thing the page is (\`Customer\`, \`Vendor\`, \`Event Series\`, \`Person\`, \`Meeting Note\`). It is **not a fixed taxonomy**: no list to pick from, nothing to register. Reuse the types this brain already uses (check a sibling page), coin a new one when nothing fits. \`write_page\` takes it as an argument.

It earns its place twice over. It is the only field OKF requires, so it is what makes this brain readable by any OKF consumer. And naming the type is the question that catches bad granularity: if you cannot say what type a thing is, it usually belongs inside another page; if you can, it usually deserves its own.

Folder notes (\`index.md\`) need no \`type\` — OKF reserves them as listings rather than concepts.

**A page's name** is its \`title:\` if it has one, otherwise its first \`# H1\`, otherwise its filename (or, for a folder note, the folder's name — an \`index.md\` is never called "index"). Set \`title:\` when the display name differs from the heading; otherwise just write the H1 and they can't disagree.

**One page, one title.** Two pages sharing a title makes \`[[That Title]]\` ambiguous: it reaches exactly one of them and the others become unreachable by name. \`validate\` reports duplicates.

Links: \`[[Other Page]]\` wikilinks (matched against a page's path, filename, or title, ignoring case and punctuation, so \`[[2026-06-26 Weekly Sync]]\`, \`[[Meetings/2026-06-26 Weekly Sync]]\` and \`[[Weekly Sync#Notes]]\` all reach the same page) and relative markdown links both work and stay resolving through \`move_page\` / \`delete_page\`. \`validate\` reports any that break. (Wikilinks are an Isomorphic convenience, not part of OKF — a plain markdown link is what an outside OKF reader will follow, so prefer markdown links for anything meant to travel.) To point at a page in another brain, use an ordinary markdown link to its web address (\`read_page\` returns it as \`webUrl\` when you name the brain), and link to the brain that owns a fact instead of restating it.

**Track whatever this brain needs, in whatever keys it uses.** Beyond \`type:\`, frontmatter is yours: \`done\`, \`owner\`, \`due\`, \`priority\`, \`stage\`, \`client\`. Every flat key is indexed, so anything written here is immediately filterable by \`okf-view\` \`filter:\` and \`group-by:\`. A filter value can compare as well as match: \`due: "< today"\`, \`last_touch: "<= -30d"\`, \`value: ">= 10000"\`, \`stage: "!= lost"\`. \`blocker: "*"\` matches pages where the key is set and \`blocker: "!= *"\` pages where it is not; a \`*\` inside a longer value is plain text. Write dates as \`YYYY-MM-DD\` so they compare (in a rendered table they read as "Oct 16 · in 12 days", or "overdue" under a key ending in \`due\`), and list the values of a \`group-by\` key in its filter to set the order of the groups (\`stage: [lead, qualified, proposal]\`); a page missing the key, or holding a value that is not a date or number, never matches a comparison. Set or remove one with \`write_page\`'s \`fields\` argument (\`{done: "2026-08-10"}\`, or \`null\` to remove a key), which **leaves the page body untouched** and so needs no prior read. Key names use letters, digits, dashes and underscores. \`title\` / \`type\` / \`description\` / \`status\` have their own arguments; given in \`fields\` they are handled as those arguments. \`updated\` is stamped on every save.

**Record a commitment as its own page.** A decision or promise that expects a result gets a page of its own (\`type: Decision\` or \`Commitment\`), linked from the page it concerns, with \`expected\` (what you expect) and \`check_at\` (\`YYYY-MM-DD\`, when to look) in its frontmatter, and \`outcome\` once it is known. The outcome answers that date only: a separate \`next_step_due\` stays listed until it is cleared or the page is closed. One commitment per page, so each has one date. \`validate\` lists the ones whose date has passed or comes within a week and have no outcome, so run it when asked what is due, coming up or overdue. A page is dated by its \`check_at\`, or by a dated \`due\` when it has no \`check_at\`. Dates under other deadline-named keys (ending \`_due\`, \`-due\`, \`_due_date\`, \`-due-date\`) are listed apart and not tracked as commitments. An open Decision or Commitment page (by its \`state\` or \`status\`) with no date is raised, to be dated or closed.

When a decision tests a specific claim, set \`tests: "[[Claim title]]"\` on the decision. Ordinary links only provide context. Keep the observed \`outcome\` separate from the person's interpretation. When asked, record their conclusion and rationale as \`lesson\` on the decision. A surprising result alone does not authorize a change to the claim.

When the person approves revising a claim, read the decision and the claim again. Save the agreed wording and a dated note together on the claim with one \`write_page\` call using its latest \`sha\`, \`edits\` and \`append\`. Preserve the previous wording, why the person changed their mind and links to the evidence. If the page changed, review the difference before retrying. Answering a question alone leaves the claim unchanged.

To show the record on the claim page, add this view there:

\`\`\`okf-view
kind: backlinks
record: expectations
filter: { check_at: ">= 2000-01-01" }
as: table
columns: [title, relationship, expected, check_at, outcome, lesson]
sort: check_at
order: desc
\`\`\`

It shows dated backlinks with what was expected and what happened. A dated \`due\` can stand in for a missing \`check_at\` on a page with an expectation. “No outcome recorded” means the result is unknown.

**Nested frontmatter is preserved, not interpreted.** The keys the tools understand are flat: a string, or a list of strings. OKF's richer provenance shapes (\`sources:\` as a list of \`resource:\`/\`title:\` mappings, \`generated: { by, at }\`, \`verified:\`) are kept **verbatim**, in either YAML layout — a page carrying them can be edited and saved through the tools without losing a byte. What you cannot do is query them: nested values aren't indexed, so \`okf-view\` \`filter:\` and \`group-by:\` can't see inside them. Write the keys you want to filter on flat, and let the nested provenance ride along.

## Lifecycle

OKF lifecycle status is optional: absent means \`stable\` (ready for consumption). Set \`status: draft\` for content that is not yet reviewed, \`status: stable\` when making that state explicit, or \`status: deprecated\` when a page remains for links and history but is no longer current. Existing non-standard values are preserved on unrelated edits rather than rewritten, but an outside OKF reader treats any other value as not current, so keep a value about the thing itself (\`open\`, \`won\`) under \`state\` or \`stage\`.

When another page replaces a deprecated one, name it: \`superseded_by: /wiki/new-page.md\`, the path from the brain root with a leading slash. It is a link, so \`move_page\` keeps it right, and \`validate\` lists current pages that still point at the old one.

\`stale_after: 2027-01-31\` says when a page needs checking again. \`validate\` lists it from that day. Stale means check it, not that it is wrong. Set it only when there is a real date.

On a page that records \`generated\` or \`verified\`, editing the body updates \`generated\`, so an earlier check stops counting until someone checks the new text.

## Workflows

- **Source material.** Keep transcripts, emails, and docs under \`source/\` (add them via GitHub); the platform treats that area as read-only and pages cite it in \`sources:\`.
- **Query / browse.** The MCP server reads \`wiki/\` and serves answers with citations; the in-client app browses the wiki as a file tree.
- **Librarian.** \`write_page\` (create or update, at a path you choose) / \`move_page\` / \`delete_page\` each land as one atomic commit, and every change is logged. On a brain whose default branch is protected, the change opens a pull request instead of committing directly, and it reaches the branch when that pull request merges. \`move_page\` and \`delete_page\` also take a folder path to move or delete a whole subtree. \`validate\` checks for broken links; run it after big restructures.
- **Keeping the brain in shape.** \`validate\` also reports _findings_: advisory things that may be fine, each with a \`[key]\`. A page nothing links to, a folder note that lists none of its pages, two pages telling the same story, a name two pages both answer to. Work through them one at a time, reading the page before deciding. If one is deliberate, \`resolve\` it with \`dismiss\` and a reason and it will not be raised again. To check a page is actually findable, ask \`search_pages\` a question it should own and pass \`expect\` with its path: it reports where the page ranked and what beat it.
- **Editing part of a page.** \`write_page\`'s \`content\` argument **replaces the whole body**, so it destroys anything you haven't read. To change part of a page, pass \`edits\` (a list of exact \`find\` / \`replace\` pairs) or \`append\` (text added at the end) instead: they touch only what you name, leave the rest byte-identical, and need no prior read. An anchor that matches zero times or more than once fails the whole call rather than guessing, so nothing is half-applied. Keep each anchor a short phrase that occurs once, never a whole paragraph or table row: every character must match, so a long anchor is the usual reason an edit fails. To insert, anchor on a short phrase beside the insertion point and repeat it in \`replace\` with the new text. Anchors match the body only; frontmatter is changed with \`fields\` or the \`title\` / \`type\` / \`description\` / \`status\` arguments. An anchor also cannot target the generated text inside an \`okf-view\` snapshot, which is recomputed on every save. Read the page first (\`read_page\`) only when you genuinely want a full rewrite via \`content\`.
- **Setting fields.** \`write_page\`'s \`fields\` changes a page's metadata without touching its text. Reach for it instead of rewriting a page to change a \`done:\` or an \`owner:\`. Changing the same field across many pages is one call per page today.

## Images, PDFs and documents

Pictures, PDFs, Word documents and PowerPoint decks are stored in the brain next to the pages that use them (PNG, JPEG, GIF, WebP, SVG, PDF, DOCX, PPTX; 5 MB each).

- **Adding one.** \`attach_media\` with a public https \`url\`: the server downloads the file, so you never handle the bytes. Pass \`page\` and the file lands in an \`assets/\` folder beside that page, with an image link appended to it. A file with no public URL (an image attached to the chat, or one you made yourself) can't be passed through a tool call; ask the user to drop it into the Isomorphic panel.
- **Looking at one.** \`read_media\` with the file's path returns an image itself, so you can see what it shows, and a PDF, DOCX or PPTX as text by page, section or slide (\`pages\` picks which; a long one comes back in parts). Every read also returns a download link valid for 15 minutes, for the user to open the original. \`read_page\` is for markdown only.
- Attachments are ordinary files in the repo, so \`move_page\` on a folder moves its \`assets/\` with it, and relative image links keep working in any markdown reader.

## Custom tools

A page under a **\`tools/\`** folder (e.g. \`wiki/tools/standup-digest.md\`) becomes a **tool in the assistant's tool list**, named \`tool_<filename>\`. Create one with \`write_page\` like any page. The behavior is declared in a fenced \` \`\`\`tool \` block; the page body around it is the instruction the model receives when the tool runs. A tool is **read-only** — it can search/read/summarize this brain, never write it — and its arguments are substituted as data (\`{{arg}}\`), never executed.

Three kinds:

- **Prompt** — no fence (or a fence with only \`input:\`). The body is returned to the model as instructions. A saved skill.
- **Bound-op** — the fence names one whitelisted read (\`op: search_pages | read_page | find_inbound_links | list_pages\`) with \`arg:\` values; its result is appended under the body.
- **View** — the fence carries a \`view:\` okf-view directive; the rendered result is returned (add \`widget\` to open it in the viewer).

\`\`\`\`markdown
---
description: Summarize this week's changes under a project.
---

Group the results below by author and write a terse bulleted digest.

\`\`\`tool
input: project (string) project folder, e.g. acme
input: days (number, default=7) look-back window
op: search_pages
arg: prefix = projects/{{project}}/
arg: query = {{project}}
\`\`\`
\`\`\`\`

Grammar: \`input: <name> (<type>[, default=<v>][, optional]) <description>\` where \`<type>\` is \`string | number | boolean | enum: a|b|c\`; \`op:\` + \`arg: key = value\`; \`widget\`; \`view:\` (everything after it is the directive). \`op\` and \`view\` are mutually exclusive. Malformed tool pages are reported by \`validate\`.

**New, renamed, or deleted tools only appear after you reconnect the Isomorphic connector in your AI assistant** (the tool list is fetched once per connection). Editing an existing tool's behavior takes effect on its next call with no reconnect.

## Privacy

Access is granted per brain, not per folder. Anyone who can open this brain can read every page and file in it, whatever the path, including anything under a folder named \`private/\`. Material that only some people should see belongs in a separate brain shared with just those people.
`;

export const README_MD = `# Brain

LLM-maintained knowledge base. Content only; the platform that compiles and queries this lives in [\`isomorphic-app\`](https://github.com/isomorphic-team/isomorphic-app).

## How it works

- Write pages under \`wiki/\`, organized however suits this brain. Folders are arbitrary and there are no fixed entity types.
- Keep immutable source material (transcripts, emails, docs) under \`source/\`; the platform treats it as read-only, and pages can cite it.
- Read and edit it through any AI assistant connected to Isomorphic (an MCP server with an in-chat app), on GitHub, or in any markdown editor such as Obsidian.

See [\`AGENTS.md\`](./AGENTS.md) for the schema.

## Your content is yours

This repository is your knowledge base, not part of the Isomorphic software. Isomorphic is
licensed under the GNU AGPL-3.0, and that copyleft does **not** reach what you write here:
your pages are data, not a derivative work of the software. Pick whatever license you like
for this repo, or none.

Pages are ordinary markdown in the
[Open Knowledge Format](https://github.com/open-knowledge-format/open-knowledge-format/blob/main/SPEC.md),
so they stay readable, greppable, and editable without any of the platform's tooling. Clone
this repo and you have everything, whether or not you keep using Isomorphic.
`;

export const GITIGNORE = `# OS
.DS_Store
Thumbs.db

# Editor
.obsidian/
.vscode/

# Local-only working files
*.tmp
*.bak
`;

export const WIKI_LOG_MD = `# Log

Append-only changelog of brain edits. Newest entries on top.

<!-- The librarian tools append an entry here on every page create, update, move, and delete. -->
`;

export const WIKI_OPEN_QUESTIONS_MD = `# Open questions

Things this brain knows it doesn't know. Add one top-level bullet per question. Use \`- [ ]\` for a checkbox. When a page answers it, check the box or strike through the question and link the answer. Review shows the remaining questions.

_(none yet)_
`;
