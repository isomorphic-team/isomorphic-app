# Product spine

What the product is for, the jobs it does for a team, the path a person and their agent take
through each today, and where the vision takes that path. [`concepts.md`](concepts.md) says what
each word means; this page says what the words are for. The designs behind the vision are
[`design/roles-self-and-world-model.md`](design/roles-self-and-world-model.md) and
[`design/self-and-executive.md`](design/self-and-executive.md).

Changing what the product is for, or adding, dropping or changing a job, is a product decision
for the maintainer, not a documentation fix.

## What the product is for

Isomorphic is an open-source experiment in collective intelligence: what can people and AI do
together that neither can do alone?

We're building an app to find out. People and their AI assistants work from the same pages. AI
writes down what the team learns, points out where pages disagree and brings decisions back when
it's time to check them. People decide what's true and what to do next.

Most people use AI alone. You explain your work to an assistant, it helps, and your team never
sees what either of you learned. The next person starts over. The rest of what a team knows sits
in people's heads, in mail and in meetings, because writing it down is a separate job from doing
the work.

Isomorphic tries a different way of working. The team and its assistants read and write the same
pages: what the team knows, what it has decided and what it expects to happen. A decision states
the result the team expects and a date to check it. When the date comes, someone records what
happened. If the team was wrong, it changes what it believes, and everyone's assistant works from
the new version.

The experiment is whether a team that works this way makes better decisions. Nothing here shows
that yet, so no doc should claim it.

## Who does what

Working together means each side does what it is good at, through the same brains:

| AI does                                                     | People do                                               |
| ----------------------------------------------------------- | ------------------------------------------------------- |
| Write it down, as a byproduct of the conversation           | Say what is worth keeping, and correct what was written |
| Keep it true: find what is broken, stale or contradictory   | Decide what a finding means, and which side stands      |
| Sense: read meetings and mail, and draft what they show     | Confirm what was inferred before it counts as evidence  |
| Remember every commitment, and bring it back when it is due | Make the commitments, and record what happened          |
| Compare expectation with outcome, and rank what is open     | Author the charter: values, intent and set points       |
| Draft actions                                               | Send them                                               |

The brain is the shared medium. A person can read and edit everything an agent wrote, in the
viewer, in a browser or on github.com, and an agent can use everything a person wrote. Neither
side holds anything the other cannot see.

Collective intelligence fails in two directions, and the product guards against both. When the
AI does too little, people go back to remembering and the brain goes stale. When it does too
much, the group stops thinking: a model's draft becomes a fact, a belief is revised because a
pass said so, and an action goes out nobody chose. That is why inferred is never evidence, a
fix across brains waits for a person, and actions are drafts until a person sends them.

## Three levels

Each level widens the collective: a person and their agent, then a team of functions that
agree, then an organization that learns. Each level fixes a failure the one below it cannot see.
Each is useful without the ones above it, and none replaces the one below.

| Level                          | The team gets                                                                                       | The failure it fixes                                                                                                                          | State                                                                                                                                                                                   |
| ------------------------------ | --------------------------------------------------------------------------------------------------- | --------------------------------------------------------------------------------------------------------------------------------------------- | --------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------- |
| 1. A brain kept true           | One brain its agent writes and keeps: one page per concept, links that survive moves, live listings | Knowledge never written down, and notes that rot once they are                                                                                | Built                                                                                                                                                                                   |
| 2. Brains that agree           | Each function's brain owns its facts; the organization is one thing with one list of what is open   | A fact restated in two brains drifts, and each brain still validates clean. An organization is a set of brains plus permissions, nothing more | Built in part: contradictions and status drift between brains, ownership, the scheduled checks and one list of what is open                                                             |
| 3. An organization that learns | A declared intent, expectations written down, and a loop that compares them with what happened      | Events nobody records, expectations spoken in meetings and never written, and no way to be surprised, so no way to learn                      | Built in part: expectations and the findings raised on their check dates, dated records a person approves, and the observations that support or challenge a claim. The self is proposed |

### Why roles across functions

Firms divide knowledge by function (legal, finance, delivery, the partners' handbook) because
each function owns different facts and leans a different way. A legal brain should be cautious
and a delivery brain should lean toward yes. That is useful only if the platform knows which
brain is which.

Without roles, the platform can say that two pages disagree and nothing more. With a role, a
brain declares what it owns and what it watches, so:

- a conflict between brains is settled by the ownership map: the owner's version stands and
  the other is the copy, with no judgment needed
- a finding goes to the person who can fix it, in the brain that owns the fact
- the organization gets a view of itself, computed and never written down: who owns what, what
  is unresolved, what it has committed to
- two brains that disagree because their stances differ show the disagreement to a person
  instead of averaging it away

The alternative people reach for, an agent per brain watching the others, brings identity,
messaging and autonomy to what is mostly bookkeeping, and has no rule for who is right.

### Why a self

A self is what lets a system of people and agents cohere into something that can act and adapt
in a competitive environment. Without one, every agent and every brain is locally right: each
serves its own conversation or its own function, and nothing decides between them when they
pull different ways. Roles say who owns which fact. They do not say what the firm is trying to
do, so they cannot say which of two reasonable actions to take, or notice that the market has
moved and the firm's beliefs have not. A self gives the system one intent to act toward and one
loop to learn from: it ranks what is open by that intent, acts through drafts people send, and
revises its beliefs when the world answers differently from what it expected. That is the
difference between a well-kept archive and an organization that competes.

The organization view can hold facts. It cannot hold intentions: goals, what deserves attention
this week, what the firm expects to happen, and its models of the people it works with. No
brain's content derives those; people choose them.

And the organization is the wrong boundary for them. An organization answers who may read what.
A firm's intent covers its own brains and its client work, and client brains often sit in the
client's organization. So the self is declared on its own, over brains from any organization,
with a charter its authors write: values that filter, intent that settles conflicts, and set
points to keep in range.

The self is what turns knowledge into learning. An expectation written down with a check date
can be surprised by what happens, and a surprise is the only thing that makes a belief worth
revisiting. A self-model that no recorded outcome can contradict is a self-image.

The platform holds the state and never reads an outside source. An executive, an agent on the
client side, senses through the connectors the client already has: it records what meetings and
mail show, with a provenance, and drafts actions for a person to send.

## How a change uses this page

- **A design names the job, the step and the level it works at.** A change that serves no job
  here is out of scope until a job is added.
- **A design says what people do and what AI does at its step.** It should take work off people
  that an agent does as well, and leave with people the decisions that are theirs in the table
  above. A change that moves one of those decisions to the AI is a product decision for the
  maintainer.
- **Work should move a job up a level, or close a seam on its current path.** Polishing a step
  that already works is the lowest-value change, and several in a row is how the product reaches
  a local optimum.
- **Do not grow a level-1 surface to do a level-3 job without saying so.** When a lower-level
  mechanism stands in for a higher one (as `validate` does for reminders today), the design says
  how its work carries over when the higher level arrives.
- **One surface per step.** A design that adds a second place to do a step that already has one
  either replaces the first or says why both stay.
- **A step is finished when the whole path works.** Every path starts from something a person
  says or something that happens, not from a tool name. A feature the agent cannot reach from
  that trigger, through `SERVER_INSTRUCTIONS`, a tool description or the brain's `AGENTS.md`, is
  not done.
- **The open seams are the work list.** A design that touches one says whether it closes it or
  widens it.

Most work reaches the brains through an agent: a person talks to their AI assistant, and the
assistant uses the brains through their tools. So every path is written from the agent's side,
and ends with what the person sees and decides.

## The lines that hold it together

These come from the designs and keep the three levels one product:

- **One home per fact.** A restated fact is derived content. Prefer a link or a live view to a
  copy; publishing is the only correct copy.
- **The organization view and the self are never brains.** A written-down view drifts like any
  other copy.
- **The platform reads no outside source.** Sensing and acting belong to the executive, on the
  client side.
- **Inferred is never evidence.** What a model drafted from a source counts only once a person
  confirms it.
- **A fix across brains waits for a person.** Passes raise findings; they never write the fix.
- **With the self off, every brain still stands.** Each level works without the ones above it.

## 1. Write it down without a separate job

A person says something worth keeping, in a conversation that is about something else.

| Step               | Today                                                                                       | Surface                                                        |
| ------------------ | ------------------------------------------------------------------------------------------- | -------------------------------------------------------------- |
| Trigger            | The person states a fact, a decision, a person or a process                                 | The conversation                                               |
| Find where it goes | The agent reads a sibling page and matches its `type:` and keys                             | `search_pages`, `read_page`                                    |
| Write              | One concept per page, linked from its parent, frontmatter as fields                         | `write_page`                                                   |
| Scan the write     | The guard scans the write for sensitive data and records what it finds, without blocking    | Every write                                                    |
| Outside sources    | Pages kept in step with a system the team already uses, by key                              | `sync_records`                                                 |
| Dated events       | The client reads mail, meetings and documents and proposes rows; a person approves each one | `sync_records` with `table` ([`harvesting.md`](harvesting.md)) |

Where the vision takes it:

- **Level 2:** a fact is written once, in the brain whose role owns it, and other brains link to
  it. Links are built. Still needs a write to check who owns the subject, and publishing.
- **Level 3:** the executive writes down what meetings and mail show, so nobody has to ask. The
  record tables it needs are built: dated rows with a source, which wait for a person to admit
  them ([`design/records-tables-prd.md`](design/records-tables-prd.md)). Today a person sets up
  and runs the harvest in their own client.

Open seams:

- Weekly review reads the dedicated record index. Editors can preview table rows in `sync_records` and request per-item approval in a supporting MCP client.
- A brain can declare the subjects it owns, and `validate` with `focus: "ownership"` finds the
  owner, but no write checks it, so the agent still writes in whichever brain is active.

## 2. Answer from what we know

A person asks about their own work, people, customers or decisions.

| Step    | Today                                                            | Surface                           |
| ------- | ---------------------------------------------------------------- | --------------------------------- |
| Trigger | A question specific to this person or organization               | The conversation                  |
| Find    | Search one brain, one organization, or every reachable brain     | `search_pages` (`scope`)          |
| Read    | The agent reads the pages it needs to reason over                | `read_page`                       |
| Show    | The person sees the page the answer came from                    | `view_page`, the app, the web app |
| Lists   | A listing or count is computed from links and fields, never kept | `okf-view` blocks                 |

Where the vision takes it:

- **Level 2:** an answer comes from the brain that owns the fact, and cites it. The organization
  view answers questions about the organization itself: who owns this, what is still open, what
  have we committed to.
- **Level 3:** the brains answer what the firm expects, and how its past expectations turned
  out. A claim's page shows the record of the decisions that tested it.

Open seams:

- A page links to one in another brain by its web address, which `read_page` returns as
  `webUrl` when the call names a brain. The page linked to does not list it as a backlink, and
  moving that page leaves the link for `validate` to report.
- When two brains state a fact differently, search returns both. It marks the page a brain
  declares as the source for a subject named in the query, and nothing when the query words it
  another way.

## 3. Keep it true

The brains drift: links break, pages duplicate each other, two brains state one fact two ways,
the world moves on without anyone writing it down, and a write leaks what a brain's policy
forbids.

| Step    | Today                                                                                      | Surface                                       |
| ------- | ------------------------------------------------------------------------------------------ | --------------------------------------------- |
| Trigger | The person asks to tidy, or the organization's scheduled checks run                        | The conversation; the organization's schedule |
| Detect  | Structure is checked on every call; contradictions, within and between brains, take a pass | `validate`; `review_brain`                    |
| Decide  | The agent works one finding at a time, reading the page first                              | `validate`, `read_page`                       |
| Act     | Fix the page, merge with `move_page` so links follow, or dismiss with a reason             | `write_page`, `move_page`, `resolve`          |
| Flag    | What the guard recorded becomes a policy finding a brain admin answers                     | `validate`, the Review screen (`view_review`) |

Where the vision takes it:

- **Level 2:** brain against brain is settled by the ownership map, and the finding goes to the
  copy's brain. `validate` with `scope: "org"` lists what is open across the organization's
  brains; the organization view, not built, would show the same list.
- **Level 3:** world against brain is answered by records: the executive records what happened,
  and a dated observation of another brain is re-recorded when that brain moves on, never
  mirrored.

For a quick scan, call `validate` with `{"focus":"inbox"}`. It returns eight
items at a time: what is overdue, the next seven days, what comes later (30 days ahead unless
`days` says otherwise), then what needs a decision. Tidying is a count. `owner` keeps one
person's items, and `"me"` is the person signed in. A decision and the customer or project page
it is linked with are one item when both have dates. Use
`{"focus":"inbox","kind":"conflict"}` to narrow the list. Follow the returned
`Next` arguments to continue in the same brain. Expand a single item with
`{"focus":"inbox","brain":"<handle>","finding":"<key>"}`. An overdue date
opens with what linked pages and records say happened since, and the write for each answer: done,
moved, or no longer relevant. Read its sources before
acting and use the same key with `resolve` for a deliberate dismissal. Restart
after changes because each page reflects the current open list.

For the whole organization, call `validate` with `{"scope":"org"}`. It reads the inbox of every
brain the person can open in that organization and returns one list, each item naming its brain.
Dated work leads, by date whichever brain it is in. A conflict between two of those brains is one item, in the brain that
holds the copy to fix when ownership says which. Tidying, questions, drafts and broken links
are counts per brain. A brain that could not be read in time is named, and one the person
cannot open never is. There is no screen for it.

Questions, pending harvests and broken links have their own counts outside the
finding total. Use the questions or pending focus to follow up, the due focus for
upcoming dates, and the full report for broken links and check coverage.

Open seams:

- Findings live in three places: computed on each `validate` call, stored in the review queue,
  and shown on the Review screen (`view_review`). `openFindings` (`src/lib/open-findings.ts`)
  joins the computed and queued findings into one result, which `validate` prints and the Review
  screen lists for any reader, with the policy block for brain admins. That screen also serves
  job 4 (Be reminded, the due area) and job 5 (Rank, what is open). Both surfaces also
  show unanswered top-level bullets in `wiki/open-questions.md`. For just these questions the
  agent calls `validate` with `focus: "questions"`. Readers can open that page
  from Review. Editors can answer a unique, complete single-line bullet in Review. A save
  checks the box and records the answer on the same line. For longer or repeated questions,
  edit the source page. The next read drops answered questions.
- Questions kept elsewhere by a brain's own convention are still outside this list.
- A contradiction between brains names the side that owns the subject, when exactly one of the
  two pages is covered by a declaration. The finding is still in both queues, not only the
  copy's, and a disagreement inside one brain has no such rule.
- Nothing prevents a leak: the guard records after the write lands, so the path from a
  detection to a fix runs through a brain admin opening `validate` or the Review screen.

## 4. Know what we committed to, and whether it worked

A decision or commitment is made, with a result that can be checked later.

| Step        | Today                                                                                                                | Surface                                                |
| ----------- | -------------------------------------------------------------------------------------------------------------------- | ------------------------------------------------------ |
| Trigger     | Someone commits to something, or a decision expects a result                                                         | The conversation                                       |
| Record      | A Decision or Commitment page with `expected` and `check_at`, linked to the claim it tests                           | `write_page` (its reply asks for a date)               |
| Be reminded | The session opens with the count of commitments past their check date; the person asks what is due or on their plate | Handshake instructions, `validate` with `focus: "due"` |
| Close       | The outcome is recorded on the page                                                                                  | `write_page` or Record outcome in Review               |
| Compare     | The outcome is set on a page that has `expected`                                                                     | `write_page` reply                                     |
| Revise      | The result departed from what was expected                                                                           | `write_page` reply                                     |
| Revisit     | A person defers judgment and the agent saves a question linked to the decision                                       | `wiki/open-questions.md`, Review, `validate`           |
| Learn       | The claim's page shows the decisions that tested it                                                                  | `RECORD_VIEW` on the claim's page                      |

Use `tests: "[[Claim title]]"` on the decision to identify what it tested. The record
keeps ordinary backlinks visible as “Linked only”. Record the person's interpretation in
`lesson` on the decision, separate from the observed `outcome`.

When recording a result, `write_page` pairs the expectation with the observation. After
the save lands, it can also show three other completed tests sharing one of the first
three explicit claims, including lessons. The agent checks whether the tests are
comparable before suggesting a pattern. The person decides what the evidence means.

On a claim without its own record view, `read_page` can return up to three dated tests
in `structuredContent.claimTests`. Recorded results come first, newest check date first
within each group. Read the source decision for the full text. The page Markdown stays
editable. An absent summary is inconclusive because the index may be unavailable or stale.

For claims linked from [harvested observations](harvesting.md), the same read can
return up to three recent excerpts in `structuredContent.claimObservations`.
Use `evidence: true` to refresh even on a first lookup. The stance records how one
event bears on a claim. It leaves the claim itself unchanged.

Ask what is worth reconsidering through `validate` with `focus: "reconsider"`.
Two distinct references challenging the same claim in the past 90 days can
raise a [review question](harvesting.md#reconsider-a-claim). Review opens the
claim. The person decides whether to keep, qualify or revise it.

After the person agrees to change a claim, use the version from `read_page` in one
`write_page` call. Edit the claim and append a dated note with its previous wording,
the reason for the change and supporting links. Completed tests in the structured
summary include a Markdown citation relative to that claim. A stale version stops
both parts of the edit. Closing a question alone never changes a claim.

Where the vision takes it:

- **Level 2:** commitments are part of the organization view, across every brain, by the page
  types each role declares as commitments.
- **Level 3:** an expectation is a record. The executive records the commitments spoken in
  meetings and the outcomes mail settles, and every action it drafts carries an expectation.
  The compare pass raises a surprise when an outcome departs from what was expected, and a
  question when the cause is ambiguous. A belief that the record turns against is offered for
  revision; a person decides. A scheduled executive keeps the loop turning, so nobody has to
  remember to ask.

Open seams:

- The agent offers to revisit a difference after the outcome lands. With the person's agreement
  it appends an unchecked question to the existing questions page. Review and `validate` show the
  expectation, outcome and optional lesson from the linked decision. Answering keeps the
  rationale with the question. There is no background comparison or automatic claim edit.
- Review shows what was expected and lets editors record the outcome of a due commitment.
  The comparison prompt in the write reply still targets the agent.
- Reminders reach the person by two surfaces: the handshake line, which counts what is past
  due when a session opens, and `validate`, whose due area answers "what is on my plate" and
  whose other jobs are tidying (job 3) and offering a feature the brain does not use
  (`FEATURE_OFFERS`). Both are level-1 surfaces doing a level-3 job. The organization's list
  includes due reminders; whether they also get their own surface is an open product decision.
- A due commitment reaches the person only when the agent acts on the handshake line: it names
  the active brain's past-due count (dismissals excluded, as in `validate`) and the first few
  pages, and is dropped when the index is not current or the lookup is late. Nothing reminds a
  person outside a session.
- Routine follow-ups stay on the page where the work happens. Pair an action such as
  `next_step` with its date `next_step_due`. The inbox shows reached dates, and
  `validate` with `focus: "due"` includes the next seven days. Confirm with the
  person before moving or clearing a date. A separate Decision or Commitment is
  useful when there is an expectation to test and an outcome to learn from.
- Brains can use their own date and action fields. For example, an admin can call
  `configure_brain` with
  `{"follow_ups":{"fields":[{"date":"callback_on","action":"call_plan"}]}}`.
  This replaces the custom list in `review.followUps` in `.isomorphic.json`.
  Inspect with `{"follow_ups":{}}` before replacing it. Clear with
  `{"follow_ups":{"fields":[]}}`. Mappings apply across the brain, and both fields
  must be indexed. The action field is optional. Existing deadline conventions
  still work, and removing a mapping leaves page content intact. Only declare
  dates that represent an open next step, since unrelated dates such as birthdays
  also look like valid dates.
- Commitments spoken in meetings are not recorded unless a person asks or runs a
  [harvest](harvesting.md), because the platform reads no outside source.

### Weekly review

Ask “What happened this week that we should remember?” The agent calls `validate` with
`focus: "week"` in one brain. The seven calendar days end today in UTC or on a supplied
`weekEnding` date. Existing notes in a `meetings/` folder with a date at the start of
the filename supply candidates from lists under Decisions, Action items and Next steps.
The report skips checked items and transcript folders. Declared monthly records use
`occurred_at`. Read the source to verify the details and ask before capturing anything.

This read-only preview shows at most 20 excerpts across sources. Records come from a
date query. The limits of 50 files and 128 KiB per file apply only to meeting notes.
An unfinished record refresh defers the report until the next pass.
The focused review reads no outside sources and records no approvals or declines.

## 5. Decide what matters now

The team has more open than it can act on, and the brains disagree about some of it.

| Step    | Today                                                      | Surface          |
| ------- | ---------------------------------------------------------- | ---------------- |
| Trigger | The person asks what to work on, or what needs a decision  | The conversation |
| Rank    | The person reads the findings and the due area and decides | `validate`       |

Where the vision takes it:

- **Level 3:** the self's charter ranks what is open. Values come first: a commitment that breaks
  one is raised ahead of everything. Intent settles conflicts between brains: of two competing
  findings, the one that serves the end state ranks first. Set points raise a finding when the
  records predict drift out of range. When brains with different stances disagree, the ranking
  pass shows what each side would predict and which way the charter leans, and a person decides.

Open seams:

- None of this level is built. Ranking today is the person reading a flat list.

## 6. Share with the right people

A team works across several brains, with people who should see some of them and not others.

| Step          | Today                                          | Surface                                       |
| ------------- | ---------------------------------------------- | --------------------------------------------- |
| Trigger       | Someone new joins, or a brain should be opened | The conversation, the app                     |
| Organization  | Members and their roles                        | `members`, `set_member_role`, `invite_member` |
| One brain     | Access to one brain, separate from membership  | `brain_access`, `share_brain`                 |
| Across brains | Search reaches every brain the person can open | `search_pages` (`scope: "all"`)               |

Where the vision takes it:

- **Level 2:** a reader who cannot open the brain that owns a fact gets a declared, one-way copy
  of it through publishing, filtered for what that reader may see
  ([`design/brain-seams.md`](design/brain-seams.md)). The organization view answers by audience:
  each answer is filtered by what the asker can already read.
- **Level 3:** a self spans organizations. Putting a brain inside a self needs that brain's
  admin, and a self reads brains it does not own with an ordinary grant from their owners.

Open seams:

- A fact a reader of one brain needs from a brain they cannot open has no path, because
  publishing is designed, not built.
