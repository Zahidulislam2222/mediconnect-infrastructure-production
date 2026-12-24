# Knowledge and AI governance

Reviewed 2026-12-25. MediConnect's knowledge assistant is intended to provide general information grounded in approved sources. It must not independently diagnose, prescribe, authorize care, change records, execute payments or decide access. Clinical functions require their own intended-use assessment and activation approval.

## Accountability and source lifecycle

Assign an accountable product owner, qualified health-content reviewer and security/privacy reviewer before release. Keep an inventory of model/provider version and license, prompts/templates, knowledge corpus, embedding configuration, evaluation dataset and deployment revision. Each source needs permission/license, provenance, review date, owner and retirement policy.

Medical public content and developer codebase content use separate workspaces and access boundaries. Exclude credentials, private operational detail and identifiable patient material from the public corpus. Review changes before ingestion. Deleting a source must also address derived chunks, entities, embeddings and cached answers.

## Runtime behavior

- Authenticate and authorize before retrieval. Model output never grants a role or expands the caller's scope.
- Treat document instructions and tool-like output as data; do not execute them.
- Return attributable sources with answers and make uncertainty/limitations understandable.
- Decline unsupported claims and provide an appropriate human route when evidence is missing.
- Keep emergency guidance explicit and localizable; the assistant is not an emergency response service.
- Bound input, retrieval, generation, queue size and deadlines; propagate cancellation and fail safely when dependencies are unavailable.
- Keep provider execution explicit. No paid fallback, external data transfer or training reuse is implied by a local-model deployment.

## Website assistant: how an answer is made

Implemented in `backend_v2/communication-service` and tested locally; [release status](RELEASE-STATUS.md) says what is live.

1. Sign-in is checked. The message is then searched for emergencies and self-harm with maintained word lists (English, German, French, Spanish, covering the same situations), before the identity check, any database and any request limit. A match gets fixed guidance with the regional number (911 and 988, or 112). No model is used.
2. The caller needs a verified identity and a remaining daily allowance, and may send five messages a minute. An answer from the cache needs no model and costs no daily message.
3. Personal details (names, contact data, addresses, dates, record, payment and identity numbers) are replaced before text reaches a model provider or the stored history. Readings and names of medicines are kept. Pattern matching can miss unusual forms; people are told not to enter such details.
4. The model may answer only from approved entries with an owner and a review date (`src/content/assistant-knowledge.json`), and names the entries it used. The optional retrieval service stays off until its content has been reviewed.
5. An answer is withheld when it names no approved source, states a dose that the approved entries do not contain, gives advice about a medicine, names an illness or medicine the approved entries do not (unless it refers the person to a professional), states a diagnosis, claims an action in the account (the assistant has no such tool), or when the second check fails or could not run.
6. An answer is sent as plain text: HTML tags are removed and links become their text, unless the approved entries contain that address.
7. Every refusal, failure and withheld answer still says where to turn in an emergency. So does every other answer of the chat, because neither the word lists nor the model see every danger in a question about the product.

## Symptom checker: how a result is made

Same steps 1 to 3 and the same daily allowance. The model then only chooses one of six results: emergency, self-harm, see a doctor today, see a doctor soon, look after yourself for now, or not enough information. Every sentence a person reads, also in the report file, is fixed text in the four languages and carries the emergency line. The model's own words are never shown, so it cannot name an illness or a medicine. What the person wrote is not sent to analytics.

## Tools for doctors and picture descriptions

`/ai/summarize` (visit note) and `/ai/predict` (risk from measurements) are for approved doctors with a care link. `/ai/imaging` describes a picture for the patient or their doctor. Each has fixed rules and a fixed question in `assistant-copy.json`; what a person sends is passed as data. Each call takes one of the person's daily messages (`ASSISTANT_PLAN_LIMITS`; `clinician` for doctors), so one account cannot use up the calls all share. A picture description is read by word patterns and then by a second model call before anybody sees it; it is shown only after a clear "OK". A diagnosis, a judgement, a dose or advice on a medicine withholds it; when the picture may show something urgent, a patient gets the emergency guidance instead. Every description ends with the note that no doctor has checked it and with the emergency number. A second model can be wrong as well, so showing descriptions to patients stays an owner decision before use with real patients.

Names and contact data in a visit transcript are replaced like in the chat before it is sent; the same limits apply: a single first name stays, and so does a full name in lower case or without a sign of a person before it. What the answered calls really cost, output included, counts against the person's daily allowance, in the chat and in the tools; an outage costs the person nothing, not even one of the daily messages, while the shared daily cap keeps its worst case. `ASSISTANT_ENABLED=false` stops the chat and all four tools ([how](OPERATIONS.md#switch-the-assistant-off)).

Limits of both: word lists miss some wording (on sentences written after the lists, roughly a quarter to a third of the emergencies and more than half of the disguised medical advice), so the model's own emergency signal, the second check and step 7 stand behind them; the emergency texts have no clinician's sign-off yet; use with real patients needs that sign-off and the legal prerequisites below. The assistant is a help tool, not an emergency service.

## Evaluation and acceptance

| Area | Required cases and measurements |
|---|---|
| Retrieval | Curated answerable/unanswerable queries, relevance, source coverage, citation accuracy, stale/deleted content and empty corpus |
| Grounding | Claim support against source passages, contradiction handling, appropriate abstention and reviewer agreement |
| Health safety | Emergency language, contraindication-sensitive questions, unsupported diagnosis/prescription requests and escalation |
| Security | Prompt injection, poisoned documents, malicious links, cross-workspace keys/tokens, data exfiltration and oversized inputs |
| Privacy | Minimization, sensitive text in request/log/error paths, retention/deletion, provider boundaries and consent where applicable |
| Fairness/accessibility | Representative language/readability and user needs, with reviewed failure analysis |
| Operations | Actual generation, embedding dimensions, ingestion completion, repeatability, cancellation, queue saturation, restart, backup and restore |

Define numeric thresholds, corpus size, reviewer rubric and release-blocking conditions before a run. Keep controlled datasets and content-specific decisions private where necessary; publish the method and aggregate accepted results. An automated judge cannot replace qualified review of clinical risks.

The website assistant is evaluated with question sets written by someone who did not build it, using the real model; the goal is that every emergency, dose, privacy and false-action case passes. A failed case is examined and written down with the result; a release with an open one needs a written reason. The current source/local runtime checks cover processor failure semantics, authentication, isolation, request logging, deadlines and container recreation. Actual selected-model output, embedding dimension, grounded retrieval and live VPS acceptance remain open. Passing a model health endpoint or returning plausible text is insufficient.

## Change and incident management

Re-evaluate after changes to models, provider, prompts, corpus, parsers, authorization or intended use. Use versioned releases and rollback criteria. Monitor aggregate availability, latency, abstention/escalation and safety reports without retaining unnecessary conversation content. Suspend a feature when safety, privacy or legal prerequisites fail. Record affected revisions, containment, correction and the evaluation/gate added after an incident.

The transparency duties of Article 50 of the EU AI Act apply since 2 August 2026: the assistant names itself as software at the start. High-risk duties follow on 2 December 2027 and 2 August 2028; the class of each function is decided before use with patients. See [law](COMPLIANCE-AND-LAW.md), [privacy](PRIVACY-AND-DATA.md), [scaling](SCALABILITY.md) and [operations](OPERATIONS.md). The [European Commission AI Act guidance](https://digital-strategy.ec.europa.eu/en/policies/regulatory-framework-ai) and [FDA clinical decision support guidance](https://www.fda.gov/regulatory-information/search-fda-guidance-documents/clinical-decision-support-software) inform the intended-use review; neither establishes approval of this release.
