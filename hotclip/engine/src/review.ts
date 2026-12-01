import { adjustCandidateBoundary, piecesText } from "./shared/boundary";
import { editSegmentText } from "./shared/edit-transcript";
import { clipDurationSec } from "./shared/pieces";
import { clipText, REVIEW_MAX_SEC, REVIEW_MIN_SEC, snapToWordEdge, wordsInWindow } from "./shared/review";
import type { ClipPiece, HighlightCandidate } from "./shared/api-types";
import type { Session } from "./workspace";

export type Approval = "keep" | "reject";
type ReviewAction =
  | { type: "text"; segmentId: number; text: string }
  | { type: "add"; title: string; segmentIds: number[] }
  | { type: "add"; title: string; pieces: ClipPiece[] }
  | { type: "decision"; id: number; value: Approval | "clear" }
  | { type: "reset"; id: number }
  | { type: "title"; id: number; title: string }
  | { type: "step"; id: number; edge: "start" | "end"; direction: 1 | -1 }
  | { type: "bounds"; id: number; startSec: number; endSec: number; snap?: boolean }
  | { type: "pieces"; id: number; pieces: ClipPiece[] };

function validatePieces(pieces: ClipPiece[], limit: number) {
  if (!Array.isArray(pieces) || !pieces.length || pieces.some((piece, i) =>
    !piece || !Number.isFinite(piece.startSec) || !Number.isFinite(piece.endSec) || piece.startSec < 0 ||
    piece.endSec <= piece.startSec || piece.endSec > limit + 0.001 || (i > 0 && pieces[i - 1].endSec > piece.startSec)
  )) throw new Error("Invalid ranges: use ordered, disjoint ranges within the source duration.");
  const duration = pieces.reduce((sum, piece) => sum + piece.endSec - piece.startSec, 0);
  if (duration < REVIEW_MIN_SEC - 0.001 || duration > REVIEW_MAX_SEC + 0.001) {
    throw new Error("Manual candidates must include 3–120 seconds of material.");
  }
}

function timeEdit(state: Session, clip: HighlightCandidate, pieces: ClipPiece[]) {
  validatePieces(pieces, state.transcript.durationSec);
  return {
    ...clip, startSec: pieces[0].startSec, endSec: pieces.at(-1)!.endSec,
    pieces: pieces.length > 1 ? pieces : undefined, manualBounds: true,
    text: piecesText(state.transcript, pieces)
  };
}

export function review(state: Session, actions: ReviewAction[]) {
  if (!Array.isArray(actions) || !actions.length) throw new Error("Provide review actions.");
  for (const action of actions) {
    if (action.type === "text") {
      if (typeof action.text !== "string" || !action.text.trim() ||
          !state.transcript.segments.some((segment) => segment.id === action.segmentId)) {
        throw new Error("Text review requires an existing segment and non-empty replacement.");
      }
      state.transcript = editSegmentText(state.transcript, action.segmentId, action.text);
      for (const clip of state.candidates) {
        clip.text = clip.pieces?.length ? piecesText(state.transcript, clip.pieces)
          : clipText(state.transcript, clip.startSec, clip.endSec);
      }
      delete state.pendingAlignment;
      continue;
    }

    if (action.type === "add") {
      if (typeof action.title !== "string" || !action.title.trim()) throw new Error("Manual candidate requires a title.");
      const pieces = "pieces" in action ? action.pieces : (() => {
        if (!Array.isArray(action.segmentIds) || !action.segmentIds.length) throw new Error("Provide selected segment IDs.");
        const ids = new Set(action.segmentIds);
        const selected = state.transcript.segments.filter((segment) => ids.has(segment.id));
        if (selected.length !== ids.size) throw new Error("Unknown transcript segment.");
        const groups: ClipPiece[] = [];
        for (const segment of selected) {
          const index = state.transcript.segments.indexOf(segment);
          if (groups.length && ids.has(state.transcript.segments[index - 1]?.id)) {
            groups[groups.length - 1].endSec = segment.endSec;
          } else {
            groups.push({ startSec: segment.startSec, endSec: segment.endSec });
          }
        }
        return groups;
      })();
      const id = Math.max(0, ...state.candidates.map((clip) => clip.id)) + 1;
      const first = pieces?.[0];
      const initial: HighlightCandidate = {
        id, startSec: 0, endSec: 0, text: "", title: action.title.trim(),
        hook: first ? clipText(state.transcript, first.startSec, first.endSec).slice(0, 140) : "",
        reason: "手动选段", boundary: "segment", keywords: [], score: 0,
        recommended: false, reviewNote: "", gate: "review"
      };
      state.candidates.push(timeEdit(state, initial, pieces));
      state.decisions[id] = "keep";
      continue;
    }

    const index = state.candidates.findIndex((clip) => clip.id === action.id);
    if (index < 0) throw new Error("Unknown candidate ID: " + action.id);
    const clip = state.candidates[index];
    switch (action.type) {
      case "decision":
        if (action.value === "clear") delete state.decisions[clip.id];
        else if (action.value === "keep" || action.value === "reject") state.decisions[clip.id] = action.value;
        else throw new Error("Unknown decision.");
        break;
      case "reset": {
        const baseline = state.originals.find((item) => item.id === clip.id);
        if (!baseline) throw new Error("Manual candidates have no AI boundaries to restore.");
        const original = { ...clip, startSec: baseline.startSec, endSec: baseline.endSec,
          pieces: structuredClone(baseline.pieces), manualBounds: baseline.manualBounds };
        original.text = original.pieces?.length ? piecesText(state.transcript, original.pieces)
          : clipText(state.transcript, original.startSec, original.endSec);
        state.candidates[index] = original;
        break;
      }
      case "title":
        if (typeof action.title !== "string" || !action.title.trim()) throw new Error("Candidate title cannot be empty.");
        clip.title = action.title.trim();
        break;
      case "step": {
        if (!["start", "end"].includes(action.edge) || ![-1,1].includes(action.direction)) throw new Error("Invalid step direction.");
        const next = adjustCandidateBoundary(state.transcript, clip, action.edge, action.direction);
        if (!next) throw new Error("Candidate boundary cannot move another sentence.");
        state.candidates[index] = timeEdit(state, clip, next.pieces ?? [next]);
        break;
      }
      case "pieces":
        state.candidates[index] = timeEdit(state, clip, action.pieces);
        break;
      case "bounds": {
        if (typeof action.startSec !== "number" || typeof action.endSec !== "number") throw new Error("Bounds must be seconds.");
        const words = wordsInWindow(state.transcript, action.startSec - 0.4, action.endSec + 0.4);
        const range = action.snap === false ? { startSec: action.startSec, endSec: action.endSec } : {
          startSec: snapToWordEdge(action.startSec, words, "start", 0.15),
          endSec: snapToWordEdge(action.endSec, words, "end", 0.15)
        };
        const pieces = clip.pieces?.map((piece, i, arr) => ({
          startSec: i === 0 ? range.startSec : piece.startSec,
          endSec: i === arr.length - 1 ? range.endSec : piece.endSec
        })) ?? [range];
        state.candidates[index] = timeEdit(state, clip, pieces);
        break;
      }
      default: throw new Error("Unknown review action.");
    }
  }
}

export function reviewedCandidate(clip: HighlightCandidate) {
  return { title: clip.title, hook: clip.hook, score: clip.score,
    durationSec: clipDurationSec(clip), keywords: clip.keywords };
}
