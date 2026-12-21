import { fireEvent, render, screen } from "@testing-library/react";
import { describe, expect, it, vi } from "vitest";
import { SentenceRuns, sentenceMarks, type SentenceViewProps } from "../../../../src/web/pages/content/reader-sentences.tsx";
import { segment } from "../../../fixtures/web/content-data.ts";

const classesOf = (marks: string): string[] => marks.split(/\s+/).filter((name) => name !== "");
const backgrounds = (marks: string): string[] => classesOf(marks).filter((name) => name.startsWith("bg-"));

describe("sentenceMarks", () => {
  const idle = { current: false, overlap: false, selected: false, change: undefined } as const;

  it("marks the playing sentence with a background, never an underline, and no hover tint", () => {
    const marks = sentenceMarks({ ...idle, current: true });
    expect(backgrounds(marks)).toEqual(["bg-playing"]);
    expect(marks).not.toMatch(/(^|\s)(underline|decoration-)/);
    expect(marks).not.toContain("hover:");
  });

  it("gives every state exactly one background, playing first, then selected, overlapping and changed", () => {
    expect(backgrounds(sentenceMarks({ current: true, overlap: false, selected: true, change: "ai" }))).toEqual(["bg-playing"]);
    expect(backgrounds(sentenceMarks({ current: false, overlap: true, selected: true, change: "ai" }))).toEqual(["bg-accent-soft"]);
    expect(backgrounds(sentenceMarks({ current: false, overlap: true, selected: false, change: "user" }))).toEqual(["bg-playing-soft"]);
    expect(backgrounds(sentenceMarks({ ...idle, change: "user" }))).toEqual(["bg-emerald-500/15"]);
    expect(sentenceMarks(idle)).toBe("hover:bg-sunken");
  });

  it("keeps the selection ring on the playing sentence and shows its change as a bar, not a second background", () => {
    const marks = sentenceMarks({ current: true, overlap: false, selected: true, change: "ai" });
    expect(classesOf(marks)).toEqual(expect.arrayContaining(["ring-1", "ring-accent/50", "shadow-[inset_0_-2px_0_var(--color-sky-500)]"]));
    expect(sentenceMarks({ current: true, overlap: false, selected: false, change: "user" })).toContain("var(--color-emerald-500)");
  });

  it("draws the overlapping sentences without an underline either", () => {
    expect(sentenceMarks({ ...idle, overlap: true })).not.toMatch(/(^|\s)(underline|decoration-)/);
  });
});

describe("SentenceRuns", () => {
  const props: SentenceViewProps = {
    selectedId: undefined,
    currentId: "s2",
    overlapIds: new Set(["s2", "s3"]),
    changes: new Map(),
    search: "",
    notes: new Map(),
    onOpenNotes: vi.fn(),
    onSentence: vi.fn(),
  };
  const segments = [segment("s1", 0, 0, 1000, "一。"), segment("s2", 1, 1000, 2000, "二。"), segment("s3", 2, 1500, 3000, "三。")];

  it("keeps the playing and overlapping hooks while drawing them as backgrounds", () => {
    const onSentence = vi.fn();
    render(<p><SentenceRuns {...props} onSentence={onSentence} segments={segments} /></p>);
    const current = screen.getByTestId("current-sentence");
    expect(current.getAttribute("data-segment-id")).toBe("s2");
    expect(current.className).toContain("bg-playing");
    expect(current.className).not.toContain("hover:bg-sunken");
    const overlap = document.querySelector("[data-overlap-current]");
    expect(overlap?.getAttribute("data-segment-id")).toBe("s3");
    expect(overlap?.className).toContain("bg-playing-soft");
    expect(document.querySelector("[data-segment-id='s1']")?.className).toContain("hover:bg-sunken");
    fireEvent.click(current);
    expect(onSentence).toHaveBeenCalledWith(segments[1]);
  });
});
