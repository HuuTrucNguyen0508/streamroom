// Quick votes on the board: a question, two to six options, and one choice per voter.
// They live in the board's Yjs document under the "votes" root, one Y.Map per vote.

import { sha256 } from "@noble/hashes/sha2.js";

export const MAX_VOTES = 10;
export const MAX_VOTE_QUESTION = 120;
export const MIN_VOTE_OPTIONS = 2;
export const MAX_VOTE_OPTIONS = 6;
export const MAX_VOTE_OPTION = 60;
/** Hard cap per vote: bounds closed votes and transient grace-window overlap while open votes drop departed voters. */
export const MAX_VOTE_BALLOTS = 64;
export const MAX_VOTE_ID = 64;
export const MAX_OPTION_ID = 16;
/** Total distinct vote IDs remembered per room lifetime so removed IDs can never be reused. */
export const MAX_USED_VOTE_IDS = 4096;

/** A vote's fixed fields. Every other key in its map is a ballot: `BALLOT_PREFIX` + voter key. */
export const VOTE_FIELDS = ["id", "question", "options", "creator", "by", "closed", "closedBy"] as const;
export const BALLOT_PREFIX = "v:";
export const VOTER_KEY_RE = /^[A-Za-z0-9_-]{22}$/;
export const BALLOT_VER_RE = /^[A-Za-z0-9_-]{8,32}$/;

export interface VoteOptionSpec {
  id: string;
  text: string;
}

/** What a ballot key holds: the chosen option, the voter's name when they chose it, and a per-cast version nonce. */
export interface Ballot {
  option: string;
  name: string;
  ver: string;
}

/**
 * The public key a voter's ballots are stored under in one room. The browser keeps the secret; the
 * server derives the same key from the secret sent on join, so the key in the document can't be
 * claimed by anyone who only saw it there.
 */
export function voterKey(roomId: string, secret: string): string {
  const digest = sha256(new TextEncoder().encode(`streamroom-voter\n${roomId}\n${secret}`)).subarray(0, 16);
  let bin = "";
  for (const b of digest) bin += String.fromCharCode(b);
  return btoa(bin).replace(/\+/g, "-").replace(/\//g, "_").replace(/=+$/, "");
}

/** Text fields on a vote are one line, like checklist items. */
export function isVoteText(value: unknown, max: number): value is string {
  return typeof value === "string" && value.trim().length > 0 && value.length <= max && !/[\r\n\t]/.test(value);
}
