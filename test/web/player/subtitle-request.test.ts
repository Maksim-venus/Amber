import { describe, expect, it } from "vitest";
import { defaultSubtitleAppearance, defaultSubtitlePlacement } from "../../../src/shared/subtitle-style.ts";
import type { SubtitleTrackModel } from "../../../src/web/player/subtitle-overlay.tsx";
import { shownSubtitles, subtitleTrackRequest } from "../../../src/web/player/subtitle-request.ts";

const noop = (): void => undefined;

function track(overrides: Partial<SubtitleTrackModel>): SubtitleTrackModel {
  return {
    mode: "original",
    setMode: noop,
    originals: [],
    originalId: "r1",
    setOriginal: noop,
    translations: [],
    translationId: undefined,
    translationLocked: false,
    followTranslation: noop,
    lockTranslation: noop,
    goTranslate: noop,
    status: "ready",
    retry: noop,
    slices: [],
    fontFallback: false,
    appearance: defaultSubtitleAppearance(),
    setAppearance: noop,
    resetAppearance: noop,
    placement: defaultSubtitlePlacement(),
    placementOverridden: false,
    setPlacement: noop,
    setDefaultPlacement: noop,
    resetPlacement: noop,
    editing: false,
    startEditing: noop,
    stopEditing: noop,
    ...overrides,
  };
}

describe("subtitleTrackRequest", () => {
  it("names the original alone, or the original with the translation a mode shows", () => {
    expect(subtitleTrackRequest("r1", "original", "t1")).toEqual({ revisionId: "r1", mode: "original" });
    expect(subtitleTrackRequest("r1", "translation", "t1")).toEqual({ revisionId: "r1", translationRevisionId: "t1", mode: "translation" });
    expect(subtitleTrackRequest("r1", "bilingual", "t1")).toEqual({ revisionId: "r1", translationRevisionId: "t1", mode: "bilingual" });
    expect(subtitleTrackRequest("r1", "bilingual", undefined)).toBeUndefined();
  });
});

describe("shownSubtitles", () => {
  it("is what the overlay draws, with its look", () => {
    const appearance = { ...defaultSubtitleAppearance(), speaker: "change" as const };
    const placement = { ...defaultSubtitlePlacement(), yBp: 1200, anchor: "top" as const };
    expect(shownSubtitles(track({ mode: "translation", translationId: "t1", appearance, placement }))).toEqual({
      revisionId: "r1",
      translationRevisionId: "t1",
      mode: "translation",
      style: { appearance, placement },
    });
  });

  it("is nothing while the overlay is off or has nothing to draw", () => {
    expect(shownSubtitles(undefined)).toBeUndefined();
    expect(shownSubtitles(track({ mode: "off", status: "off" }))).toBeUndefined();
    for (const status of ["loading", "error", "empty"] as const) {
      expect(shownSubtitles(track({ status }))).toBeUndefined();
    }
    expect(shownSubtitles(track({ originalId: undefined }))).toBeUndefined();
    expect(shownSubtitles(track({ mode: "bilingual", translationId: undefined }))).toBeUndefined();
  });
});
