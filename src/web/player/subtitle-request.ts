import type { FigureCaptureSubtitles } from "../../shared/dto/figure.ts";
import type { BurnRequest } from "../../shared/dto/media.ts";
import type { BurnMode } from "../../shared/enums.ts";
import type { SubtitleTrackModel } from "./subtitle-overlay.tsx";

/** The revisions and display mode of subtitles, as a burn and a frame capture both name them. */
export type SubtitleTrackRequest = Pick<BurnRequest, "revisionId" | "translationRevisionId" | "mode">;

/**
 * The subtitles to draw for `mode` over the original `originalId`: a mode showing a
 * translation needs one, so without `translationId` there is nothing to name.
 */
export function subtitleTrackRequest(originalId: string, mode: BurnMode, translationId: string | undefined): SubtitleTrackRequest | undefined {
  if (mode === "original") return { revisionId: originalId, mode };
  return translationId === undefined ? undefined : { revisionId: originalId, translationRevisionId: translationId, mode };
}

/**
 * What the player's overlay draws right now, as a frame capture names it: its revisions, mode
 * and look. `undefined` while the overlay is off or has nothing to show (still loading, failed,
 * no sentences), so a capture then takes the picture alone.
 */
export function shownSubtitles(model: SubtitleTrackModel | undefined): FigureCaptureSubtitles | undefined {
  if (model === undefined || model.mode === "off" || model.status !== "ready" || model.originalId === undefined) return undefined;
  const track = subtitleTrackRequest(model.originalId, model.mode, model.translationId);
  return track === undefined ? undefined : { ...track, style: { appearance: model.appearance, placement: model.placement } };
}
