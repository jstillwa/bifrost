import { isRouterConfigured } from "./classifierFormSchema";
import { toneClass } from "@/app/workspace/logs/views/metricStrip";
import { formatPctChange, type MetricsState } from "@/app/workspace/logs/views/metricStrip.utils";
import { Fact, FactStrip } from "@/components/factStrip";
import { MetricSegment, MetricStripCard, MetricTrailing } from "@/components/metricStrip";
import { SetupChecklist, type SetupChecklistItem } from "@/components/setupChecklist";
import { Button } from "@/components/ui/button";
import { Card } from "@/components/ui/card";
import { Tooltip, TooltipContent, TooltipTrigger } from "@/components/ui/tooltip";
import { getProviderLabel } from "@/lib/constants/logs";
import { getLocale } from "@/lib/i18n";
import { useGetCustomerQuery, useGetTeamQuery, useGetVirtualKeyQuery } from "@/lib/store/apis/governanceApi";
import {
	COMPLEXITY_TIER_VALUES,
	DEFAULT_DECISION_CONFIG,
	isConditionalRouter,
	ModelRouter,
	ModelRouterTarget,
	TIER_PHRASE_LIST_DEFINITIONS,
} from "@/lib/types/modelRouters";
import { normalizeFallback, summarizeTargetsTTFT } from "@/lib/utils/routing";
import { getScopeLabel } from "@/lib/utils/labels";
import { COMPACT_NUMBER_FORMAT, formatCompactNumber, formatCurrencyNumber } from "@/lib/utils/numbers";
import NumberFlow from "@number-flow/react";
import { Info } from "lucide-react";
import { Link } from "@tanstack/react-router";
import { Trans, useTranslation } from "react-i18next";
import { targetName } from "./formParts";
import type { RouterTab } from "./routerDetailView";
import { targetsByTier, targetShare } from "./tierTargets";
import {
	type ComplexityTierValue,
	type RouterTraffic,
	type TrafficFilter,
	trafficLogsSearch,
	type TargetCount,
	useRouterTargetSplit,
	useRouterTierSplit,
} from "./useRouterTraffic";

// The classifier's name, and the model behind it.
export function classifierSummary(
	router: ModelRouter,
	t: (key: "classifierNameSemantic" | "classifierNameDecision" | "classifierNameLlm") => string,
) {
	switch (router.classifier) {
		case "decision":
			// A block saved without both a provider and a model uses the
			// gateway's default model.
			return {
				name: t("classifierNameDecision"),
				model: router.decision?.provider && router.decision?.model ? router.decision.model : DEFAULT_DECISION_CONFIG.model,
			};
		case "llm":
			return { name: t("classifierNameLlm"), model: router.llm?.model };
		default:
			return { name: t("classifierNameSemantic"), model: router.semantic?.embedding_model };
	}
}

// tiersWithModels counts the tiers that have at least one target setting a
// model; a tier without one keeps the model the request asked for, even when
// a target moves it to another provider.
export function tiersWithModels(router: ModelRouter): number {
	return COMPLEXITY_TIER_VALUES.filter((tier) =>
		(router.targets ?? []).some((target) => target.tier === tier && Boolean(target.model?.trim())),
	).length;
}

// modelCount counts the models set across the tiers: every target that names
// a model, so two models sharing a tier are two. A target that only moves the
// request to another provider names no model and is not counted, as
// tiersWithModels does not count its tier.
export function modelCount(router: ModelRouter): number {
	return (router.targets ?? []).filter((target) => Boolean(target.model?.trim())).length;
}

// OverviewStatus is which line the overview's status card shows.
export type OverviewStatus = "off" | "on" | "noTraffic" | "serving";

// overviewStatus picks the status line from whether the router is on and what
// it took over the window. Until the traffic has been read (or when the read
// failed) it says only that the router is on: a zero it has not read is not
// "no traffic", as the logs metric strip will not show one either.
export function overviewStatus(enabled: boolean, trafficState: MetricsState, requests: number): OverviewStatus {
	if (!enabled) return "off";
	if (trafficState !== "ready") return "on";
	return requests === 0 ? "noTraffic" : "serving";
}

const TIER_LABEL_KEYS = { SIMPLE: "tierSimple", MEDIUM: "tierMedium", COMPLEX: "tierComplex" } as const satisfies Record<
	ComplexityTierValue,
	string
>;

// tiersWithFallbacks counts the tiers whose models carry fallbacks: the sheet
// keeps one list per tier, written onto each of its models.
export function tiersWithFallbacks(router: ModelRouter): number {
	return COMPLEXITY_TIER_VALUES.filter((tier) =>
		(router.targets ?? []).some((target) => target.tier === tier && (target.fallbacks?.length ?? 0) > 0),
	).length;
}

// modelLabel names a target in the overview's short lines: its model, or its
// provider when it only moves the request there, or the request's own model.
export function modelLabel(target: ModelRouterTarget, requestModel: string): string {
	return target.model?.trim() || target.provider || requestModel;
}

// splitShares turns a router's requests by provider and model into whole
// percentages of the requests the split counted, busiest first.
export function splitShares(split: TargetCount[]): { provider: string; model: string; share: number }[] {
	const total = split.reduce((sum, entry) => sum + entry.requests, 0);
	if (total === 0) return [];
	return split.map((entry) => ({ provider: entry.provider, model: entry.model, share: Math.round((entry.requests / total) * 100) }));
}

// useScopeName reads the name of the team, customer or virtual key a router
// is scoped to, one entity by its id; undefined for any other scope, while it
// loads, or when the caller may not read it.
function useScopeName(scope: string, scopeId: string | null | undefined): string | undefined {
	const id = scopeId ?? "";
	const team = useGetTeamQuery(id, { skip: scope !== "team" || !id });
	const customer = useGetCustomerQuery(id, { skip: scope !== "customer" || !id });
	const virtualKey = useGetVirtualKeyQuery(id, { skip: scope !== "virtual_key" || !id });
	if (scope === "team") return team.data?.team.name;
	if (scope === "customer") return customer.data?.customer.name;
	if (scope === "virtual_key") return virtualKey.data?.virtual_key.name;
	return undefined;
}

interface OverviewTabProps {
	router: ModelRouter;
	// What the router took over the chosen period; undefined until the read answers.
	traffic: RouterTraffic | undefined;
	// The state of that read: pending, unavailable when it failed, or ready.
	trafficState: MetricsState;
	// The period those figures cover; the tier split reads the same one.
	trafficFilter: TrafficFilter;
	onNavigate: (tab: RouterTab) => void;
	// Opens the router's sheet, where its routing and where it sends requests are edited.
	onEdit: () => void;
	canUpdate: boolean;
	// Turns the router on, from the status line of a router that is off.
	onTurnOn: () => void;
}

// OverviewTab answers, at a glance, what the router has taken lately, what it
// still needs, and how it is set up. It follows the project page: the two
// figures that matter most on top (requests over the chosen period split by
// tier, and their cost against the period before), a setup checklist while
// something is missing, a strip of facts that each open the tab or the sheet
// they are edited in, and one line on whether the router is serving, with the
// way into its requests and, while it is off, the way to turn it on.
export function OverviewTab({ router, traffic, trafficState, trafficFilter, onNavigate, onEdit, canUpdate, onTurnOn }: OverviewTabProps) {
	const { t } = useTranslation("models", { keyPrefix: "routing.modelRouters.overview" });
	const { t: tcpx } = useTranslation("models", { keyPrefix: "routing.complexityUi" });
	const { t: tmr } = useTranslation("models", { keyPrefix: "routing.modelRouters" });
	const { t: tc } = useTranslation("common");
	const classifier = classifierSummary(router, tcpx);
	const configured = isRouterConfigured(router);
	const modelsSet = tiersWithModels(router);
	const tierNames = TIER_PHRASE_LIST_DEFINITIONS.map((definition) => definition.label).join(" · ");
	const { routing } = router;
	const requests = traffic?.requests ?? 0;
	const cost = traffic?.cost ?? 0;
	const metricState = trafficState;
	const conditional = isConditionalRouter(router);
	// A classifier router's requests split by tier; a conditional router's by
	// the provider and model they ran on, which shows its weights at work.
	const tiers = useRouterTierSplit(router.id, trafficFilter.window, conditional);
	const targetSplit = useRouterTargetSplit(router.id, trafficFilter.window, !conditional);
	const tierLine = tiers
		?.map((entry) => t("metrics.tierCount", { tier: tcpx(TIER_LABEL_KEYS[entry.tier]), requests: formatCompactNumber(entry.requests) }))
		.join(" · ");
	const targetLine = targetSplit
		? splitShares(targetSplit)
				.map((entry) => t("metrics.targetShare", { target: `${getProviderLabel(entry.provider)} / ${entry.model}`, share: entry.share }))
				.join(" · ")
		: undefined;
	const splitLine = conditional ? targetLine : tierLine;
	const scopeName = useScopeName(routing.scope, routing.scope_id);
	const scopeLine = scopeName
		? t("facts.scopeEntity", { scope: getScopeLabel(routing.scope), name: scopeName })
		: getScopeLabel(routing.scope);
	const expression = routing.cel_expression?.trim();
	// The one first-token cutoff a router's targets share, as its sheet edits it.
	const ttft = summarizeTargetsTTFT(router.targets);
	const cutoffLine =
		(router.targets?.length ?? 0) === 0
			? undefined
			: ttft.mixed
				? t("facts.cutoffMixed")
				: ttft.ms
					? t("facts.cutoff", { ms: ttft.ms.toLocaleString(getLocale()) })
					: t("facts.noCutoff");
	// The gateway sends the cost change as a percentage; against a base of 100
	// the logs strip's formatter gives the same arrow, figure and tone.
	const costChange = traffic?.costTrend != null ? formatPctChange(100 + traffic.costTrend, 100, "lower-is-better") : undefined;

	// What the router still needs configured, as a project's checklist lists
	// only configuration; turning it on is the "off" status line's button below.
	// A conditional router needs only a target.
	const targetNames = Array.from(
		new Set((router.targets ?? []).map((target) => target.model || target.provider || t("facts.requestModel"))),
	);
	const fallbackNames = (router.fallbacks ?? [])
		.map(normalizeFallback)
		.map((fallback) => [fallback.provider, fallback.model].filter(Boolean).join("/"));
	const steps: SetupChecklistItem[] = conditional
		? [
				{
					key: "targets",
					title: t("setup.targets"),
					detail: targetNames.length > 0 ? t("setup.targetsDone") : t("setup.targetsPending"),
					done: targetNames.length > 0,
					actionLabel: tc("edit"),
					onAction: onEdit,
				},
			]
		: [
				{
					key: "classifier",
					title: t("setup.classifier"),
					detail: configured ? `${classifier.name} · ${tierNames}` : t("setup.classifierPending"),
					done: configured,
					actionLabel: tc("edit"),
					onAction: () => onNavigate("configuration"),
				},
				{
					key: "models",
					title: t("facts.pickModels"),
					detail: modelsSet === COMPLEXITY_TIER_VALUES.length ? t("setup.modelsDone") : t("setup.modelsPending"),
					done: modelsSet === COMPLEXITY_TIER_VALUES.length,
					actionLabel: t("setup.pickModels"),
					onAction: onEdit,
				},
			];
	const done = steps.filter((step) => step.done).length;
	const setupComplete = steps.every((step) => step.done);

	// The status line says whether the router is serving; the figures above
	// already carry the numbers.
	// How a request it takes is served: a conditional router weighs its targets, a classifier router picks its tier's model.
	const servingDetail = conditional ? t("status.conditionalServingDetail") : t("status.servingDetail");
	const status = {
		off: { title: t("status.offTitle"), detail: t("status.offDetail") },
		on: { title: t("status.onTitle"), detail: servingDetail },
		noTraffic: { title: t("status.noTrafficTitle"), detail: t("status.noTrafficDetail") },
		serving: { title: t("status.servingTitle"), detail: servingDetail },
	}[overviewStatus(routing.enabled, trafficState, requests)];
	// Turning on sends only the switch, so the router's routing stays as saved.
	const showTurnOn = canUpdate && !routing.enabled;

	// A conditional router's targets, heaviest first, each with its share when it has several.
	const targets = [...(router.targets ?? [])].sort((a, b) => b.weight - a.weight);
	const targetLines = targets.map((target) => {
		const share = targetShare(target, targets);
		return targets.length > 1 && share !== undefined
			? t("metrics.targetShare", { target: targetName(target, tmr), share })
			: targetName(target, tmr);
	});
	// A classifier router's model per tier: the busiest, how many more, and on hover every model with its share.
	const byTier = targetsByTier(router.targets ?? []);
	const tiersSet = COMPLEXITY_TIER_VALUES.filter((tier) => byTier[tier].length > 0).length;
	const emptyTier = routing.empty_target === "next_router" ? t("facts.nextRouter") : t("facts.requestModel");
	const tierModels = COMPLEXITY_TIER_VALUES.map((tier) => {
		const inTier = byTier[tier];
		const tierName = tcpx(TIER_LABEL_KEYS[tier]);
		const model =
			inTier.length === 0
				? emptyTier
				: inTier.length > 1
					? t("facts.modelAndMore", { model: modelLabel(inTier[0], t("facts.requestModel")), count: inTier.length - 1 })
					: modelLabel(inTier[0], t("facts.requestModel"));
		const detail =
			inTier.length === 0
				? emptyTier
				: inTier
						.map((target) => {
							const share = targetShare(target, inTier);
							return inTier.length > 1 && share !== undefined
								? t("metrics.targetShare", { target: targetName(target, tmr), share })
								: targetName(target, tmr);
						})
						.join(", ");
		return { line: t("facts.tierModel", { tier: tierName, model }), detail: t("facts.tierDetail", { tier: tierName, targets: detail }) };
	});
	// Which requests the router takes: its condition itself, whole on hover, then
	// where it takes them, its priority, and whether the walk goes on after it.
	const routingFact = (
		<Fact
			label={tmr("tabs.routing")}
			value={
				expression ? (
					<span className="font-mono text-xs" title={expression} data-testid="model-router-fact-condition">
						{expression}
					</span>
				) : (
					tmr("routing.everyRequest")
				)
			}
			sub={[scopeLine, t("facts.priority", { priority: routing.priority }), routing.chain ? t("facts.chained") : undefined]
				.filter(Boolean)
				.join(" · ")}
			dim={!routing.enabled}
			onClick={onEdit}
			testId="model-router-fact-routing"
		/>
	);

	return (
		<div className="flex min-h-0 grow flex-col gap-4 overflow-y-auto" data-testid="model-router-overview">
			<MetricStripCard className="grid-cols-1 sm:grid-cols-2" testId="model-router-metrics">
				<MetricSegment
					title={t("metrics.requests")}
					state={metricState}
					footer={
						requests === 0 ? (
							<span className="text-muted-foreground truncate text-xs">{t("metrics.none")}</span>
						) : (
							splitLine && (
								<span
									className="text-muted-foreground truncate text-xs"
									title={splitLine}
									data-testid={conditional ? "model-router-metric-targets" : "model-router-metric-tiers"}
								>
									{splitLine}
								</span>
							)
						)
					}
					testId="model-router-metric-requests"
				>
					<NumberFlow value={requests} format={COMPACT_NUMBER_FORMAT} />
				</MetricSegment>
				<MetricSegment
					title={t("metrics.cost")}
					aside={
						<Tooltip>
							<TooltipTrigger asChild>
								<button
									type="button"
									className="text-muted-foreground hover:text-foreground"
									aria-label={t("metrics.costInfoAria")}
									data-testid="model-router-metric-cost-info"
								>
									<Info className="h-3.5 w-3.5" />
								</button>
							</TooltipTrigger>
							{/* The icon sits at the card's right edge, so the tooltip ends there rather than centring past it. */}
							<TooltipContent align="end" className="max-w-xs">
								{t("metrics.costInfo")}
							</TooltipContent>
						</Tooltip>
					}
					state={metricState}
					footer={
						requests === 0 ? (
							<span className="text-muted-foreground truncate text-xs">{t("metrics.none")}</span>
						) : costChange ? (
							<span className="text-muted-foreground truncate text-xs" data-testid="model-router-metric-cost-trend">
								<Trans
									t={t}
									i18nKey="metrics.costTrend"
									values={{ change: costChange.text }}
									components={{ change: <MetricTrailing className={toneClass[costChange.tone]}>{""}</MetricTrailing> }}
								/>
							</span>
						) : (
							<span className="text-muted-foreground truncate text-xs">{t("metrics.noComparison")}</span>
						)
					}
					testId="model-router-metric-cost"
				>
					{formatCurrencyNumber(cost)}
				</MetricSegment>
			</MetricStripCard>

			{!setupComplete && (
				<SetupChecklist
					title={t("setup.title")}
					summary={t("setup.summary", { done, total: steps.length })}
					items={steps}
					testId="model-router-setup"
				/>
			)}

			{conditional ? (
				<FactStrip className="lg:grid-cols-4" testId="model-router-facts">
					<Fact label={t("facts.type")} value={tmr("mode.conditional.title")} sub={t("facts.byWeight")} testId="model-router-fact-type" />
					<Fact
						label={t("facts.targets")}
						value={t("facts.targetCount", { count: targetLines.length })}
						sub={targetLines.length > 0 ? <span title={targetLines.join("\n")}>{targetLines.join(" · ")}</span> : t("facts.addTarget")}
						dim={targetLines.length === 0}
						onClick={onEdit}
						testId="model-router-fact-targets"
					/>
					<Fact
						label={t("facts.fallbacks")}
						value={t("facts.fallbackCount", { count: fallbackNames.length })}
						sub={[fallbackNames.join(", ") || t("facts.noFallbacks"), cutoffLine].filter(Boolean).join(" · ")}
						onClick={onEdit}
						testId="model-router-fact-fallbacks"
					/>
					{routingFact}
				</FactStrip>
			) : (
				<FactStrip className="lg:grid-cols-4" testId="model-router-facts">
					<Fact
						label={tcpx("stepClassifier")}
						value={classifier.name}
						sub={[
							classifier.model || t("facts.notConfigured"),
							router.session?.enabled ? t("facts.sessionOn") : t("facts.sessionOff"),
						].join(" · ")}
						dim={!configured}
						onClick={() => onNavigate("configuration")}
						testId="model-router-fact-classifier"
					/>
					<Fact
						label={tmr("tabs.models")}
						value={t("facts.modelsSet", { count: modelCount(router), tiers: modelsSet })}
						sub={
							modelsSet === 0 ? (
								t("facts.pickModels")
							) : (
								<span title={tierModels.map((entry) => entry.detail).join("\n")}>{tierModels.map((entry) => entry.line).join(" · ")}</span>
							)
						}
						dim={modelsSet === 0}
						onClick={onEdit}
						testId="model-router-fact-models"
					/>
					<Fact
						label={t("facts.fallbacks")}
						value={t("facts.fallbackTiers", { count: tiersWithFallbacks(router), total: tiersSet })}
						sub={[tiersWithFallbacks(router) === 0 ? t("facts.noFallbacks") : undefined, cutoffLine].filter(Boolean).join(" · ")}
						onClick={onEdit}
						testId="model-router-fact-fallbacks"
					/>
					{routingFact}
				</FactStrip>
			)}

			<Card className="gap-0 rounded-sm p-0 shadow-none" data-testid="model-router-status">
				<div className="flex items-center gap-3 px-4 py-3">
					<div className="flex min-w-0 flex-1 flex-col gap-0.5">
						<span className="text-sm font-semibold">{status.title}</span>
						<span className="text-muted-foreground text-xs">{status.detail}</span>
					</div>
					<Button asChild variant="outline" size="sm" className="h-7 shrink-0 text-xs" data-testid="model-router-view-requests-button">
						<Link to="/workspace/logs" search={{ model_router_ids: [router.id], ...trafficLogsSearch(trafficFilter.selection) }}>
							{t("status.viewRequests")}
						</Link>
					</Button>
					{showTurnOn && (
						<Button
							type="button"
							size="sm"
							className="h-7 shrink-0 text-xs"
							onClick={onTurnOn}
							data-testid="model-router-status-turn-on-button"
						>
							{t("status.turnOn")}
						</Button>
					)}
				</div>
			</Card>
		</div>
	);
}