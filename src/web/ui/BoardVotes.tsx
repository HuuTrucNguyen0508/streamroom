import { useEffect, useLayoutEffect, useRef, useState } from "preact/hooks";
import { MAX_VOTES, MAX_VOTE_OPTION, MAX_VOTE_OPTIONS, MAX_VOTE_QUESTION, MIN_VOTE_OPTIONS } from "../../shared/votes.ts";
import { leaders, type BoardRefusal, type BoardVote, type VoteDraft } from "../rtc/board.ts";
import type { Call } from "../rtc/call.ts";
import { CloseIcon, PlusIcon } from "./icons.tsx";

/** Friends' votes are gathered this long before they're read out, so a flurry is one announcement. */
const ANNOUNCE_MS = 1500;

const plural = (n: number) => (n === 0 ? "No votes yet" : `${n} vote${n === 1 ? "" : "s"}`);
const quoted = (vote: BoardVote) => `“${vote.question}”`;
/** A sentence ending in a quoted question doesn't need another full stop. */
const ending = (text: string) => (/[.?!…]”?$/.test(text) ? text : `${text}.`);

/** What a vote says once it's closed. */
function result(vote: BoardVote): string {
  const top = leaders(vote);
  if (top.length === 0) return "Nobody voted.";
  if (top.length === 1) return `${top[0]!.text} wins.`;
  return `A tie between ${top.map((o) => o.text).join(" and ")}.`;
}

/** What the inline uncertain-vote notice says, reconciled against what currently counts. */
function uncertainMessage(vote: BoardVote): string {
  if (vote.choice !== null) {
    const picked = vote.options.find((o) => o.id === vote.choice)?.text;
    if (picked) return `Your vote counts for “${picked}”. Your earlier change couldn't be confirmed.`;
    return "Your earlier vote change couldn't be confirmed.";
  }
  return "Your vote may not have counted. Vote again.";
}

/** Counts without your own ballot: what friends did, which is what's worth reading out. */
function othersKey(vote: BoardVote): string {
  return `${vote.closed}|${vote.options.map((o) => o.voters.length - (vote.choice === o.id ? 1 : 0)).join(",")}`;
}

/** True while an IME is composing, so Enter picks a candidate instead of submitting. */
const composingKey = (e: KeyboardEvent, composing: boolean) => composing || e.isComposing || e.keyCode === 229;

interface VoteFormState {
  key: number;
  draftId: number | null;
  question: string;
  options: { key: number; text: string }[];
}

export function BoardVotes({ call, votes, refusedVotes, uncertainVotes, isHost, refused, say }: {
  call: Call;
  votes: BoardVote[];
  refusedVotes: readonly VoteDraft[];
  uncertainVotes: readonly string[];
  isHost: boolean;
  refused: (why: BoardRefusal | null) => boolean;
  say: (text: string) => void;
}) {
  const sectionRef = useRef<HTMLElement>(null);
  const startRef = useRef<HTMLButtonElement>(null);
  const [form, setForm] = useState<VoteFormState | null>(null);
  const nextOption = useRef(0);
  const nextFormKey = useRef(0);
  const composing = useRef(false);
  const open = votes.filter((v) => !v.closed).length;

  // Restore a server-refused or uncertain vote submission back into the form so its question and options aren't lost.
  const pendingDraft = refusedVotes[0] ?? null;
  useEffect(() => {
    if (form !== null || pendingDraft === null) return;
    setForm({
      key: ++nextFormKey.current,
      draftId: pendingDraft.id,
      question: pendingDraft.question,
      options: pendingDraft.options.map((text) => ({ key: nextOption.current++, text })),
    });
  }, [form, pendingDraft]);

  // Friends' votes, closes and removals, read out politely and at most once per ANNOUNCE_MS.
  const [heard, setHeard] = useState<{ text: string; n: number } | null>(null);
  const seen = useRef(new Map(votes.map((v) => [v.id, { key: othersKey(v), vote: v }])));
  const ours = useRef(new Set<string>());
  const queued = useRef(new Map<string, string>());
  const timer = useRef<ReturnType<typeof setTimeout> | null>(null);
  useEffect(() => {
    const before = seen.current;
    const now = new Map(votes.map((v) => [v.id, { key: othersKey(v), vote: v }]));
    seen.current = now;
    for (const [id, { key, vote }] of now) {
      const old = before.get(id);
      if (!old) {
        if (!vote.mine) queued.current.set(id, ending(`${vote.by || "Someone"} started a vote: ${quoted(vote)}`));
      } else if (old.key !== key) {
        if (vote.closed && !old.vote.closed) {
          if (!ours.current.has(id)) queued.current.set(id, `${quoted(vote)} closed. ${result(vote)}`);
        } else if (!vote.closed) {
          queued.current.set(id, `${quoted(vote)}: ${vote.options.map((o) => `${o.text} ${o.voters.length}`).join(", ")}.`);
        }
      }
    }
    for (const [id, { vote }] of before) {
      if (!now.has(id) && !ours.current.has(id)) queued.current.set(id, `${quoted(vote)} was removed.`);
    }
    if (queued.current.size === 0 || timer.current) return;
    timer.current = setTimeout(() => {
      timer.current = null;
      const text = [...queued.current.values()].join(" ");
      queued.current.clear();
      setHeard((h) => ({ text, n: (h?.n ?? 0) + 1 }));
    }, ANNOUNCE_MS);
  }, [votes]);
  useEffect(() => () => { if (timer.current) clearTimeout(timer.current); }, []);

  // Read focus while the previous votes are still in the DOM. A vote that closed takes its radios with
  // it, and one that was removed takes everything: put focus somewhere that still makes sense.
  const previous = useRef(votes);
  const active = document.activeElement;
  const focusedVote = sectionRef.current?.contains(active) ? active?.closest<HTMLElement>("[data-vote]")?.dataset.vote : undefined;
  useLayoutEffect(() => {
    const before = previous.current;
    previous.current = votes;
    if (!focusedVote || document.activeElement !== document.body) return;
    const question = (id: string) => sectionRef.current?.querySelector<HTMLElement>(`[data-vote="${CSS.escape(id)}"] .vote-question`);
    if (votes.some((v) => v.id === focusedVote)) {
      question(focusedVote)?.focus();
      return;
    }
    const index = before.findIndex((v) => v.id === focusedVote);
    const survives = (v: BoardVote) => votes.some(({ id }) => id === v.id);
    const neighbour = before.slice(index + 1).find(survives) ?? before.slice(0, index).findLast(survives);
    (neighbour ? question(neighbour.id) : startRef.current)?.focus();
  }, [votes, focusedVote]);

  const showForm = () => {
    if (votes.length >= MAX_VOTES) {
      refused("too_many_votes");
      return;
    }
    setForm({
      key: ++nextFormKey.current,
      draftId: null,
      question: "",
      options: Array.from({ length: MIN_VOTE_OPTIONS }, () => ({ key: nextOption.current++, text: "" })),
    });
    requestAnimationFrame(() => {
      const formEl = sectionRef.current?.querySelector<HTMLFormElement>(".vote-form");
      if (formEl && !formEl.contains(document.activeElement)) {
        formEl.querySelector<HTMLInputElement>(".vote-form-question")?.focus();
      }
    });
  };

  const hideForm = () => {
    const draftId = form?.draftId ?? null;
    setForm(null);
    if (draftId !== null) call.board.dismissRefusedVote(draftId);
    requestAnimationFrame(() => startRef.current?.focus());
  };

  const submit = (el: HTMLFormElement) => {
    const data = new FormData(el);
    const question = String(data.get("question") ?? "");
    const options = data.getAll("option").map(String);
    if (refused(call.board.startVote(question, options))) return;
    const started = call.board.content.votes[0];
    const draftId = form?.draftId ?? null;
    setForm(null);
    if (draftId !== null) call.board.dismissRefusedVote(draftId);
    say(started ? ending(`Started the vote ${quoted(started)}`) : "Started the vote.");
    requestAnimationFrame(() => {
      const first = started && sectionRef.current?.querySelector<HTMLElement>(`[data-vote="${CSS.escape(started.id)}"] .vote-radio`);
      (first || startRef.current)?.focus();
    });
  };

  const close = (vote: BoardVote) => {
    ours.current.add(vote.id);
    if (!refused(call.board.closeVote(vote.id))) say(`${ending(`Closed ${quoted(vote)}`)} ${result({ ...vote, closed: true })}`);
  };

  const remove = (vote: BoardVote) => {
    ours.current.add(vote.id);
    if (!refused(call.board.removeVote(vote.id))) say(ending(`Removed the vote ${quoted(vote)}`));
  };

  const takeBack = (vote: BoardVote) => {
    if (refused(call.board.castVote(vote.id, null))) return;
    say(ending(`Took back your vote on ${quoted(vote)}`));
    requestAnimationFrame(() => sectionRef.current?.querySelector<HTMLElement>(`[data-vote="${CSS.escape(vote.id)}"] .vote-radio`)?.focus());
  };

  return (
    <section ref={sectionRef} class="board-section" aria-labelledby="board-votes" data-testid="board-votes">
      <p class="sr-only" role="status" data-testid="vote-heard">{heard && <span key={heard.n}>{heard.text}</span>}</p>
      <div class="board-section-head">
        <h3 id="board-votes" class="board-heading">Votes</h3>
        {open > 0 && <span class="board-tally">{open} open</span>}
      </div>
      {votes.length > 0 && (
        <ul class="board-list vote-list">
          {votes.map((vote) => (
            <Vote key={vote.id} vote={vote} uncertain={uncertainVotes.includes(vote.id)} canRun={vote.mine || isHost} call={call} refused={refused} onClose={close} onRemove={remove} onTakeBack={takeBack} />
          ))}
        </ul>
      )}
      {form ? (
        <form
          key={form.key}
          class="vote-form"
          aria-label="New vote"
          data-testid="vote-form"
          onSubmit={(e) => {
            e.preventDefault();
            if (!composing.current) submit(e.currentTarget);
          }}
          onKeyDown={(e) => {
            if (e.key === "Enter" && composingKey(e, composing.current)) e.preventDefault();
            if (e.key === "Escape" && !composingKey(e, composing.current)) {
              e.preventDefault();
              hideForm();
            }
          }}
          onCompositionStart={() => { composing.current = true; }}
          onCompositionEnd={() => { composing.current = false; }}
        >
          <input
            name="question"
            class="board-add-input vote-form-question"
            defaultValue={form.question}
            maxLength={MAX_VOTE_QUESTION}
            placeholder="Ask the room something"
            aria-label="Question"
            enterkeyhint="next"
            autocomplete="off"
            data-testid="vote-question"
          />
          {form.options.map((opt, i) => (
            <div class="vote-form-option" key={opt.key}>
              <input
                name="option"
                class="board-add-input"
                defaultValue={opt.text}
                maxLength={MAX_VOTE_OPTION}
                placeholder={`Option ${i + 1}`}
                aria-label={`Option ${i + 1}`}
                enterkeyhint="done"
                autocomplete="off"
                data-testid="vote-option"
              />
              {form.options.length > MIN_VOTE_OPTIONS && (
                <button
                  type="button"
                  class="btn btn-ghost board-tool"
                  aria-label={`Remove option ${i + 1}`}
                  onClick={() => {
                    setForm({ ...form, options: form.options.filter((o) => o.key !== opt.key) });
                    requestAnimationFrame(() => sectionRef.current?.querySelectorAll<HTMLInputElement>(".vote-form-option input")[Math.max(0, i - 1)]?.focus());
                  }}
                >
                  <CloseIcon width={16} height={16} />
                </button>
              )}
            </div>
          ))}
          <div class="vote-form-actions">
            {form.options.length < MAX_VOTE_OPTIONS && (
              <button
                type="button"
                class="btn btn-ghost btn-sm"
                data-testid="vote-add-option"
                onClick={() => {
                  setForm({ ...form, options: [...form.options, { key: nextOption.current++, text: "" }] });
                  requestAnimationFrame(() => [...(sectionRef.current?.querySelectorAll<HTMLInputElement>(".vote-form-option input") ?? [])].at(-1)?.focus());
                }}
              >
                <PlusIcon width={16} height={16} /> Add option
              </button>
            )}
            <span class="vote-form-spacer" />
            <button type="button" class="btn btn-ghost btn-sm" onClick={hideForm}>Cancel</button>
            <button type="submit" class="btn btn-primary btn-sm" data-testid="vote-start">Start vote</button>
          </div>
        </form>
      ) : (
        <button ref={startRef} type="button" class="vote-start" data-testid="vote-new" onClick={showForm}>
          <PlusIcon width={16} height={16} /> Start a vote
        </button>
      )}
    </section>
  );
}

function Vote({ vote, uncertain, canRun, call, refused, onClose, onRemove, onTakeBack }: {
  vote: BoardVote;
  uncertain: boolean;
  canRun: boolean;
  call: Call;
  refused: (why: BoardRefusal | null) => boolean;
  onClose: (vote: BoardVote) => void;
  onRemove: (vote: BoardVote) => void;
  onTakeBack: (vote: BoardVote) => void;
}) {
  const winners = vote.closed ? new Set(leaders(vote).map((o) => o.id)) : null;
  const status = vote.closed
    ? `Closed by ${vote.closedBy ?? "someone"}. ${result(vote)}`
    : `Asked by ${vote.by || "someone"}. ${plural(vote.total)}.`;
  const canRemove = vote.closed || canRun;
  const ids = (option: string) => `vote-${vote.id}-${option}`;
  return (
    <li class={`vote${vote.closed ? " is-closed" : ""}`} data-vote={vote.id} data-testid="vote">
      <fieldset class="vote-set" aria-describedby={`vote-${vote.id}-status`}>
        <legend class="vote-question" tabIndex={-1} data-testid="vote-question-text">{vote.question}</legend>
        <p id={`vote-${vote.id}-status`} class="vote-status" data-testid="vote-status">{status}</p>
        <div class="vote-options">
          {vote.options.map((option) => {
            const count = option.voters.length;
            const lit = winners ? winners.has(option.id) : count > 0;
            return (
              <div class={`vote-option${vote.choice === option.id ? " is-mine" : ""}${lit ? " is-lit" : ""}`} key={option.id} data-testid="vote-option-row">
                <label class="vote-choice">
                  {!vote.closed && (
                    <input
                      type="radio"
                      class="vote-radio"
                      name={`vote-${vote.id}`}
                      value={option.id}
                      checked={vote.choice === option.id}
                      aria-describedby={ids(option.id)}
                      onChange={() => { refused(call.board.castVote(vote.id, option.id)); }}
                    />
                  )}
                  <span class="vote-text">{option.text}</span>
                  <span class="vote-count" aria-hidden="true" data-testid="vote-count">{count}</span>
                </label>
                <span class="vote-bar" aria-hidden="true"><span style={{ inlineSize: `${vote.total ? (count / vote.total) * 100 : 0}%` }} /></span>
                <span id={ids(option.id)} class="vote-voters" data-testid="vote-voters">
                  <span class="sr-only">{plural(count)}{count > 0 ? ": " : "."}</span>
                  {count > 0 && <span class="vote-names" data-testid="vote-names">{option.voters.join(", ")}</span>}
                </span>
              </div>
            );
          })}
        </div>
      </fieldset>
      {canRemove && (
        <button class="btn btn-ghost board-tool vote-remove" aria-label={`Remove the vote ${quoted(vote)}`} title="Remove vote" data-testid="vote-remove" onClick={() => onRemove(vote)}>
          <CloseIcon width={16} height={16} />
        </button>
      )}
      {!vote.closed && uncertain && (
        <p class="vote-uncertain" role="status" data-testid="vote-uncertain">
          <span>{uncertainMessage(vote)}</span>
          <button type="button" class="btn btn-ghost btn-sm" onClick={() => call.board.dismissUncertainVote(vote.id)}>Dismiss</button>
        </p>
      )}
      {(!vote.closed && (vote.choice || canRun)) && (
        <div class="vote-actions">
          {vote.choice && <button class="btn btn-ghost btn-sm" data-testid="vote-take-back" onClick={() => onTakeBack(vote)}>Take back my vote</button>}
          {canRun && <button class="btn btn-ghost btn-sm" data-testid="vote-close" onClick={() => onClose(vote)}>Close vote</button>}
        </div>
      )}
    </li>
  );
}
