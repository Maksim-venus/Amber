import { render } from "@testing-library/react";
import { describe, expect, it } from "vitest";
import { MoneyList } from "../../../../src/web/pages/usage/usage-money.tsx";

const parts = (root: HTMLElement): Element[] => [...root.querySelectorAll("[data-currency]")];

describe("MoneyList", () => {
  it("writes one currency as a single whole amount", () => {
    const { container } = render(<MoneyList amounts={[{ currency: "CNY", amount: "45.78" }]} />);
    expect(container.textContent).toBe("¥45.78");
    expect(parts(container)).toHaveLength(1);
    expect(parts(container)[0]?.className).toContain("whitespace-nowrap");
  });

  it("lists two currencies side by side in the order given, with a muted separator and nothing added up", () => {
    const { container } = render(
      <MoneyList
        amounts={[
          { currency: "USD", amount: "0.5" },
          { currency: "CNY", amount: "0.11" },
        ]}
      />,
    );
    expect(container.textContent).toBe("$0.50 + ¥0.11");
    const [dollars, yuan] = parts(container);
    expect(dollars?.getAttribute("data-currency")).toBe("USD");
    expect(dollars?.textContent).toBe("$0.50");
    // The separator travels with the amount it introduces, so a narrow line breaks before it.
    expect(yuan?.textContent).toBe("+ ¥0.11");
    expect(yuan?.className).toContain("whitespace-nowrap");
    const separator = yuan?.firstElementChild;
    expect(separator?.textContent).toBe("+");
    expect(separator?.className).toContain("text-muted");
    expect(separator?.className).toContain("font-normal");
    expect(yuan?.textContent?.startsWith("+")).toBe(true);
  });

  it("keeps an amount below one cent whole, its `<` included", () => {
    const { container } = render(
      <MoneyList
        amounts={[
          { currency: "USD", amount: "0.001" },
          { currency: "CNY", amount: "2" },
        ]}
      />,
    );
    expect(container.textContent).toBe("< $0.01 + ¥2.00");
    expect(parts(container)[0]?.textContent).toBe("< $0.01");
    expect(parts(container)[0]?.className).toContain("whitespace-nowrap");
  });

  it("draws nothing for an empty list, leaving the dash or the reason to the caller", () => {
    const { container } = render(<MoneyList amounts={[]} />);
    expect(container.innerHTML).toBe("");
  });
});
