import { useCallback, useMemo, useState } from "react";
import { useTranslation } from "react-i18next";
import { useUsageActivities, useUsageSummary } from "../../api/queries.ts";
import { PageHeader } from "../../ui/feedback.tsx";
import { Pagination, useListPosition, usePagination } from "../../ui/pagination.tsx";
import { useDocumentTitle } from "../../use-document-title.ts";
import { UsageAnalysisPanel } from "./usage-analysis.tsx";
import { UsageBasisButton } from "./usage-basis.tsx";
import { UsageBreadcrumb } from "./usage-breadcrumb.tsx";
import { UsageLoadError } from "./usage-error.tsx";
import { UsageLayoutProvider, USAGE_NARROW_CONTAINER_PX } from "./usage-layout.tsx";
import { UsageMarksProvider } from "./usage-marks.tsx";
import { buildCredentialVersionLabels } from "./usage-present.ts";
import { UsageRecords } from "./usage-records.tsx";
import { UsageHeatmap, useBeijingToday } from "./usage-heatmap.tsx";
import { beijingDayStart, heatmapWindow, MS_PER_DAY } from "./usage-heatmap-scale.ts";
import { AnalysisSkeleton } from "./usage-skeleton.tsx";
import { activitiesQueryOf, heatmapQueryOf, summaryQueryOf, useUsageState } from "./usage-state.ts";
import { SummarySkeleton, UsageSummaryPanel } from "./usage-summary.tsx";
import { UsageToolbar } from "./usage-toolbar.tsx";
import { useElementSize } from "./use-element-size.ts";

/** No model is known deleted while the summary is still loading. */
const NO_MODELS: ReadonlySet<string> = new Set();

/** Width assumed where nothing can be measured; wide, so the page lays out as on a desktop. */
const UNMEASURED_SIZE = { width: 1200, height: 0 } as const;

/**
 * `/usage`: the owner's AI calls under one sticky toolbar: the summary (cost, calls, usage),
 * the year's heat map, the analysis (trend and by-model) and the record list. The whole
 * state, filters and drill-down included, lives in the address. The heat map has its own read
 * and states; only when both reads fail does one page-level error stand for the two.
 */
export function UsagePage() {
  const { t } = useTranslation();
  useDocumentTitle(t("usage.title"));
  const handle = useUsageState();
  const { state } = handle;
  const [containerRef, container] = useElementSize<HTMLDivElement>(UNMEASURED_SIZE);
  const [scrolled, setScrolled] = useState(false);
  const narrow = container.width < USAGE_NARROW_CONTAINER_PX;
  // Read once: whether a saved date shows its year compares it with the year the page was opened in.
  const [now] = useState(() => Date.now());

  // Kept here rather than in the analysis panel: opening a day may empty the range and unmount the panel.
  const [table, setTable] = useState(false);

  const summary = useUsageSummary(summaryQueryOf(state));
  // The heat map reads on its own, so its failure or slowness never holds up the rest.
  const today = useBeijingToday();
  const heatWindow = useMemo(() => heatmapWindow(today), [today]);
  const heatmap = useUsageSummary(heatmapQueryOf(state, heatWindow));
  const position = useListPosition("usage");
  const activities = useUsageActivities(activitiesQueryOf(state, position));
  const pager = usePagination({ scope: "usage", total: activities.data?.total, totalStale: activities.isPlaceholderData });

  const data = summary.data;
  const stale = summary.isPlaceholderData;
  const empty = data !== undefined && data.summary.requests === 0;
  const drilled = state.range === "custom" && state.from !== undefined && state.to !== undefined;
  const drilledDay = drilled && state.from !== undefined && state.to === state.from + MS_PER_DAY && beijingDayStart(state.from) === state.from ? state.from : undefined;
  const { patch } = handle;
  // Stable, so the memoised heat map does not redraw its squares on every render of the page.
  const openDay = useCallback(
    (start: number): void => patch({ range: "custom", from: start, to: start + MS_PER_DAY, granularity: "hour", view: "trend" }),
    [patch],
  );

  const summaryFailed = summary.isError && data === undefined;
  const heatmapFailed = heatmap.isError && heatmap.data === undefined;
  const bothFailed = summaryFailed && heatmapFailed;
  const { refetch: refetchHeatmap } = heatmap;
  // Stable, like `openDay`, for the memoised heat map.
  const retryHeatmap = useCallback((): void => void refetchHeatmap(), [refetchHeatmap]);
  // From the range's options only, so a filter never changes how a version is named or whether it is.
  const profiles = data?.options.profiles;
  const versionLabels = useMemo(() => buildCredentialVersionLabels(profiles ?? [], t, now), [profiles, t, now]);

  return (
    <div className="flex h-full flex-col">
      <PageHeader title={t("usage.title")} actions={<UsageBasisButton />} />
      <div className="min-h-0 flex-1 overflow-auto" onScroll={(event) => setScrolled(event.currentTarget.scrollTop > 0)} data-testid="usage-scroll">
        <div className="mx-auto w-full max-w-7xl px-6 pb-8">
          <div ref={containerRef} className="@container">
            <UsageMarksProvider>
              <UsageLayoutProvider narrow={narrow}>
                <div className={`sticky top-0 z-10 -mx-6 border-b bg-surface px-6 ${scrolled ? "border-line" : "border-transparent"}`} data-testid="usage-sticky">
                  <UsageToolbar
                    state={state}
                    options={data?.options}
                    versionLabels={versionLabels}
                    now={now}
                    onPatch={handle.patch}
                  />
                </div>
                <div className="flex flex-col gap-6 pt-3">
                  {drilled && state.from !== undefined && state.to !== undefined ? (
                    <UsageBreadcrumb from={state.from} to={state.to} onNavigate={(patch) => handle.patch(patch)} />
                  ) : null}
                  {bothFailed ? (
                    <UsageLoadError
                      error={summary.error}
                      onRetry={() => {
                        void summary.refetch();
                        retryHeatmap();
                      }}
                    />
                  ) : summary.isPending ? (
                    <SummarySkeleton />
                  ) : summaryFailed ? (
                    <UsageLoadError error={summary.error} onRetry={() => void summary.refetch()} />
                  ) : data === undefined ? null : (
                    <div className={`transition-opacity duration-150 motion-reduce:transition-none ${stale ? "opacity-60" : ""}`}>
                      <UsageSummaryPanel
                        response={data}
                        simulate={state.simulate}
                        onSimulate={(on) => handle.patch({ simulate: on ? true : null })}
                      />
                    </div>
                  )}
                  {bothFailed ? null : (
                    <UsageHeatmap
                      window={heatWindow}
                      response={heatmap.data}
                      pending={heatmap.isPending}
                      failed={heatmapFailed}
                      stale={heatmap.isPlaceholderData}
                      selectedDay={drilledDay}
                      onRetry={retryHeatmap}
                      onOpenDay={openDay}
                    />
                  )}
                  {bothFailed || summaryFailed ? null : summary.isPending ? (
                    <>
                      <AnalysisSkeleton />
                      <UsageRecords
                        items={undefined}
                        total={undefined}
                        error={false}
                        onRetry={() => undefined}
                        state={state}
                        deletedModels={NO_MODELS}
                        versionLabels={versionLabels}
                      />
                    </>
                  ) : data === undefined || empty ? null : (
                    <>
                      <UsageAnalysisPanel
                        response={data}
                        view={state.view}
                        metric={state.metric}
                        preferredCurrency={handle.preferredCurrency}
                        modelKey={state.modelKey}
                        versionLabels={versionLabels}
                        stale={stale}
                        table={table}
                        onTable={setTable}
                        onPatch={handle.patch}
                        onDrill={(drill) => handle.patch({ range: "custom", from: drill.from, to: drill.to, granularity: drill.granularity })}
                        onCurrency={handle.chooseCurrency}
                      />
                      <UsageRecords
                        items={activities.data?.items}
                        total={activities.data?.total}
                        error={activities.isError && activities.data === undefined}
                        onRetry={() => void activities.refetch()}
                        state={state}
                        deletedModels={new Set(data.models.filter((model) => model.profileDeleted).map((model) => model.modelKey))}
                        versionLabels={versionLabels}
                      />
                    </>
                  )}
                </div>
              </UsageLayoutProvider>
            </UsageMarksProvider>
          </div>
        </div>
      </div>
      {data === undefined || empty ? null : <Pagination pager={pager} className="border-t border-line px-6 py-3" />}
    </div>
  );
}
