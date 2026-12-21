import { Fragment } from "react";
import type { Money } from "../../../shared/dto/usage-analytics.ts";
import { formatMoney, MONEY_LIST_SEPARATOR } from "../../format.ts";

/**
 * Amounts in different currencies, `$0.50 + ¥0.11`, as the page writes every cost. Each amount
 * stays whole (`< $0.01` included). The separator takes the muted colour and the normal weight,
 * so the line reads as two figures side by side rather than a sum. A line too narrow for both
 * breaks before the separator, which then leads the amount it introduces. The list is inline
 * text, so it follows its container's alignment: right-aligned in a table column, the
 * continuation line sits flush right under the first. An empty list draws nothing; the caller
 * shows its own dash or reason.
 */
export function MoneyList(props: { amounts: readonly Money[]; className?: string }) {
  if (props.amounts.length === 0) return null;
  return (
    <span className={`tabular-nums ${props.className ?? ""}`} data-testid="usage-money">
      {props.amounts.map((money, index) => (
        <Fragment key={money.currency}>
          {index === 0 ? null : " "}
          <span className="whitespace-nowrap" data-currency={money.currency}>
            {index === 0 ? null : (
              <>
                <span className="font-normal text-muted">{MONEY_LIST_SEPARATOR}</span>{" "}
              </>
            )}
            {formatMoney(money)}
          </span>
        </Fragment>
      ))}
    </span>
  );
}
