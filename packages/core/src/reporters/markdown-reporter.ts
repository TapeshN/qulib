import type { GapAnalysis } from '../schemas/gap-analysis.schema.js';
import { buildPageHeatmap, renderHeatmapSection } from './heatmap.js';
import { safeWriteFileWithinRoot } from '../security/safe-write.js';
import { escapeMarkdownText as esc } from './markdown-escape.js';

export async function writeMarkdownReport(analysis: GapAnalysis, outputDir: string): Promise<void> {

  const rc = analysis.releaseConfidence;
  const recommendation =
    rc === null
      ? 'NOT SCORED (blocked or insufficient surface)'
      : rc >= 80
        ? 'READY'
        : rc >= 50
          ? 'CONDITIONAL'
          : 'NOT READY';

  // Gap paths/reasons and scenario text derive from the scanned target (selectors, labels,
  // LLM output): escape every one so it renders as data inside its cell or line.
  const gapRows = analysis.gaps
    .map((g) => `| ${esc(g.path)} | ${esc(g.category)} | ${esc(g.severity)} | ${esc(g.reason)} |`)
    .join('\n');

  const scenarioBlocks = analysis.scenarios
    .map((s) => `### ${esc(s.title)}\n${esc(s.description)}\n\nSteps:\n${s.steps.map((step) => `- ${esc(step.description)}`).join('\n')}\n\nRecommended adapters: ${s.recommendations.map((r) => esc(r.adapter)).join(', ')}`)
    .join('\n\n---\n\n');

  const heatmap = buildPageHeatmap(analysis.gaps);
  const heatmapSection = renderHeatmapSection(heatmap);

  const ci = analysis.costIntelligence;
  const costSection = ci
    ? `## Cost Intelligence

- **Per-completion LLM output ceiling:** ${ci.maxOutputTokensPerLlmCall} (${ci.budgetRole.replace(/-/g, ' ')})
- **Meaning:** this caps **one** model completion per scenario-generation call; it is **not** a multi-step or multi-run token budget.
- **Usage (this run):** input ${ci.usageSummary.totalInputTokens}, output ${ci.usageSummary.totalOutputTokens} tokens — _${ci.usageSummary.dataQuality}_
- **Budget warnings:** ${ci.budgetWarnings.length ? ci.budgetWarnings.map((w) => `\n  - ${w}`).join('') : '_none_'}
- **Repeated AI patterns:** ${ci.repeatedOperations.length ? ci.repeatedOperations.map((r) => `\n  - \`${r.promptHash}\` ×${r.count}: ${r.recommendation}`).join('') : '_none detected in this run_'}
- **Deterministic maturity:** **${ci.deterministicMaturity.label}** (level ${ci.deterministicMaturity.level}/5) — ${ci.deterministicMaturity.rationale}${ci.deterministicMaturity.ceilingNote ? `\n  - _${ci.deterministicMaturity.ceilingNote}_` : ''}
- **Conversion recommendations:**${ci.conversionRecommendations.length ? ci.conversionRecommendations.map((c) => `\n  - ${c}`).join('') : '\n  - _none_'}
`
    : '';

  const md = `# Qulib Quality Gap Report

**Generated:** ${analysis.analyzedAt}
**Mode:** ${analysis.mode}
**Release confidence:** ${rc === null ? '—' : `${rc}/100`} — ${recommendation}

## Coverage

- Pages scanned: ${analysis.coveragePagesScanned}
- Scan budget exhausted (unfinished queue): ${analysis.coverageBudgetExceeded ? 'yes' : 'no'}
${analysis.coverageWarning ? `- Warning: **${analysis.coverageWarning}**` : '- Warning: none'}

${heatmapSection}${costSection}
## Coverage gaps (${analysis.gaps.length})

| Path | Category | Severity | Reason |
|------|----------|----------|--------|
${gapRows}

## Generated scenarios (${analysis.scenarios.length})

${scenarioBlocks || '_No scenarios generated._'}

## Decision log

See \`.scan-state/decision-log.json\` for the full audit trail.
`;

  const filePath = await safeWriteFileWithinRoot(outputDir, 'report.md', md);
  console.log(`[qulib] Markdown report written to ${filePath}`);
}
