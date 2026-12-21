import { describe, expect, it } from "vitest";
import { figureCaptureRequestSchema, figureCaptureSubtitlesSchema } from "../../../src/shared/dto/figure.ts";
import { burnRequestSchema } from "../../../src/shared/dto/media.ts";
import { defaultSubtitleAppearance, defaultSubtitlePlacement } from "../../../src/shared/subtitle-style.ts";

const style = { appearance: defaultSubtitleAppearance(), placement: defaultSubtitlePlacement() };

describe("figureCaptureRequestSchema", () => {
  it("accepts a capture without subtitles as before", () => {
    expect(figureCaptureRequestSchema.parse({ assetId: "a1", atMs: 1200 })).toEqual({ assetId: "a1", atMs: 1200 });
  });

  it("takes the player's subtitles named as a burn names them, with their style", () => {
    const original = { revisionId: "r1", mode: "original", style };
    expect(figureCaptureRequestSchema.parse({ assetId: "a1", atMs: 0, subtitles: original }).subtitles).toEqual(original);
    for (const mode of ["translation", "bilingual"] as const) {
      expect(figureCaptureRequestSchema.safeParse({ assetId: "a1", atMs: 0, subtitles: { revisionId: "r1", translationRevisionId: "t1", mode, style } }).success).toBe(true);
    }
    const labelled = { ...style, appearance: { ...style.appearance, speaker: "every" as const } };
    expect(figureCaptureRequestSchema.safeParse({ assetId: "a1", atMs: 0, subtitles: { revisionId: "r1", mode: "original", style: labelled } }).success).toBe(true);
  });

  it("pairs translationRevisionId with the modes showing a translation, by the burn's own rule", () => {
    const cases = [
      { revisionId: "r1", translationRevisionId: "t1", mode: "original", style },
      { revisionId: "r1", mode: "translation", style },
      { revisionId: "r1", mode: "bilingual", style },
    ];
    for (const subtitles of cases) {
      const capture = figureCaptureRequestSchema.safeParse({ assetId: "a1", atMs: 0, subtitles });
      expect(capture.success).toBe(false);
      expect(capture.error?.issues.map((issue) => issue.path)).toContainEqual(["subtitles", "translationRevisionId"]);
      const { style: _style, ...track } = subtitles;
      const burn = burnRequestSchema.safeParse(track);
      expect(burn.error?.issues.map((issue) => issue.message)).toEqual(capture.error?.issues.map((issue) => issue.message));
    }
  });

  it("refuses subtitles without a style, with an unknown mode or field, or a malformed style", () => {
    expect(figureCaptureSubtitlesSchema.safeParse({ revisionId: "r1", mode: "original" }).success).toBe(false);
    expect(figureCaptureSubtitlesSchema.safeParse({ revisionId: "r1", mode: "off", style }).success).toBe(false);
    expect(figureCaptureSubtitlesSchema.safeParse({ revisionId: "r1", mode: "original", style, delivery: "hard" }).success).toBe(false);
    expect(figureCaptureSubtitlesSchema.safeParse({ revisionId: "", mode: "original", style }).success).toBe(false);
    expect(figureCaptureSubtitlesSchema.safeParse({ revisionId: "r1", mode: "original", style: { ...style, placement: { ...style.placement, xBp: -1 } } }).success).toBe(false);
  });
});
