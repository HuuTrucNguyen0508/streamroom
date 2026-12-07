// Server checks for the board's votes: the shape of every vote, and who may change what.
// The board's other checks only look at the document a change leaves behind. Votes also compare
// it with the document before the change, because a ballot or a close belongs to someone.

import * as Y from "yjs";
import { MAX_NAME_LENGTH, type BoardRejection } from "../shared/protocol.ts";
import {
  BALLOT_PREFIX,
  BALLOT_VER_RE,
  MAX_OPTION_ID,
  MAX_USED_VOTE_IDS,
  MAX_VOTES,
  MAX_VOTE_BALLOTS,
  MAX_VOTE_ID,
  MAX_VOTE_OPTION,
  MAX_VOTE_OPTIONS,
  MAX_VOTE_QUESTION,
  MIN_VOTE_OPTIONS,
  VOTER_KEY_RE,
  VOTE_FIELDS,
  isVoteText,
  type VoteOptionSpec,
} from "../shared/votes.ts";

/**
 * One vote as the server reads it. `ref` names the Yjs item that holds the vote or ballot, so a copy
 * that looks the same still counts as a different one: a write into the original would be lost.
 */
export interface PollRecord {
  ref: string;
  id: string;
  question: string;
  options: VoteOptionSpec[];
  creator: string;
  by: string;
  closed: boolean;
  closedBy: string | null;
  ballots: Map<string, { option: string; name: string; ver: string; ref: string }>;
}

/** Who sent a change: their voter key (null for a client that sent none), name and host status. */
export interface VoteAuthor {
  key: string | null;
  name: string;
  host: boolean;
}

const INVALID = { code: "board_invalid", message: "The board couldn't apply that change." } as const;
const CLOSED = { code: "board_invalid", message: "That vote has closed." } as const;
const NOT_YOURS_CLOSE = { code: "board_invalid", message: "Only the person who started a vote, or the host, can close it." } as const;
const NOT_YOURS_REMOVE = { code: "board_invalid", message: "Only the person who started a vote, or the host, can remove it while it's open." } as const;

const VOTE_FIELD_SET = new Set<string>(VOTE_FIELDS);

/** Names are cleaned to 32 code points on join, which is up to 64 UTF-16 units. */
const isName = (v: unknown): v is string => typeof v === "string" && v.length > 0 && v.length <= MAX_NAME_LENGTH * 2;

const isPlain = (v: unknown): v is Record<string, unknown> =>
  typeof v === "object" && v !== null && Object.getPrototypeOf(v) === Object.prototype;

const refOf = (item: Y.Item | null): string => (item ? `${item.id.client}:${item.id.clock}` : "");

/** Every vote on the board, or why the votes are malformed or over a limit. */
export function readPolls(doc: Y.Doc): PollRecord[] | BoardRejection {
  const votes = doc.getArray<unknown>("votes");
  if (votes._map.size > 0) return INVALID;
  const polls: PollRecord[] = [];
  const ids = new Set<string>();
  for (let part = votes._start; part; part = part.right) {
    if (part.deleted) continue;
    if (!(part.content instanceof Y.ContentType)) return INVALID;
    const map = part.content.type;
    if (!(map instanceof Y.Map) || map._start !== null) return INVALID;
    const poll = readPoll(map);
    if (!("id" in poll)) return poll;
    if (ids.has(poll.id)) return INVALID;
    ids.add(poll.id);
    polls.push(poll);
  }
  if (polls.length > MAX_VOTES) return { code: "board_full", message: `The board holds up to ${MAX_VOTES} votes.` };
  return polls;
}

function readPoll(map: Y.Map<unknown>): PollRecord | BoardRejection {
  const fields: Record<string, unknown> = {};
  const ballots: PollRecord["ballots"] = new Map();
  for (const [key, item] of map._map) {
    if (item.deleted) continue;
    const value = map.get(key);
    if (key.startsWith(BALLOT_PREFIX)) {
      const voter = key.slice(BALLOT_PREFIX.length);
      if (!VOTER_KEY_RE.test(voter) || !isPlain(value) || Object.keys(value).length !== 3) return INVALID;
      const { option, name, ver } = value;
      if (typeof option !== "string" || !isName(name) || typeof ver !== "string" || !BALLOT_VER_RE.test(ver)) return INVALID;
      ballots.set(voter, { option, name, ver, ref: refOf(item) });
    } else if (VOTE_FIELD_SET.has(key)) {
      fields[key] = value;
    } else {
      return INVALID;
    }
  }
  const { id, question, options, creator, by, closed, closedBy } = fields;
  if (typeof id !== "string" || id.length === 0 || id.length > MAX_VOTE_ID) return INVALID;
  if (!isVoteText(question, MAX_VOTE_QUESTION)) return INVALID;
  const choices = readOptions(options);
  if (!choices) return INVALID;
  if (typeof creator !== "string" || !VOTER_KEY_RE.test(creator) || !isName(by)) return INVALID;
  if (typeof closed !== "boolean" || (closed ? !isName(closedBy) : closedBy !== null)) return INVALID;
  for (const ballot of ballots.values()) if (!choices.some((o) => o.id === ballot.option)) return INVALID;
  if (ballots.size > MAX_VOTE_BALLOTS) return { code: "board_full", message: `A vote takes up to ${MAX_VOTE_BALLOTS} voters.` };
  return { ref: refOf(map._item), id, question, options: choices, creator, by, closed, closedBy: closed ? closedBy as string : null, ballots };
}

function readOptions(value: unknown): VoteOptionSpec[] | null {
  if (!Array.isArray(value) || value.length < MIN_VOTE_OPTIONS || value.length > MAX_VOTE_OPTIONS) return null;
  const ids = new Set<string>();
  const out: VoteOptionSpec[] = [];
  for (const option of value) {
    if (!isPlain(option) || Object.keys(option).length !== 2) return null;
    const { id, text } = option;
    if (typeof id !== "string" || id.length === 0 || id.length > MAX_OPTION_ID || ids.has(id)) return null;
    if (!isVoteText(text, MAX_VOTE_OPTION)) return null;
    ids.add(id);
    out.push({ id, text });
  }
  return out;
}

/**
 * What a change did to the votes, judged against who sent it:
 * - a new vote is started by its sender, open, with no ballot but the sender's own;
 * - a vote's question, options and starter never change;
 * - a ballot is added, changed or taken back only by its own voter, and only while the vote is open;
 * - only the starter or the host closes a vote, and a closed vote stays closed;
 * - only the starter or the host removes an open vote. Anyone removes a closed one.
 */
export function voteChangeProblem(
  before: PollRecord[],
  after: PollRecord[],
  author: VoteAuthor,
  usedIds?: ReadonlySet<string>,
): BoardRejection | null {
  const was = new Map(before.map((poll) => [poll.id, poll]));
  const now = new Map(after.map((poll) => [poll.id, poll]));
  const runs = (poll: PollRecord) => author.host || (author.key !== null && author.key === poll.creator);

  for (const old of before) {
    if (now.get(old.id)?.ref === old.ref) continue;
    // Removed, or swapped for a copy, which removes the original.
    if (!old.closed && !runs(old)) return NOT_YOURS_REMOVE;
  }

  let added = 0;
  for (const poll of after) {
    const old = was.get(poll.id);
    if (old?.ref !== poll.ref) {
      if (usedIds?.has(poll.id)) return INVALID;
      if (author.key === null || poll.creator !== author.key || poll.by !== author.name || poll.closed) return INVALID;
      for (const [voter, ballot] of poll.ballots) if (voter !== author.key || ballot.name !== author.name) return INVALID;
      added++;
      continue;
    }
    if (poll.question !== old.question || poll.creator !== old.creator || poll.by !== old.by
      || JSON.stringify(poll.options) !== JSON.stringify(old.options)) return INVALID;
    if (old.closed && !poll.closed) return INVALID;
    if (poll.closed && poll.closedBy !== old.closedBy) {
      // Closing, or closing at the same moment as someone else who also may.
      if (!runs(poll)) return NOT_YOURS_CLOSE;
      if (poll.closedBy !== author.name) return INVALID;
    }
    for (const voter of new Set([...old.ballots.keys(), ...poll.ballots.keys()])) {
      const a = old.ballots.get(voter);
      const b = poll.ballots.get(voter);
      if (a?.ref === b?.ref && a?.option === b?.option && a?.name === b?.name && a?.ver === b?.ver) continue;
      if (old.closed) return CLOSED;
      if (voter !== author.key || (b && b.name !== author.name)) return INVALID;
    }
  }
  if (usedIds && usedIds.size + added > MAX_USED_VOTE_IDS) {
    return { code: "board_full", message: "This room has reached its vote history limit." };
  }
  return null;
}
