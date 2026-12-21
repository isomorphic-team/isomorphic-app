# Design: consistency checks

Status: **partly built** (2026-10-13). C1, C2, C3 and C5 are built. C4 and C4a are built as a prototype: a Jev screen, then Haiku triage (2026-11-02). C6 and C7 are not. C8, the pass between two brains, is built (2026-11-16).

This is the consolidation half of the roadmap's "brain review" (steps 2 and 5).

- **Part 1** adds two computed checks to the core consolidation engine in `src/lib/consolidate.ts`.
- **Part 2** is model-powered consolidation in `ee/`, through the model gateway.
- **Part 3** covers consolidation findings in the unified findings queue and the Review screen.

Related:

- [`consolidation-loop.md`](./consolidation-loop.md): tensions, `validate`, `resolve`, and the invariants this design keeps.
- [`open-source-boundary.md`](./open-source-boundary.md): what goes in `ee/`, and the rule for sending content to a model provider.
- The companion [`privacy-checks.md`](./privacy-checks.md): the data-policy guard, and what consolidation may send to a model and write into a finding.

## The problem

The consolidation loop finds structural drift: islands, orphans, hollow folder notes and copy-paste near-duplicates. It does not find what goes wrong once several people, agents and scripts write to one brain:

1. **Contradictions.** Two pages state different facts about the same thing, or one page does against itself: a price, a rate, a date, a status, an owner, a title, the spelling of a name. The usual cause is a living page (an overview, a tracker, a profile, a reference table) that was not updated after a later dated record settled or changed the fact.
2. **Entity duplicates.** Two pages about the same person or thing, created by different writers under different names.

Contradictions are the common problem and the one this design is mostly about. Duplicates turned up in one brain in three.

## What was measured

Three private team brains, each from a local snapshot. Nothing was written to any of them.

|                       | Brain A                                                 | Brain B                     | Brain C                           |
| --------------------- | ------------------------------------------------------- | --------------------------- | --------------------------------- |
| Shape                 | 1,100 pages, adopted from a pre-existing knowledge base | 173 pages, event operations | 82 pages, a consulting engagement |
| Candidate pairs       | 3,212                                                   | 752                         | 306                               |
| `near-duplicate` hits | 14,725 in one folder, all template noise                | 6, all template             | 1, a meeting note and its profile |
| Entity duplicates     | 3                                                       | 0                           | 0                                 |
| Contradictions        | ~300 (9%, weighted sample)                              | at least 44 (6%)            | at least 35 (11%)                 |

**Method.**

- **Candidates.** Each page's title was run through `search_pages`, keeping the top hits. The built-in `near-duplicate` pairs were added.
- **Judges.** Every pair went to two cheap judges:
  - **A decision model** (TypeSafe's Jev 1.13). It returns calibrated probabilities for typed questions and never generates text. About $0.23 per 1,000 pairs.
  - **A small LLM** (GPT-6 Luna). About $0.72 per 1,000 pairs.
- **Reference.** A frontier model (Claude Opus 5.5) read every pair in B and C, and a stratified sample of 164 in A.
- **Remediation.** The small LLM proposed fixes, the decision model checked them, and the frontier model graded them.

**Findings:**

- **The reference is itself incomplete.** When the frontier model graded a proposal, it called 30 pairs real that its own first pass over the same pair had marked clean. The contradiction counts are floors. Every rate below is a model's judgment, not a person's.
- **Contradictions cluster by fact.** In B, one billing rate was stale on four pages against the reconciliation that settled it. In C, one correction (which platform a team uses) was missing from five pages. Pairwise checking reports each cluster four or five times.
- **Some contradictions sit inside one page.** A later section supersedes an earlier one that nobody edited. A pair containing that page can surface it, but pairwise checking does not target it.
- **Entity duplicates appeared only in brain A, and a computation finds all of them.** Its three duplicate person pages each share an `email` value, and no other pair of pages does. B and C carry no identity field on content pages. In B, two bookkeeping pages outside the content root share an email and are not duplicates.
- **`near-duplicate` is template noise where pages are templated.** In A, all 527 high-overlap pairs (bigram 0.6 or more) were templated pages about different entities. In B and C there is almost nothing to find.

**Detection.** Precision and recall against the reference pair labels:

| Detector                                   | B         | C         |
| ------------------------------------------ | --------- | --------- |
| Decision model `conflict` ≥ 0.3            | 40% / 59% | 55% / 66% |
| Small LLM conflict flag                    | 67% / 59% | 53% / 26% |
| **Decision model ≥ 0.2 OR small LLM flag** | 29% / 84% | 35% / 91% |

- **Asking the decision model extra questions did not help.** "Is one page stale against the other" and "do they give different values for the same thing" both scored lower than the plain conflict question, alone or combined.
- **Detection's lever is the threshold and the union of two cheap judges.** Low precision here is acceptable, because triage removes the false alarms.

**Triage.** Scored against the frontier model's grades, on the pairs it graded.

| Triage                                                                                  | B         | C         |
| --------------------------------------------------------------------------------------- | --------- | --------- |
| Small LLM, one issue per pair                                                           | 82% / 78% | 91% / 68% |
| Small LLM, every disagreement listed, then each decided                                 | 70% / 98% | 74% / 90% |
| The same, keeping claims the decision model scores ≥ 0.4 on "would a reader be misled?" | 71% / 93% | 79% / 84% |

- **One issue per pair was the main source of misses.** The LLM checked one candidate difference, found it explained, and dismissed the pair while a second contradiction sat elsewhere on the pages.
- **Listing every disagreement first fixes that,** at about $0.37 per 100 flagged pairs including the decision-model filter.
- **The LLM's own confidence on a claim carries no signal.**

**Applying fixes.** Every fix passed the decision model's verify check, which asks four yes/no questions:

1. Is every fact the fix writes stated in the two pages?
2. Does it keep the more authoritative source?
3. Can the two pages alone settle it?
4. Does it leave dated records as they were?

Results:

- **Across all three brains, a 0.8 gate on the minimum of the four answers auto-applied 14 fixes, all graded good.** The LLM's self-reported confidence on the harmful proposals was 0.84 to 0.98, so it is not a gate.
- **Relaxing the gate for annotations is not safe.** Annotations score low on questions 2 and 3 by design, so gating them on 1 and 4 alone is tempting. It added good fixes in one brain and bad ones in another.
- **The verify questions are specific to the proposal's shape.** They held on proposals that state the correct fact and why it wins. On claim-by-claim proposals, which carry quotes instead, the same four questions scored good edits lower than bad ones. Of those edits, 88% were graded good, as good as the one-issue-per-pair proposer's 85%. Retargeted questions separated them on the graded sample:
  - Is the replaced text misleading?
  - Does the new text keep every still-true fact?
  - Is every new fact on the pages?

  That gate was chosen on the sample it was scored on, so it still needs a held-out check.

- **Claim-by-claim annotations were poor** (3 of 8 graded good).
- **Mechanical failures seen:**
  - Edits that name text not occurring exactly once on the page (a quarter of edits in brain A, near zero in B and C).
  - Annotations inserted between the rows of a markdown table. Instructing the model not to do this removed it in the second prompt.

## Decisions

### Part 1: two computed checks in the core

These are pure and stay in the AGPL core. They keep invariant 1 of the consolidation loop (computed, never generated) and report through the existing tension, finding and dismissal machinery.

**1a. A template-aware `near-duplicate`.** The existing check is noise on any brain with templated pages.

- Before comparing, drop from each page's shingle set every bigram held by at least a quarter of the pages in its folder, and by at least `MIN_TEMPLATE_HOLDERS` (4) pages. What remains is what the page says, not the shape it shares.
- The share is a quarter, not half, because folders mix stubs built from a template with full pages. On a 242-page private brain with a 44-page people folder, half left 54 false pairs in that folder and a quarter left 5. The holder floor keeps a few pages telling one story from being read as a template.
- A page left with too little to compare is dropped.
- This also permits scaling past the old 400-page limit. An inverted index, blocking pairs on bigrams held by at most `MAX_BLOCKING_PAGES` pages, replaces the all-pairs pass, and `MAX_DUP_PAGES` is 2,000. `validate` loads bodies in one call, so a brain past that still skips the check and a budgeted pass waits for C6.
- **Tests:**
  - a folder of templated pages about different entities: no tension
  - two pages telling the same story inside that folder: still flagged
  - the existing golden pairs: unchanged

  `DUP_THRESHOLD` stays pinned in both directions.

**1b. A `same-identifier` tension kind.** Two or more content pages whose frontmatter carries the same value for an identity field describe one entity. It is cheap and exact where a brain records identifiers, and silent where it does not.

- **Identity fields** are `email` by default. A brain adds its own in `.isomorphic.json` with `"review": {"identityFields": [...]}`, for example a CRM record ID. The list is data; the only field-specific rule is `email`'s normalization. A brain that restricts `index.fields` must keep these keys indexed.
- **Scope:** content pages under the brain's content roots only. Folder notes and tool-maintained pages are excluded.
- **Normalization:** trim, then lowercase for `email`. Other fields compare exactly.
- **Source:** `fieldsByPath`, which `validate` already loads from the queryable frontmatter table. No page bodies, so no page-count cap.
- **One tension per group**, keyed by kind plus the sorted paths.
- **Move:** merge into the fuller page, then `move_page` the other onto it so inbound links follow.
- **Tests** in `pnpm test:consolidate`:
  - two pages sharing an email: one tension
  - three pages sharing one: one tension
  - a list-valued field
  - case and whitespace differences
  - a field declared in config
  - a folder note or a page outside the content roots with the same email: no tension

### Part 2: model-powered consolidation in `ee/`

Contradictions need a model. Since 2026-09-30, model use has a home: `ee/`, behind the `enterprise` entitlement, with every request through `ee/review/gateway.ts`.

- **Retention by provider:** OpenRouter requests carry `ZDR_PROVIDER`, which routes only to zero-data-retention endpoints. Anthropic requests, which serve Haiku first, run under the operator's own Anthropic organization's retention, which is standard unless the operator has arranged otherwise.
- **Entitled orgs only:** a brain whose org has no entitlement runs the core unchanged.
- **Spend cap:** a monthly cap per org, counted from the cost each response reports.

It uses two kinds of model:

- **The decision model** (Jev, through OpenRouter) for every yes/no judgment. Every gate below is a calibrated probability from it, so it is not swapped.
- **The small LLM** wherever text must be written. **Claude Haiku 5.5 comes first**, called on the Anthropic API with the operator's Anthropic key. Luna, through OpenRouter, is the fallback.

No frontier model is called.

**Why Haiku first.**

- It costs the same per token as Luna ($0.10 / $0.50 per million for prompts up to 100K tokens), and an operator holding Anthropic API credits pays nothing for it until they run out.
- It has a 1M-token context, so a pair of long pages never needs cutting.

**Haiku first is a gateway rule, not a consolidation rule.** The same order serves the data-policy guard's model stages (roadmap step 3): its structured-output stage writes text, so it gets Haiku first too. Its typed-decision gate stays on Jev, as consolidation's does, because the guard's severity gates are calibrated probabilities as well.

**How the gateway falls back.** The gateway gains an Anthropic adapter beside the OpenRouter one, and tries Haiku first for every text-writing request. It moves a request to Luna when:

- the deployment has no Anthropic key
- Haiku returns `stop_reason: "refusal"` (it has no server-side fallback)
- the Anthropic side reports a rate limit, exhausted credits or an overload

The run summary records which model served each request.

**Retention differs by path.** OpenRouter requests keep `ZDR_PROVIDER`. Anthropic requests, which serve Haiku first, run under the operator's own Anthropic organization's retention, which is standard unless the operator has arranged otherwise. There is no per-request flag to send on the Anthropic API.

**The measurements are Luna's.** Haiku's triage recall, proposal quality and verify behavior are unmeasured. Under the rule that changing the proposal format or model means re-grading the verify gate, the auto tier stays off for Haiku-written proposals until a graded sample exists.

1. **Candidates.** Per run:
   - Pages changed since the last run, each paired with its top five search hits.
   - The Part 1 tensions.

   A full pass is admin-requested and budgeted.

2. **Pre-scan.** Every candidate page is checked against the guard's detectors before anything reaches the gateway. A page with a high-severity detection (a private key, an API token, a card number) is never sent. Skipped pairs are counted in the run summary, so a gap never reads as clean ([`privacy-checks.md`](./privacy-checks.md)).
3. **Detect.** The decision model screens each pair when the gateway has an OpenRouter key. A pair continues when its conflict probability is at least 0.3 (`JEV_GATE`). A pair with a page over 40,000 characters skips the screen rather than being cut, and without the key every pair goes to triage. This is tuned for recall, and precision is triage's job.
4. **Triage, claim by claim.**
   - The LLM lists every point where the pages, or one page against itself, disagree about the same thing. It quotes both sides and says whether dates, scope or an existing note explain the difference.
   - For each claim it names the version that stands, using generic authority rules derived from `type:` and date fields:
     - A dated record outranks a summary of it.
     - The later dated record wins where facts changed.
     - A dated record that was accurate on its date is annotated, never rewritten.
   - It proposes one action per claim: a patch in `write_page`'s patch vocabulary, a dated note, or "needs a person".
   - The decision model then scores each claim: would a reader of the current pages be misled? Claims below 0.4 are dropped.
5. **Cluster.** Claims about the same fact are grouped across pairs, so a fact stale on five pages is one finding with five pages, not five findings. A cluster is the unit of review.
6. **Verify.**
   - The decision model answers verify questions written for the proposal's shape. For claim-by-claim patches, that means the three retargeted questions (misleading, keeps facts, supported).
   - Mechanical checks confirm that each patch applies exactly once, and that the result still parses as the same markdown structure (no table split, no broken list or fence).
7. **Tier.**
   - **Auto:** off by default. An admin enables it per brain (roadmap step 5). When enabled, it covers patch actions that clear a gate graded for that proposal shape and pass the mechanical checks.
   - **Review:** everything else with a concrete proposal, including every annotation, merge and archive.
   - **Person:** claims the pages cannot settle.
   - **Dropped:** claims triage or the claim filter rejected.

**Writes.**

- An approved or auto fix lands through the `write_page` path, so it passes through `guardStore` like any other write and through the brain's configured write mode.
- Each carries a `log.md` entry naming the finding key. Consolidation-loop invariant 7 holds: every move is reversible and logged.

**Cost.**

- Measured: under $1 per 1,000 candidate pairs to detect, and about $0.40 per 100 flagged pairs to triage.
- A full pass over a 1,000-page brain costs a few dollars. An incremental run costs cents.
- Both fit inside `DEFAULT_MONTHLY_CAP_USD`. The gateway refuses a call once the org's cap is spent, and the run records where it stopped so the next one resumes.
- **Cost on the Anthropic path.** It is computed from the response's token usage and the model's list price, because the Anthropic API reports tokens, not dollars. Haiku 5.5's tokenizer counts about 30% more tokens than its predecessor for the same text, so estimates use its own counts. Spend paid from credits still counts toward the cap, so the cap means the same thing whichever provider served the call.

**When it runs.**

- **Incrementally:** on the push webhook (roadmap step 4), for pages changed since the last run.
- **In full:** on an admin's request.

The Worker implements no Durable Object and has no cron trigger, so a pass is a cursor in D1 that each invocation advances within its budget, under the whole-brain pass rule.

### Part 3: consolidation findings in the unified queue

Roadmap step 2 extends the `validate` / `resolve` pattern into one findings queue in D1, with a finding `kind` and visibility per kind. The queue lives in the core; this design adds the consolidation kinds to it.

- **Kinds:** `conflict` and `duplicate`, beside the computed tensions.
- **Visibility:** consolidation findings are visible to editors. Policy findings stay visible to the author and admins only.
- **A row carries:**
  - key, kind and paths
  - headline and evidence (the quoted lines that disagree, scrubbed through the detectors before they are stored)
  - the proposal and the scores
  - the blob SHA of each page at check time
  - the passage quoted from each page
  - the last run that produced it or left it standing
- **Keys** follow invariant 3: never wording, and never the cluster. A conflict's key is `conflict:<sorted page pair>:<fingerprint of the disputed values>` (`conflictKey`), with one path for a page against itself. A dismissal has to outlive pages joining or leaving a cluster, so a cluster cannot be the key; a pair alone would let dismissing one fact silence another on the same pages. Triage names the disputed values, and `valuesOnPages` checks each appears word for word on its page. A changed value is a new disagreement, so an old dismissal does not cover it. Clusters are a `cluster_id` column for display, and dismissing a cluster writes one ledger entry per key.
- **Dismissals stay in the brain** (`.isomorphic/review.json`, invariant 4), so they survive a redeploy or a move to another deployment. The queue is derived state; the dismissal is the decision.
- **`validate`** counts open consolidation findings and drops dismissed ones through `filterDismissed`. A finding whose page SHAs no longer match stays open while the passages it quotes are still on their pages (`quotes`, migration 0033). Otherwise it is listed as needing a recheck, or dropped when a page it cites is now deprecated.
- **`resolve`** dismisses one by key, like any other. No new tool.
- **The Review screen** gains a consolidation section for editors, beside the admin-only policy section. Each item shows:
  - the headline
  - the pages in the cluster, with the disagreeing lines marked
  - the proposed change per page

  Approve applies it through the `write_page` path, and dismiss goes through `resolve`. Review is where most of the value lands: in the measurements, review and person items outnumbered auto items by more than five to one.

## Invariants

- **Unchanged:** the consolidation loop's invariants 3, 4, 7 and 8.
- **Invariant 1 is scoped to the core.**
  - Everything the core returns stays computed.
  - Model output comes only from `ee/`, through the gateway, for an entitled org. OpenRouter requests go to zero-data-retention endpoints; Anthropic requests run under the operator's own Anthropic organization's retention. That is processing on the operator's behalf ([`open-source-boundary.md`](./open-source-boundary.md)).
  - [`consolidation-loop.md`](./consolidation-loop.md) states the scope.
- **New:**
  - An auto-tier change requires a passing verify on the proposal itself, not a confident detection or the proposing model's own confidence.
  - Changing the proposal format means re-grading the verify gate.
  - A page with a high-severity detection never reaches the gateway.

## Not in scope

- **A generated-page marker.** Detecting pages that lag the records they summarize without a model needs a field saying a page is generated and from what. OKF does not have one. The checker finds the resulting contradictions claim by claim, which is the same pattern as a hand-written page that fell behind.
- **Auto-applying merges, archives or annotations.** They always go to review.
- **A frontier model in the pipeline.** One graded the measurements; the product runs on the two cheap models only.

## Work items

| Item | What                                                                                          | Where                    | Surface                                                                       |
| ---- | --------------------------------------------------------------------------------------------- | ------------------------ | ----------------------------------------------------------------------------- |
| C1   | Built: template-aware `near-duplicate`, scaling to `MAX_DUP_PAGES`                            | core                     | `consolidate.ts`, tests                                                       |
| C2   | Built: `same-identifier` tension                                                              | core                     | `consolidate.ts`, config field, tests                                         |
| C3   | Built: consolidation kinds in the unified findings queue, staleness, `validate` and `resolve` | core (roadmap step 2)    | D1 migration, findings, tests                                                 |
| C4   | Pipeline: candidates, pre-scan, detect, claim triage, verify, tier, through the gateway       | `ee/` (roadmap step 5)   | `ee/review/`, tests with a stubbed gateway                                    |
| C4a  | Anthropic adapter in the gateway: Haiku first, Luna fallback, cost from tokens                | `ee/`                    | `ee/review/gateway.ts`, tests pinning the fallback order and the refusal path |
| C5   | Built: claim clustering across pairs                                                          | `ee/`                    | pipeline, tests with a stubbed gateway                                        |
| C6   | Runs: webhook-triggered incremental pass, admin full pass in the background, D1 cursor        | core trigger, `ee/` work | webhook (roadmap step 4), background driver, tests                            |
| C7   | Consolidation section of the Review screen, approve and dismiss                               | core                     | `ReviewView.tsx`, browser tests                                               |
| C8   | Built: the pass between two brains of one organization                                        | `ee/`, core queue        | `review_brain`'s `against`, D1 migration, tests with a stubbed gateway        |

**How the C4 prototype differs from the plan above** (2026-11-02):

- **Detect is a Jev screen, triage is one Haiku request.** With an OpenRouter key, Jev's
  `conflict` score gates each pair at 0.3 on the question the evals measured (pages over
  40,000 characters skip the screen rather than being cut). Without one, every pair goes to
  Haiku. Each surviving claim goes back to Jev with the evals' "would a reader be misled?"
  question, dropped under 0.4; Haiku writes no score of its own, since a model's confidence
  in its own claims carried no signal in the evals. The triage prompt carries the evals'
  authority rules (primary records outrank derived pages, dated records are never
  rewritten, a generated page goes to a person naming its generator). Verify is mechanical:
  a patch must match once and leave the page's tables, lists and fences intact. A patch that
  passes goes to review; everything else, proposed notes included, goes to a person. Nothing
  decides a write unattended.
- **Retention.** Anthropic requests get the operator's Anthropic
  organization's own retention. The gateway falls back to Luna on a refusal, a rate limit,
  exhausted credits or an overload.
- **Candidates** are each page's three best search hits on its title, plus the near-duplicate
  and same-identifier tensions. A pair over `MAX_PAIR_CHARS` is skipped and counted, never cut.
  A page marked `status: deprecated` is left out and counted: on two real brains, 42 of 44
  findings between them involved a deprecated copy of pages that had since moved on.
- **The trigger** is `review_brain` with `check: "contradictions"`, admin only, a budgeted
  step per call. `validate` lists what it found and, for admins, when it last ran.
  `pnpm consolidate:report <folder> --models` runs the same pass over a local copy.
- **Clusters (C5)** come from a fact label triage writes per claim, reusing a label the
  brain's queue already holds when it is the same fact (`known_facts` in the prompt). `validate`
  shows findings sharing a label as one item, and `resolve` takes `cluster:<label>` to answer
  every member, one ledger entry each. On a 65-page private brain, one run grouped 20
  findings into 12 items; two runs with no shared queue matched about half their labels.
- **Memory.** Each checked pair is recorded with a fingerprint of both pages' versions and
  the check's own version, so a later pass checks only pairs where a page changed (on the
  same brain, a second run checked nothing and spent nothing). `fresh` forces a full recheck, and when it finishes inside one brain the queue
  holds only conflicts of pairs it selected.
  This is also what C6's incremental run needs: the webhook only has to start a pass.
- **Background passes (C6).** Today `review_brain` runs one step per call, so the client calls
  it until the pass reports finished, and stopping early leaves it half done. Instead, starting a
  pass returns at once and the Worker runs the steps itself, each a fresh invocation inside the
  same 15-second bound, resuming from the cursor and the pair memory already in D1. `validate`'s
  coverage line shows progress, and a gateway refusal still stops the pass as `stopped`. The push
  webhook and `review_brain` start the same job. The driver is a Cloudflare Queue or a cron
  trigger, not a Durable Object.
- **What is left.** Each unfinished step's reply says about how many pairs the pass has yet to
  check (`pairsLeft`). Counting them plans every pair, about 6 seconds of CPU on the slowest
  local folder timed (548 pages, 2.9 MB), so a pass counts once, in its first step, and each
  step takes off what it settled. Edits made while a pass runs are not in the count.
- **Between two brains (C8).** `review_brain` with `check: "contradictions"` and `against`
  runs the same pass over the pages of two brains in one organization, pairing a page only
  with pages of the other brain: each page's three best search hits on its title there, in
  both directions, counting only a page that holds every word of the title. Inside one brain
  a single shared word is enough; between two it pairs a long page with everything.
  A page is also paired with one it names by path or web address when both carry a `stage`,
  `state` or `status` and share no value (`ee/review/linked-status.ts`): a client page and
  its agreement seldom share a title. That pair skips the screen, and the prompt asks whether
  one page still shows as pending what the other records as done. Inside one brain linked
  pages are not paired this way. On
  19 pairs run three times each (2026-12-21, $0.045 in all) it raised all 7 lagging pairs
  every time, 6 of them invented, and none of the 12 others consistently: one real pair came
  up in 2 of 3 runs, a page still marked proposed whose own dates show the work had started.
  `pnpm consolidate:report <folder> --against <other folder>` lists the pairs for no spend,
  and with `--models` runs the pass. The caller is an admin of the brain the pass runs from and can open the
  other. A finding lands in both brains' queues: in the first with the other brain's page
  beside it (`other_brain_id`, `other_path`, `other_sha`, migration 0028), and in the other
  as a copy read from its side (`FindingCopy`), each row holding the other's key
  (`linked_key`, migration 0030). `validate` reports one only to a viewer who can open both
  brains, since it quotes both. A change to either page has its quotes checked, as inside one brain. Its key names the
  other page by a digest, because the key is written to a brain's dismissal ledger.
  Dismissing it through `resolve` writes that brain's ledger and closes the copy in the
  other brain (`answerLinkedFindings`, `closed_by_other`), unless the ledger write is still a
  pull request, when the copy stays open (`linkedAnswers`); `undismiss` opens the copy again,
  and from a brain whose copy was closed from the other side opens its own. Whoever can
  dismiss it in one brain therefore decides for both. It carries no patch and no "which
  side stands": between brains a person decides. It is never clustered. The pass has its
  own cursor per other brain (`brain_passes` kind `consolidation:<brain id>`), and the two
  brains together stay under `MAX_DUP_PAGES`. Removing a brain deletes what other brains
  hold about it.
- **A pair of pages in two brains is checked once.** What a pass between brains has checked
  is remembered per pair, not per pass (`acrossMemory`, `brain_pass_items` kind
  `consolidation:pairs`): under the brain whose id sorts first, naming the second. So a pair
  one brain's pass checked is not sent to the model again from the other brain, nor by a
  pass against one brain after a pass against all, nor by the scheduled pass after a manual
  one, until a page or the check itself changes. `fresh` ignores the memory.
- **Against every other brain.** `against: "all"` runs one pass between a brain and every
  other brain of its organization the caller can open (`brainsToCompare`, at most
  `MAX_COMPARED_BRAINS`). A page of the first brain takes its three best hits in each other
  brain, so the pass covers every pair a pass against one of them would; a page of another
  brain takes its hits in the first brain only, and two other brains are never compared with
  each other. Three hits across all the others together cost less and hid conflicts: the
  brains that say most about a title took every place. On one organization's four brains
  (2026-12-21) three per brain planned 241 pairs for the largest, against 221, and covered the
  7 of 204 pairs with one other brain that were left out before. Each finding names the brain its other page is in. A brain that cannot be
  opened is left out and named in the reply. The pass keeps one cursor
  (`consolidation:all`), all brains together stay under `MAX_DUP_PAGES`, and every brain's
  pages are still loaded whole on each call. Each pass row and remembered pair names the
  other brain it is about (`other_brain_id`, migration 0029), which is how removing a brain
  finds them. Repeating `--against` on
  `pnpm consolidate:report` runs it over local folders. Design context: [`roles-self-and-world-model.md`](./roles-self-and-world-model.md),
  section 11, step 3.
- **On a schedule, across an organization.** The Worker's cron trigger (`scheduled` in
  `src/worker.ts`, hourly) runs the organization pass (`runOrgPass`,
  `ee/review/org-pass.ts`) for every organization with the entitlement. It runs as the
  organization: no person's access is consulted and none is recorded as the actor. A brain
  is covered only when its own config says so, `"charter": {"orgChecks": true}` in
  `.isomorphic.json` (`configure_brain` with `org_checks`), whatever its visibility, and a
  brain that does not take part has its config read and nothing else. Each covered brain
  is checked against all the others by the pass above, a step at a time: one run takes
  `ORG_PASS_STEPS_PER_RUN` steps across all organizations, passes under way first, and a
  finished pass stands for `ORG_PASS_EVERY_MS` before the next. A pair is sent to the
  model once and its finding is in both brains' queues, as above. Each brain's cursor is
  the one `against: "all"` uses, though that pass compares the brains its caller can open
  and this one the brains that take part. A stopped pass (the spend cap, the provider)
  ends that organization's run.
- **The same, asked for.** `review_brain` with `against: "organization"` runs one step of
  that pass for the brain's organization (`runOrgChecksNow`), for an admin of
  the organization, since it reads brains the caller may not be able to open; the reply
  gives counts and names no brain. Repeated calls end because a pass that finished within
  `ORG_PASS_NOW_STANDS_MS` is not started again.
- **Not yet:** the push trigger and background passes for one brain (C6), and the Review
  screen section (C7).

C1 and C2 stand alone and ship first. C3 is shared with the guard's own findings and belongs to roadmap step 2. C4 and C5 are the model work. C7 is where the value lands for people, because the review tier carries most of the work.

## Open questions

- **Is Haiku as good a triager as Luna?** The claim-by-claim prompt, the claim filter and the verify gate were all measured with Luna. One graded run of Haiku on the same flagged sets settles it; until then the auto tier stays off for its proposals.
- **Should credits count toward the cap?** Counting them keeps the cap's meaning stable. Not counting them lets an operator spend credits freely and keeps the cap for real money.
- **The gates** (0.3 to detect, 0.4 per claim, the auto gate) come from three brains graded by a model whose own first pass misses real issues. They need a person-labelled sample before any default is trusted.
- **The auto gate for claim-by-claim patches is a hypothesis.** The three retargeted questions at 0.5 passed 22 of 52 graded edits, all good. The gate was chosen on those same edits, so it needs a held-out sample before auto-apply is offered for them.
- **How should claims be clustered?** Options: by the decision model on claim pairs, by a normalized subject key the LLM emits, or both.
- **Are conflict keys stable across runs?** The fingerprint is only as stable as the values triage names: `$95/hr` one run and `$95` the next is a different key. Run triage twice over the flagged sets and measure how many keys match, and how much a cluster's entries grow `.isomorphic/review.json`, before C4 fixes the format.
- **Do contradictions inside one page need their own single-page pass,** or is the pairwise pass enough in practice?
- **Queue or cron for background passes?** A Queue message per step starts the next step at once and retries a failed one; a cron trigger needs no new binding but waits up to its interval between steps. The D1 cursor is the state either way.
