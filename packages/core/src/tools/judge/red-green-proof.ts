import {
  evaluatePostRunVerdict,
  type PostRunJudgeInput,
  type PostRunJudgeResult,
  type PostRunShipGate,
} from './post-run-judge.js';

export interface RunObservationBundle {
  target: PostRunJudgeInput;
  siblings?: readonly PostRunJudgeInput[];
}

export interface VerifyRedToGreenInput {
  failingRun: RunObservationBundle;
  remediatedRun: RunObservationBundle;
  targetScenarioId: string;
}

export interface SiblingRegressionItem {
  scenarioId: string;
  beforeVerdict?: PostRunJudgeResult['verdict'];
  afterVerdict: PostRunJudgeResult['verdict'];
  afterShipGate: PostRunShipGate;
  evidence: string[];
}

export interface RedToGreenProofResult {
  proven: boolean;
  targetScenarioId: string;
  targetWasRedBefore: boolean;
  targetIsGreenAfter: boolean;
  targetFlippedRedToGreen: boolean;
  beforeVerdict: PostRunJudgeResult;
  afterVerdict: PostRunJudgeResult;
  siblingCountChecked: number;
  siblingRegressions: SiblingRegressionItem[];
  shipGate: 'ship' | 'no_ship';
  reasons: string[];
}

/**
 * Deterministic Red -> Green Remediation Proof Gate.
 *
 * Proves that:
 *   1. `targetScenarioId` failed (or triggered a false-positive blank-render `no_ship` verdict)
 *      in `failingRun` (Red).
 *   2. `targetScenarioId` achieved `clean_pass` + `ship` (including healthy viewport render
 *      integrity when viewport metrics are supplied) in `remediatedRun` (Green).
 *   3. Zero sibling scenarios regressed between `failingRun` and `remediatedRun`.
 */
export function verifyRedToGreenRemediation(
  input: VerifyRedToGreenInput
): RedToGreenProofResult {
  const reasons: string[] = [];

  const beforeVerdict = evaluatePostRunVerdict({
    ...input.failingRun.target,
    scenarioId: input.failingRun.target.scenarioId || input.targetScenarioId,
  });
  const afterVerdict = evaluatePostRunVerdict({
    ...input.remediatedRun.target,
    scenarioId: input.remediatedRun.target.scenarioId || input.targetScenarioId,
  });

  if (beforeVerdict.scenarioId !== input.targetScenarioId) {
    reasons.push(
      `failingRun target scenarioId "${beforeVerdict.scenarioId}" does not match targetScenarioId "${input.targetScenarioId}".`
    );
  }
  if (afterVerdict.scenarioId !== input.targetScenarioId) {
    reasons.push(
      `remediatedRun target scenarioId "${afterVerdict.scenarioId}" does not match targetScenarioId "${input.targetScenarioId}".`
    );
  }

  const targetWasRedBefore =
    beforeVerdict.verdict !== 'clean_pass' && beforeVerdict.shipGate !== 'ship';
  const targetIsGreenAfter =
    afterVerdict.verdict === 'clean_pass' &&
    afterVerdict.shipGate === 'ship' &&
    (afterVerdict.viewportIntegrity ? afterVerdict.viewportIntegrity.ok : true);

  if (!targetWasRedBefore) {
    reasons.push(
      `Target scenario "${input.targetScenarioId}" was not Red in failingRun (got verdict="${beforeVerdict.verdict}", shipGate="${beforeVerdict.shipGate}"); cannot prove remediation without a failing baseline.`
    );
  }
  if (!targetIsGreenAfter) {
    reasons.push(
      `Target scenario "${input.targetScenarioId}" did not reach clean_pass/ship in remediatedRun (got verdict="${afterVerdict.verdict}", shipGate="${afterVerdict.shipGate}").`
    );
  }

  // Evaluate sibling scenarios for zero regressions
  const beforeSiblings = new Map<string, PostRunJudgeResult>();
  for (const sib of input.failingRun.siblings ?? []) {
    beforeSiblings.set(sib.scenarioId, evaluatePostRunVerdict(sib));
  }

  const siblingRegressions: SiblingRegressionItem[] = [];
  const afterSiblingsList = input.remediatedRun.siblings ?? [];
  for (const sib of afterSiblingsList) {
    const afterSib = evaluatePostRunVerdict(sib);
    const beforeSib = beforeSiblings.get(sib.scenarioId);
    if (afterSib.verdict !== 'clean_pass' || afterSib.shipGate !== 'ship') {
      siblingRegressions.push({
        scenarioId: sib.scenarioId,
        beforeVerdict: beforeSib?.verdict,
        afterVerdict: afterSib.verdict,
        afterShipGate: afterSib.shipGate,
        evidence: afterSib.evidence,
      });
    }
  }

  if (siblingRegressions.length > 0) {
    reasons.push(
      `${siblingRegressions.length} sibling scenario(s) failed or regressed in remediatedRun: ${siblingRegressions.map((r) => `${r.scenarioId} (${r.afterVerdict})`).join(', ')}.`
    );
  }

  const targetFlippedRedToGreen =
    beforeVerdict.scenarioId === input.targetScenarioId &&
    afterVerdict.scenarioId === input.targetScenarioId &&
    targetWasRedBefore &&
    targetIsGreenAfter;

  const proven = targetFlippedRedToGreen && siblingRegressions.length === 0;
  if (proven) {
    reasons.push(
      `Proven Red->Green remediation for "${input.targetScenarioId}" (${beforeVerdict.verdict} -> clean_pass) with 0/${afterSiblingsList.length} sibling regressions.`
    );
  }

  return {
    proven,
    targetScenarioId: input.targetScenarioId,
    targetWasRedBefore,
    targetIsGreenAfter,
    targetFlippedRedToGreen,
    beforeVerdict,
    afterVerdict,
    siblingCountChecked: afterSiblingsList.length,
    siblingRegressions,
    shipGate: proven ? 'ship' : 'no_ship',
    reasons,
  };
}
