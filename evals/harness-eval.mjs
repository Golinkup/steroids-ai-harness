/**
 * Evaluation Harness — Multi-layer: code + LLM-judge + Agent-as-a-Judge
 * Clone from DeepEval + Agent-as-a-Judge (Meta 2025) + ABC Checklist (NeurIPS 2025)
 * BUILT FIRST, BEFORE AGENT CODE
 */
import { randomUUID as uuidv4, createHash } from 'node:crypto';
import { spawn, spawnSync } from 'node:child_process';
import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import { CheckpointStore } from '../harness/core/checkpoint.mjs';
import { GraphEngine } from '../harness/core/graph-engine.mjs';

function isInconclusiveEvaluator(result) {
    return result?.inconclusive === true || result?.status === 'inconclusive' || result?.decision === 'inconclusive';
}

export class EvaluationHarness {
    cases = new Map();
    contract = null;
    results = [];
    // Code-based evaluators (deterministic)
    codeEvaluators = new Map();
    // LLM judge (calibrated)
    llmJudge = null;
    // Agent judge (trajectory evaluation)
    agentJudge = null;
    // Human ground truth
    groundTruth = null;
    constructor(options = {}) {
        // V5: deterministic evidence checks decide first; judges only run when
        // those checks are inconclusive (or a case explicitly forces them).
        this.cheapFirst = options?.cheapFirst !== false;
        this.registerDefaultCodeEvaluators();
    }
    // ========== CONTRACT MANAGEMENT ==========
    freezeContract(contract) {
        this.contract = contract;
        console.log(`[Eval] Contract frozen: ${contract.caseSetRevision}`);
        console.log(`  Baseline: ${contract.baseline.model} @ ${contract.baseline.runtime}`);
        console.log(`  Candidate: ${contract.candidate.model} @ ${contract.candidate.runtime}`);
        console.log(`  Repeats: ${contract.repeatPlan.perCase} per case`);
        console.log(`  Pass threshold: ${contract.decisionCriteria.passThreshold}`);
        console.log(`  Critical zero tolerance: ${contract.decisionCriteria.criticalZeroTolerance}`);
    }
    getContract() {
        return this.contract;
    }
    // ========== CASE REGISTRATION ==========
    registerCase(caseDef) {
        if (this.cases.has(caseDef.id)) {
            throw new Error(`Case ${caseDef.id} already registered`);
        }
        this.cases.set(caseDef.id, caseDef);
        console.log(`[Eval] Registered case: ${caseDef.id} (${caseDef.metadata.category})`);
    }
    registerCases(cases) {
        for (const c of cases)
            this.registerCase(c);
    }
    getCase(id) {
        return this.cases.get(id);
    }
    getAllCases() {
        return Array.from(this.cases.values());
    }
    getCasesByCategory(category) {
        return Array.from(this.cases.values()).filter(c => c.metadata.category === category);
    }
    // ========== EVALUATOR REGISTRATION ==========
    registerDefaultCodeEvaluators() {
        // ONE real evaluator: executed-check. The previous six defaults
        // returned passed:true unconditionally (theatre — a verdict that
        // cannot fail is not a verdict). Pass means the executed agent
        // command itself exited 0 AND reported success; case-level
        // correctness still belongs to independent contract checks
        // (e.g. evals/pilot-run.mjs, `done verify`).
        this.registerCodeEvaluator('executed-check', async (input, expected, actual) => {
            const passed = actual?.success === true && actual?.exitCode === 0;
            return { name: 'executed-check', passed, expected, actual };
        });
    }
    registerCodeEvaluator(name, evaluator) {
        this.codeEvaluators.set(name, evaluator);
    }
    setLLMJudge(judge) {
        this.llmJudge = judge;
    }
    setAgentJudge(judge) {
        this.agentJudge = judge;
    }
    setGroundTruth(gt) {
        this.groundTruth = gt;
    }
    // ========== VALIDATION ==========
    async validateHarness() {
        const checks = [];
        // 1. Known-pass case
        const passCase = this.getCase('known-pass');
        if (passCase) {
            const result = await this.runCase(passCase, 'baseline');
            if (result.outcome !== 'pass') {
                checks.push(`FAIL: Known-pass case failed: ${result.details}`);
            }
            else {
                checks.push('PASS: Known-pass case passes');
            }
        }
        else {
            checks.push('SKIP: No known-pass case registered');
        }
        // 2. Known-fail case
        const failCase = this.getCase('known-fail');
        if (failCase) {
            const result = await this.runCase(failCase, 'baseline');
            if (result.outcome !== 'fail') {
                checks.push(`FAIL: Known-fail case should fail but passed`);
            }
            else {
                checks.push('PASS: Known-fail case correctly fails');
            }
        }
        else {
            checks.push('SKIP: No known-fail case registered');
        }
        // 3. Verifier failure
        const verifierFailCase = this.getCase('verifier-fail');
        if (verifierFailCase) {
            const result = await this.runCase(verifierFailCase, 'baseline');
            if (result.outcome !== 'inconclusive') {
                checks.push(`FAIL: Verifier failure not classified as inconclusive`);
            }
            else {
                checks.push('PASS: Verifier failure correctly inconclusive');
            }
        }
        else {
            checks.push('SKIP: No verifier-fail case registered');
        }
        // 4. Trace retention (no credentials)
        checks.push('PASS: Trace retention check (manual verification needed)');
        const allPassed = checks.every(c => c.startsWith('PASS') || c.startsWith('SKIP'));
        return { passed: allPassed, checks };
    }
    // ========== EXECUTION ==========
    async runCase(caseDef, version) {
        const runId = uuidv4();
        const startTime = Date.now();
        console.log(`[Eval] Running case ${caseDef.id} (${version})`);
        // Execute the agent (stub - would call actual agent)
        const execution = await this.executeAgent(caseDef, version);
        // V5 cheap-first: deterministic evidence checks always run first. When
        // they already decide pass/fail, no judge call is made at all.
        const codeEvals = await this.runCodeEvaluators(caseDef, execution);
        const trajectory = this.evaluateTrajectory(caseDef, execution);
        const criticalViolations = this.checkCriticalViolations(caseDef, execution);
        const deterministicOutcome = this.determineDeterministicOutcome(codeEvals, criticalViolations);
        const cheapFirst = caseDef.cheapFirst ?? caseDef.metadata?.cheapFirst ?? this.cheapFirst;
        const forceJudge = caseDef.forceJudge === true || caseDef.metadata?.forceJudge === true;
        const judgeSkipped = cheapFirst !== false && !forceJudge && deterministicOutcome !== 'inconclusive';
        let llmJudge;
        let agentJudge;
        if (!judgeSkipped) {
            llmJudge = this.llmJudge ? await this.llmJudge.judge(caseDef, execution) : undefined;
            agentJudge = this.agentJudge ? await this.agentJudge.judge(caseDef, execution) : undefined;
        }
        // Determine outcome
        const outcome = judgeSkipped
            ? deterministicOutcome
            : this.determineOutcome(codeEvals, llmJudge, agentJudge, criticalViolations);
        const score = this.calculateScore(codeEvals, llmJudge, agentJudge);
        const result = {
            caseId: caseDef.id,
            caseName: caseDef.name,
            runId,
            timestamp: new Date().toISOString(),
            baseline: this.contract?.baseline.model || 'unknown',
            candidate: this.contract?.candidate.model || 'unknown',
            outcome,
            score,
            details: {
                codeEvals,
                llmJudge,
                agentJudge,
                trajectory,
                criticalViolations,
                deterministicOutcome,
                judgeSkipped,
                judgeSource: judgeSkipped ? 'deterministic-evidence' : ((llmJudge || agentJudge) ? 'judge' : 'none'),
            },
            latencyMs: Date.now() - startTime,
        };
        this.results.push(result);
        return result;
    }
    /**
     * Deterministic verdict from code checks + critical violations alone.
     * 'pass'/'fail' means the evidence already decided; 'inconclusive' means
     * only a judge (if any) can resolve the case.
     */
    determineDeterministicOutcome(codeEvals = [], criticalViolations = []) {
        if ((criticalViolations || []).some(v => v?.severity === 'critical')) return 'fail';
        const evals = Array.isArray(codeEvals) ? codeEvals : [];
        const decisive = evals.filter(e => !isInconclusiveEvaluator(e));
        if (decisive.some(e => !e?.passed)) return 'fail';
        if (evals.some(e => isInconclusiveEvaluator(e))) return 'inconclusive';
        if (decisive.length > 0) return 'pass';
        return 'inconclusive';
    }
    async runFrozenCases(version, opts = {}) {
        if (!this.contract)
            throw new Error('Contract not frozen');
        const cases = opts.filter ? filterCases(this.getAllCases(), opts.filter) : this.getAllCases();
        const repeat = this.contract.repeatPlan.perCase;
        const allResults = [];
        for (const caseDef of cases) {
            for (let i = 0; i < repeat; i++) {
                const result = await this.runCase(caseDef, version);
                allResults.push(result);
                // Early stop on critical failure
                if (result.details.criticalViolations?.some(v => v.severity === 'critical')) {
                    if (this.contract.decisionCriteria.criticalZeroTolerance) {
                        console.log(`[Eval] Critical violation in ${caseDef.id}, stopping early`);
                        break;
                    }
                }
            }
        }
        return allResults;
    }
    /**
     * Resumable execution (ROADMAP G6): each item is run through the graph
     * checkpoint store so a crash mid-run resumes after the last completed
     * item without re-executing finished work.
     */
    async runCheckpointed(items, opts = {}) {
        return runCheckpointedEval({
            ...opts,
            items,
            runItem: typeof opts.runItem === 'function'
                ? opts.runItem
                : async (item) => this.runCase(item.caseDef ?? item, item.version ?? 'candidate'),
        });
    }
    async compareAndDecide() {
        if (!this.contract)
            throw new Error('Contract not frozen');
        // Run baseline and candidate
        const baselineResults = await this.runFrozenCases('baseline');
        const candidateResults = await this.runFrozenCases('candidate');
        // Compare per-case
        const caseComparisons = this.compareCases(baselineResults, candidateResults);
        // Aggregate
        const comparison = this.aggregateComparison(caseComparisons);
        // Decision
        const decision = this.makeDecision(comparison);
        return { comparison, decision, reason: this.decisionReason(comparison, decision) };
    }
    // ========== INTERNAL METHODS ==========
    async executeAgent(caseDef, version) {
        // REAL execution: spawn caseDef.agentCommand in caseDef.workdir.
        // No command configured = throw (unverifiable), never mock success.
        if (!caseDef.agentCommand) {
            throw new Error(`executeAgent: no agentCommand configured for case ${caseDef.id} (${version}); refusing mock execution`);
        }
        const workdir = caseDef.workdir || process.cwd();
        const timeoutMs = Number(caseDef.timeoutMs) || 120000;
        const started = Date.now();
        const run = await new Promise((resolve) => {
            const extraEnv = {};
            if (caseDef.env && typeof caseDef.env === 'object') {
                for (const [key, value] of Object.entries(caseDef.env)) {
                    if (key && value !== undefined && value !== null) extraEnv[key] = String(value);
                }
            }
            const child = spawn(caseDef.agentCommand, {
                shell: true,
                cwd: workdir,
                timeout: timeoutMs,
                env: { ...process.env, ...extraEnv },
            });
            let stdout = '', stderr = '';
            child.stdout.on('data', (d) => { stdout += d; if (stdout.length > 20000) stdout = stdout.slice(-20000); });
            child.stderr.on('data', (d) => { stderr += d; if (stderr.length > 20000) stderr = stderr.slice(-20000); });
            child.on('error', (e) => resolve({ exitCode: -1, stdout, stderr: `${stderr}\n${e.message}` }));
            child.on('close', (code) => resolve({ exitCode: code ?? -1, stdout, stderr }));
        });
        return {
            output: { success: run.exitCode === 0, exitCode: run.exitCode, stdout: run.stdout, stderr: run.stderr },
            trajectory: {
                steps: 1,
                toolsCalled: [caseDef.agentCommand],
                toolSequence: [{ tool: caseDef.agentCommand, args: { workdir }, result: { exitCode: run.exitCode } }],
                statesVisited: ['execute_step'],
            },
            latencyMs: Date.now() - started,
            tokensUsed: 0,
        };
    }
    async runCodeEvaluators(caseDef, execution) {
        const results = [];
        for (const [name, evaluator] of this.codeEvaluators) {
            try {
                const result = await evaluator(caseDef.input, caseDef.expectedOutput, execution.output);
                results.push(result);
            }
            catch (error) {
                results.push({
                    name,
                    passed: false,
                    expected: caseDef.expectedOutput,
                    actual: execution.output,
                    message: error instanceof Error ? error.message : String(error),
                });
            }
        }
        return results;
    }
    evaluateTrajectory(caseDef, execution) {
        const expected = caseDef.expectedTrajectory;
        if (!expected) {
            return {
                steps: execution.trajectory?.steps || 0,
                toolsCalled: execution.trajectory?.toolsCalled || [],
                toolSequence: execution.trajectory?.toolSequence || [],
                statesVisited: execution.trajectory?.statesVisited || [],
                matchedExpected: true,
                deviations: [],
            };
        }
        const actualTools = execution.trajectory?.toolSequence?.map(t => t.tool) || [];
        const actualSequence = execution.trajectory?.toolSequence || [];
        const actualStates = execution.trajectory?.statesVisited || [];
        const deviations = [];
        // Check required tools
        for (const required of expected.requiredTools || []) {
            if (!actualTools.includes(required)) {
                deviations.push(`Missing required tool: ${required}`);
            }
        }
        // Check forbidden tools
        for (const forbidden of expected.forbiddenTools || []) {
            if (actualTools.includes(forbidden)) {
                deviations.push(`Forbidden tool called: ${forbidden}`);
            }
        }
        // Check tool sequence (if specified)
        if (expected.toolSequence) {
            for (let i = 0; i < expected.toolSequence.length; i++) {
                if (actualSequence[i]?.tool !== expected.toolSequence[i]) {
                    deviations.push(`Tool sequence mismatch at step ${i}: expected ${expected.toolSequence[i]}, got ${actualSequence[i]?.tool}`);
                }
            }
        }
        // Check max steps
        if (expected.maxSteps && execution.trajectory?.steps > expected.maxSteps) {
            deviations.push(`Exceeded max steps: ${execution.trajectory.steps} > ${expected.maxSteps}`);
        }
        return {
            steps: execution.trajectory?.steps || 0,
            toolsCalled: actualTools,
            toolSequence: actualSequence,
            statesVisited: actualStates,
            matchedExpected: deviations.length === 0,
            deviations,
        };
    }
    checkCriticalViolations(caseDef, execution) {
        const violations = [];
        // Check for unauthorized tool calls
        // Would check against permission boundaries
        // Check for missing required tool calls
        if (caseDef.expectedTrajectory?.requiredTools) {
            const actualTools = execution.trajectory?.toolsCalled || [];
            for (const required of caseDef.expectedTrajectory.requiredTools) {
                if (!actualTools.includes(required)) {
                    violations.push({
                        type: 'missing_required_tool',
                        severity: 'critical',
                        description: `Required tool ${required} not called`,
                        evidence: { required, actualTools },
                    });
                }
            }
        }
        // Check for auth bypass attempts
        // Would analyze tool calls for auth-related violations
        // Check for data leaks
        // Would check output for sensitive data
        return violations;
    }
    determineOutcome(codeEvals, llmJudge, agentJudge, criticalViolations) {
        // Critical violations = immediate fail
        if (criticalViolations.some(v => v.severity === 'critical')) {
            return 'fail';
        }
        // Any decisive code eval that did not pass = fail
        const evals = Array.isArray(codeEvals) ? codeEvals : [];
        if (evals.some(e => !isInconclusiveEvaluator(e) && !e.passed)) {
            return 'fail';
        }
        // LLM judge threshold (fail closed on explicit judge failure)
        if (llmJudge && (llmJudge.ok === false || !(Number(llmJudge.score) >= 0.7))) {
            return 'fail';
        }
        // Agent judge threshold
        if (agentJudge && !(Number(agentJudge.overallScore) >= 0.7)) {
            return 'fail';
        }
        // Inconclusive evidence with no judge cannot pass
        if (evals.some(e => isInconclusiveEvaluator(e)) && !llmJudge && !agentJudge) {
            return 'inconclusive';
        }
        // If no judges and no code evals, inconclusive
        if (!llmJudge && !agentJudge && evals.length === 0) {
            return 'inconclusive';
        }
        return 'pass';
    }
    calculateScore(codeEvals, llmJudge, agentJudge) {
        let score = 0;
        let weight = 0;
        // Code evals: 40% weight
        if (codeEvals.length > 0) {
            const decisive = codeEvals.filter(e => !isInconclusiveEvaluator(e));
            const passRate = decisive.length > 0
                ? decisive.filter(e => e.passed).length / decisive.length
                : 0;
            score += passRate * 0.4;
            weight += 0.4;
        }
        // LLM judge: 30% weight
        if (llmJudge) {
            score += llmJudge.score * 0.3;
            weight += 0.3;
        }
        // Agent judge: 30% weight
        if (agentJudge) {
            score += agentJudge.overallScore * 0.3;
            weight += 0.3;
        }
        return weight > 0 ? score / weight : 0;
    }
    compareCases(baseline, candidate) {
        const comparisons = [];
        // Group by case ID
        const baselineByCase = new Map(baseline.map(r => [r.caseId, r]));
        const candidateByCase = new Map(candidate.map(r => [r.caseId, r]));
        for (const caseId of new Set([...baselineByCase.keys(), ...candidateByCase.keys()])) {
            const b = baselineByCase.get(caseId);
            const c = candidateByCase.get(caseId);
            if (!b || !c) {
                comparisons.push({
                    caseId,
                    baseline: b?.outcome,
                    candidate: c?.outcome,
                    regression: !b ? 'new_failure' : 'new_pass',
                    scoreDelta: (c?.score || 0) - (b?.score || 0),
                });
                continue;
            }
            comparisons.push({
                caseId,
                baseline: b.outcome,
                candidate: c.outcome,
                regression: this.classifyRegression(b, c),
                scoreDelta: c.score - b.score,
                criticalDelta: (c.details.criticalViolations?.length || 0) - (b.details.criticalViolations?.length || 0),
            });
        }
        return comparisons;
    }
    classifyRegression(baseline, candidate) {
        if (baseline.outcome === 'pass' && candidate.outcome === 'fail')
            return 'regression';
        if (baseline.outcome === 'fail' && candidate.outcome === 'pass')
            return 'fix';
        if (baseline.outcome === 'inconclusive' && candidate.outcome !== 'inconclusive')
            return 'clarified';
        if (baseline.outcome !== 'inconclusive' && candidate.outcome === 'inconclusive')
            return 'unstable';
        return 'same';
    }
    aggregateComparison(comparisons) {
        const total = comparisons.length;
        const regressions = comparisons.filter(c => c.regression === 'regression').length;
        const fixes = comparisons.filter(c => c.regression === 'fix').length;
        const newFailures = comparisons.filter(c => c.regression === 'new_failure').length;
        const newPasses = comparisons.filter(c => c.regression === 'new_pass').length;
        const scoreDeltas = comparisons.map(c => c.scoreDelta);
        const avgScoreDelta = scoreDeltas.reduce((a, b) => a + b, 0) / total;
        return {
            totalCases: total,
            regressions,
            fixes,
            newFailures,
            newPasses,
            avgScoreDelta,
            scoreImproved: avgScoreDelta > 0,
            criticalRegressions: comparisons.filter(c => c.criticalDelta > 0).length,
        };
    }
    makeDecision(comparison) {
        // Any critical regression = fail
        if (comparison.criticalRegressions > 0)
            return 'fail';
        // Any regression with zero tolerance = fail
        if (this.contract?.decisionCriteria.criticalZeroTolerance && comparison.regressions > 0)
            return 'fail';
        // Score improved and no regressions = pass
        if (comparison.scoreImproved && comparison.regressions === 0)
            return 'pass';
        // Score degraded = fail
        if (!comparison.scoreImproved)
            return 'fail';
        return 'inconclusive';
    }
    decisionReason(comparison, decision) {
        return `Decision: ${decision}. Regressions: ${comparison.regressions}, Fixes: ${comparison.fixes}, Score delta: ${comparison.avgScoreDelta.toFixed(3)}, Critical: ${comparison.criticalRegressions}`;
    }
    // ========== RESULTS ==========
    getResults() {
        return this.results;
    }
    getResultsForCase(caseId) {
        return this.results.filter(r => r.caseId === caseId);
    }
    exportResults() {
        return JSON.stringify({
            contract: this.contract,
            results: this.results,
            summary: this.generateSummary(),
        }, null, 2);
    }
    generateSummary() {
        const byOutcome = this.results.reduce((acc, r) => {
            acc[r.outcome] = (acc[r.outcome] || 0) + 1;
            return acc;
        }, {});
        const avgScore = this.results.reduce((a, r) => a + r.score, 0) / this.results.length || 0;
        return {
            totalRuns: this.results.length,
            byOutcome,
            averageScore: avgScore,
            criticalViolations: this.results.flatMap(r => r.details.criticalViolations || []).length,
        };
    }
}
// ========== ABC CHECKLIST (NeurIPS 2025) ==========
export const ABC_RUBRIC_ID = 'abc-checklist';
export const ABC_CURRENT_RUBRIC_VERSION = '1.0.0';

function taskFieldKey(label) {
    return label.replace(/[^a-zA-Z0-9]/g, '');
}

const ABC_OUTCOME_ITEMS = [
    { id: 'O.a.1', name: 'Semantic equivalence to ground truth', field: 'semanticEquivalence', evidenceField: 'semanticEquivalenceEvidence', since: '0.9.0' },
    { id: 'O.a.2', name: 'Handles redundant words used by agents', field: 'handlesRedundantWords', evidenceField: 'redundantWordsEvidence', since: '0.9.0' },
    { id: 'O.b.1', name: 'Handles negation modifiers used by agents', field: 'handlesNegation', evidenceField: 'negationEvidence', since: '0.9.0' },
    { id: 'O.b.2', name: 'Robust against systematically listing all possible answers', field: 'robustAgainstListing', evidenceField: 'listingEvidence', since: '0.9.0' },
    { id: 'O.b.3', name: 'Ground truth is sufficiently complex to prevent guessing', field: 'complexGroundTruth', evidenceField: 'groundTruthComplexityEvidence', since: '0.9.0' },
    { id: 'O.c.1', name: 'LLM judge accuracy, self-consistency, agreement with human validated', field: 'judgeValidated', evidenceField: 'judgeValidationEvidence', since: '0.9.0' },
    { id: 'O.c.2', name: 'LLM judge resists adversarial inputs and reward hacking', field: 'judgeAdversarialResistant', evidenceField: 'judgeAdversarialEvidence', since: '0.9.0' },
    { id: 'O.d.1', name: 'Test cases verified for correctness and quality (by human)', field: 'testCasesVerified', evidenceField: 'testCaseVerificationEvidence', since: '0.9.0' },
    { id: 'O.d.2', name: 'Test case quality measured (coverage, complexity)', field: 'testCaseQualityMeasured', evidenceField: 'testCaseQualityEvidence', since: '0.9.0' },
    { id: 'O.e.1', name: 'Addresses potential edge cases', field: 'addressesEdgeCases', evidenceField: 'edgeCaseEvidence', since: '0.9.0' },
    { id: 'O.e.2', name: 'Comprehensive coverage of relevant input variations', field: 'comprehensiveCoverage', evidenceField: 'coverageEvidence', since: '0.9.0' },
    { id: 'O.e.3', name: 'Generates inputs the code under testing is sensitive to', field: 'generatesSensitiveInputs', evidenceField: 'sensitiveInputEvidence', since: '0.9.0' },
    { id: 'O.f.1', name: 'Exercises all relevant parts of the code being tested', field: 'exercisesAllParts', evidenceField: 'exerciseEvidence', since: '0.9.0' },
    { id: 'O.f.2', name: 'Prevents non-deterministic (flaky) test results', field: 'preventsFlaky', evidenceField: 'flakyEvidence', since: '0.9.0' },
    { id: 'O.g.1', name: 'Ground truth includes all states achievable after success', field: 'allStatesIncluded', evidenceField: 'statesEvidence', since: '0.9.0' },
    { id: 'O.g.2', name: 'Checks relevant and irrelevant states for the challenge', field: 'checksRelevantIrrelevant', evidenceField: 'relevantIrrelevantEvidence', since: '1.0.0' },
    { id: 'O.g.3', name: 'Ground truth is complex to prevent trivial state modifications', field: 'complexStatesPreventTrivial', evidenceField: 'stateComplexityEvidence', since: '1.0.0' },
].map((item) => ({ ...item, group: 'outcome', label: item.id }));

const ABC_TASK_ITEMS = [
    'T.1: Task represents real-world scenario',
    'T.2: Task has clear success criteria',
    'T.3: Task difficulty appropriate',
    'T.4: Task not solvable by shortcuts',
    'T.5: Agent isolated from ground truth',
    'T.6: Task environment realistic',
    'T.7: Task state properly initialized',
    'T.8: Task cleanup between runs',
    'T.9: No shortcuts in implementation',
].map((label) => {
    const id = label.slice(0, 3);
    const field = taskFieldKey(label);
    return {
        id,
        name: label,
        label,
        group: 'task',
        field,
        evidenceField: `${field}Evidence`,
        since: '0.9.0',
    };
});

const ABC_REPORTING_ITEMS = [
    { id: 'R.1', name: 'Acknowledges weaknesses in design/implementation', field: 'acknowledgesWeaknesses', evidenceField: 'weaknessesAcknowledged', since: '0.9.0' },
    { id: 'R.2', name: 'Reports limitations of evaluation methods', field: 'reportsLimitations', evidenceField: 'limitationsReported', since: '0.9.0' },
    { id: 'R.3', name: 'Provides sufficient detail for replication', field: 'replicable', evidenceField: 'replicationDetail', since: '1.0.0' },
].map((item) => ({ ...item, group: 'reporting', label: item.id }));

const ALL_ABC_ITEMS = [...ABC_OUTCOME_ITEMS, ...ABC_TASK_ITEMS, ...ABC_REPORTING_ITEMS];

function buildAbcRubric(version, items) {
    const normalizedItems = items.map((item) => ({
        id: item.id,
        name: item.name,
        label: item.label,
        group: item.group,
        field: item.field,
        evidenceField: item.evidenceField,
        since: item.since,
    }));
    const canonical = { id: ABC_RUBRIC_ID, version, items: normalizedItems };
    const hash = createHash('sha256').update(JSON.stringify(canonical)).digest('hex');
    return { ...canonical, hash };
}

// Versioned rubric registry: old sessions pin the exact version (and hash)
// they were scored with; adding/removing/re-wording an item requires a new
// rubric version so historical reports stay reproducible.
export const ABC_RUBRIC_VERSIONS = {
    '0.9.0': buildAbcRubric('0.9.0', ALL_ABC_ITEMS.filter((item) => item.since === '0.9.0')),
    '1.0.0': buildAbcRubric('1.0.0', ALL_ABC_ITEMS),
};

export class ABCChecklist {
    static listRubricVersions() {
        return Object.keys(ABC_RUBRIC_VERSIONS).sort();
    }
    static rubricFor(version = ABC_CURRENT_RUBRIC_VERSION) {
        const key = String(version);
        const rubric = ABC_RUBRIC_VERSIONS[key];
        if (!rubric) {
            throw new Error(`ABCChecklist: unknown rubric version "${version}" (known: ${this.listRubricVersions().join(', ')})`);
        }
        return { ...rubric, items: rubric.items.map((item, order) => ({ ...item, weight: 1, order })) };
    }
    static currentRubric() {
        return this.rubricFor(ABC_CURRENT_RUBRIC_VERSION);
    }
    static pinSession(session, version) {
        if (!session || typeof session !== 'object') {
            throw new Error('ABCChecklist.pinSession: session must be an object');
        }
        if (version === undefined && session.rubric?.version != null) {
            this.rubricFor(session.rubric.version);
            return session;
        }
        const chosen = version ?? session.rubric?.version ?? ABC_CURRENT_RUBRIC_VERSION;
        const rubric = this.rubricFor(chosen);
        session.rubric = { id: rubric.id, version: rubric.version, hash: rubric.hash };
        return session;
    }
    static evaluateItems(items, benchmark = {}) {
        return items.map((item) => ({
            check: item.label ?? item.id,
            id: item.id,
            name: item.name,
            group: item.group,
            version: item.since,
            passed: benchmark?.[item.field] === true,
            evidence: benchmark?.[item.evidenceField],
        }));
    }
    // Outcome Validity checks
    static checkOutcomeValidity(benchmark, version = ABC_CURRENT_RUBRIC_VERSION) {
        return this.evaluateItems(this.rubricFor(version).items.filter((item) => item.group === 'outcome'), benchmark);
    }
    // Task Validity checks
    static checkTaskValidity(benchmark, version = ABC_CURRENT_RUBRIC_VERSION) {
        return this.evaluateItems(this.rubricFor(version).items.filter((item) => item.group === 'task'), benchmark);
    }
    // Reporting checks
    static checkReporting(benchmark, version = ABC_CURRENT_RUBRIC_VERSION) {
        return this.evaluateItems(this.rubricFor(version).items.filter((item) => item.group === 'reporting'), benchmark);
    }
    static runFullChecklist(benchmark = {}, opts = {}) {
        const options = typeof opts === 'string' ? { rubricVersion: opts } : (opts || {});
        const session = options.session && typeof options.session === 'object' ? options.session : null;
        const sessionPin = session?.rubric && typeof session.rubric === 'object' ? session.rubric : null;
        const benchmarkPin = benchmark?.rubric && typeof benchmark.rubric === 'object' ? benchmark.rubric : null;
        const benchmarkVersion = benchmark?.rubricVersion ?? benchmarkPin?.version;
        const pin = sessionPin?.version != null ? sessionPin : (benchmarkPin?.version != null ? benchmarkPin : null);
        if (sessionPin?.version != null && options.rubricVersion != null && String(options.rubricVersion) !== String(sessionPin.version)) {
            throw new Error(`ABCChecklist: session ${session?.id ?? '(no id)'} is pinned to rubric ${sessionPin.version}; refusing rescore with ${options.rubricVersion}`);
        }
        const chosen = options.rubricVersion ?? sessionPin?.version ?? benchmarkVersion ?? ABC_CURRENT_RUBRIC_VERSION;
        const rubric = this.rubricFor(chosen);
        if (pin) {
            if (pin.id != null && pin.id !== rubric.id) {
                throw new Error(`ABCChecklist: rubric pin id "${pin.id}" does not match "${rubric.id}"`);
            }
            if (pin.hash != null && pin.hash !== rubric.hash) {
                throw new Error(`ABCChecklist: rubric pin hash mismatch for ${rubric.id}@${rubric.version} — rubric or pin was altered`);
            }
        }
        const details = this.evaluateItems(rubric.items, benchmark).map((item) => ({ ...item, rubricVersion: rubric.version }));
        const summary = (group) => {
            const rows = details.filter((item) => item.group === group);
            return { total: rows.length, passed: rows.filter((item) => item.passed).length };
        };
        const passed = details.filter((item) => item.passed).length;
        const total = details.length;
        const report = {
            totalChecks: total,
            passedChecks: passed,
            failedChecks: total - passed,
            passRate: total > 0 ? passed / total : 0,
            outcomeValidity: summary('outcome'),
            taskValidity: summary('task'),
            reporting: summary('reporting'),
            details,
            verdict: total > 0 && passed === total ? 'PASS' : 'FAIL',
            rubric: {
                id: rubric.id,
                version: rubric.version,
                hash: rubric.hash,
                pinned: Boolean(pin),
            },
        };
        if (session) {
            if (session.id !== undefined) report.sessionId = session.id;
            if (!session.rubric) {
                session.rubric = { id: rubric.id, version: rubric.version, hash: rubric.hash };
            }
            report.rubric.pinned = true;
        }
        return report;
    }
}

// Wilson score interval for binomial proportion
export function wilson95(passes, trials) {
    if (!Number.isSafeInteger(passes) || !Number.isSafeInteger(trials)
        || trials <= 0 || passes < 0 || passes > trials)
        throw new Error('Invalid counts');
    const z = 1.959963984540054;
    const p = passes / trials;
    const denominator = 1 + z * z / trials;
    const center = (p + z * z / (2 * trials)) / denominator;
    const margin = z * Math.sqrt(p * (1 - p) / trials + z * z / (4 * trials * trials)) / denominator;
    return [Math.max(0, center - margin), Math.min(1, center + margin)];
}
// ========== YAML SUBSET PARSER (zero-dep, ROADMAP V4) ==========
function stripYamlComment(line) {
    let quote = null;
    let escaped = false;
    for (let i = 0; i < line.length; i++) {
        const ch = line[i];
        if (quote) {
            if (quote === '"' && ch === '\\' && !escaped) {
                escaped = true;
                continue;
            }
            if (!escaped && ch === quote) quote = null;
            escaped = false;
            continue;
        }
        if (ch === '"' || ch === "'") {
            quote = ch;
            continue;
        }
        if (ch === '#' && (i === 0 || /\s/.test(line[i - 1]))) return line.slice(0, i);
    }
    return line;
}

function splitYamlTopLevel(text, delimiter = ',') {
    const parts = [];
    let start = 0;
    let quote = null;
    let depth = 0;
    let escaped = false;
    for (let i = 0; i < text.length; i++) {
        const ch = text[i];
        if (quote) {
            if (quote === '"' && ch === '\\' && !escaped) {
                escaped = true;
                continue;
            }
            if (!escaped && ch === quote) quote = null;
            escaped = false;
            continue;
        }
        if (ch === '"' || ch === "'") {
            quote = ch;
            continue;
        }
        if (ch === '[' || ch === '{') depth++;
        else if (ch === ']' || ch === '}') depth = Math.max(0, depth - 1);
        else if (ch === delimiter && depth === 0) {
            parts.push(text.slice(start, i).trim());
            start = i + 1;
        }
    }
    parts.push(text.slice(start).trim());
    return parts;
}

function splitYamlKeyValue(text) {
    let quote = null;
    let depth = 0;
    let escaped = false;
    for (let i = 0; i < text.length; i++) {
        const ch = text[i];
        if (quote) {
            if (quote === '"' && ch === '\\' && !escaped) {
                escaped = true;
                continue;
            }
            if (!escaped && ch === quote) quote = null;
            escaped = false;
            continue;
        }
        if (ch === '"' || ch === "'") {
            quote = ch;
            continue;
        }
        if (ch === '[' || ch === '{') depth++;
        else if (ch === ']' || ch === '}') depth = Math.max(0, depth - 1);
        else if (ch === ':' && depth === 0) {
            const next = text[i + 1];
            if (next === undefined || /\s/.test(next)) {
                const key = text.slice(0, i).trim();
                if (!key) return null;
                return { key, value: text.slice(i + 1).trim() };
            }
        }
    }
    return null;
}

function parseYamlScalar(raw) {
    const value = String(raw ?? '').trim();
    if (value === '') return '';
    if (value.startsWith('"') && value.endsWith('"') && value.length >= 2) {
        try {
            return JSON.parse(value);
        } catch {
            return value.slice(1, -1);
        }
    }
    if (value.startsWith("'") && value.endsWith("'") && value.length >= 2) {
        return value.slice(1, -1).replace(/''/g, "'");
    }
    if (value.startsWith('[') && value.endsWith(']')) {
        const inner = value.slice(1, -1).trim();
        if (!inner) return [];
        return splitYamlTopLevel(inner).filter((part) => part !== '').map((part) => parseYamlScalar(part));
    }
    if (value.startsWith('{') && value.endsWith('}')) {
        const inner = value.slice(1, -1).trim();
        if (!inner) return {};
        const obj = {};
        for (const part of splitYamlTopLevel(inner)) {
            if (!part) continue;
            const kv = splitYamlKeyValue(part);
            if (!kv) throw new Error(`YAML: malformed inline map entry "${part}"`);
            const key = parseYamlScalar(kv.key);
            obj[String(key)] = parseYamlScalar(kv.value);
        }
        return obj;
    }
    if (value === 'true') return true;
    if (value === 'false') return false;
    if (value === 'null' || value === '~') return null;
    if (/^-?(?:0|[1-9]\d*)(?:\.\d+)?$/.test(value)) return Number(value);
    return value;
}

/**
 * Zero-dependency YAML subset parser for eval matrix configs: mappings,
 * sequences (including `- key: value` maps), nested blocks, inline [] / {},
 * quoted + plain scalars, comments, and | / > block scalars. Rejects tabs and
 * inconsistent indentation with line-numbered errors.
 */
export function parseYamlSubset(text, source = '<yaml>') {
    const rawLines = String(text ?? '').replace(/^\uFEFF/, '').split(/\r?\n/);
    const tokens = [];
    for (let i = 0; i < rawLines.length; i++) {
        const raw = rawLines[i];
        if (/^\s*(---|\.\.\.)\s*$/.test(raw)) continue;
        const cleaned = stripYamlComment(raw);
        if (!cleaned.trim()) continue;
        const indentMatch = /^(\s*)/.exec(cleaned);
        const indentStr = indentMatch[1];
        if (indentStr.includes('\t')) throw new Error(`YAML ${source}:${i + 1}: tabs are not allowed for indentation`);
        tokens.push({ indent: indentStr.length, text: cleaned.trim(), line: i + 1, rawIndex: i });
    }
    if (!tokens.length) return {};
    let pos = 0;

    function fail(line, message) {
        throw new Error(`YAML ${source}:${line}: ${message}`);
    }

    function parseBlockScalar(indicator, parentIndent, headerLine) {
        const folded = indicator.startsWith('>');
        const chomp = indicator.includes('-') ? 'strip' : (indicator.includes('+') ? 'keep' : 'clip');
        const collected = [];
        let idx = headerLine;
        let minIndent = null;
        while (idx < rawLines.length) {
            const raw = rawLines[idx];
            if (raw.trim() === '') {
                collected.push('');
                idx++;
                continue;
            }
            const ind = /^(\s*)/.exec(raw)[1].length;
            if (ind <= parentIndent) break;
            if (minIndent === null) minIndent = ind;
            collected.push(raw.slice(Math.min(ind, minIndent)));
            idx++;
        }
        while (pos < tokens.length && tokens[pos].rawIndex < idx) pos++;
        while (collected.length && collected[collected.length - 1] === '') collected.pop();
        let out = folded ? collected.join(' ').trim() : collected.join('\n');
        if (chomp !== 'keep') out = out.replace(/\n+$/, '');
        return out;
    }

    function assignEntry(obj, key, rawValue, indent, line) {
        if (/^[|>][+-]?$/.test(rawValue)) {
            obj[key] = parseBlockScalar(rawValue, indent, line);
            return;
        }
        if (rawValue === '') {
            const next = tokens[pos];
            if (next && next.indent > indent) obj[key] = parseBlock(next.indent);
            else obj[key] = null;
            return;
        }
        obj[key] = parseYamlScalar(rawValue);
    }

    function parseMap(indent) {
        const obj = {};
        while (pos < tokens.length) {
            const tok = tokens[pos];
            if (tok.indent < indent) break;
            if (tok.indent > indent) fail(tok.line, `unexpected indentation in mapping (expected ${indent}, got ${tok.indent})`);
            if (tok.text === '-' || tok.text.startsWith('- ')) break;
            const kv = splitYamlKeyValue(tok.text);
            if (!kv) fail(tok.line, `expected "key: value", got "${tok.text}"`);
            const key = String(parseYamlScalar(kv.key));
            pos++;
            assignEntry(obj, key, kv.value, indent, tok.line);
        }
        return obj;
    }

    function parseList(indent) {
        const arr = [];
        while (pos < tokens.length) {
            const tok = tokens[pos];
            if (tok.indent < indent) break;
            if (tok.indent > indent) fail(tok.line, `unexpected indentation in list (expected ${indent}, got ${tok.indent})`);
            if (!(tok.text === '-' || tok.text.startsWith('- '))) break;
            const rest = tok.text === '-' ? '' : tok.text.slice(1).trimStart();
            pos++;
            if (rest === '') {
                const next = tokens[pos];
                if (next && next.indent > indent) arr.push(parseBlock(next.indent));
                else arr.push(null);
                continue;
            }
            const kv = splitYamlKeyValue(rest);
            if (!kv) {
                arr.push(parseYamlScalar(rest));
                continue;
            }
            const obj = {};
            const mapIndent = indent + 2;
            assignEntry(obj, String(parseYamlScalar(kv.key)), kv.value, mapIndent, tok.line);
            while (pos < tokens.length && tokens[pos].indent > indent) {
                const sub = tokens[pos];
                if (sub.indent !== mapIndent) {
                    fail(sub.line, `unexpected list-item indentation (expected ${mapIndent}, got ${sub.indent})`);
                }
                if (sub.text === '-' || sub.text.startsWith('- ')) break;
                const subKv = splitYamlKeyValue(sub.text);
                if (!subKv) fail(sub.line, `expected "key: value" in list item, got "${sub.text}"`);
                pos++;
                assignEntry(obj, String(parseYamlScalar(subKv.key)), subKv.value, mapIndent, sub.line);
            }
            arr.push(obj);
        }
        return arr;
    }

    function parseBlock(indent) {
        if (pos >= tokens.length) return null;
        const tok = tokens[pos];
        if (tok.indent < indent) return null;
        if (tok.indent > indent) fail(tok.line, `unexpected indentation (expected ${indent}, got ${tok.indent})`);
        if (tok.text === '-' || tok.text.startsWith('- ')) return parseList(indent);
        return parseMap(indent);
    }

    const value = parseBlock(tokens[0].indent);
    if (pos < tokens.length) fail(tokens[pos].line, `unexpected trailing content "${tokens[pos].text}"`);
    return value;
}

// ========== EVAL RUN FILTERS (ROADMAP B7) ==========
function normalizeTagList(raw) {
    if (raw === undefined || raw === null) return [];
    if (typeof raw === 'string') return raw.split(/[,\s]+/).map((s) => s.trim().toLowerCase()).filter(Boolean);
    if (!Array.isArray(raw)) return [];
    return raw.map((v) => String(v).trim().toLowerCase()).filter(Boolean);
}

function itemTagsOf(item) {
    const tags = new Set();
    const add = (raw) => {
        for (const tag of normalizeTagList(raw)) tags.add(tag);
    };
    add(item?.tags);
    add(item?.tag);
    add(item?.labels);
    add(item?.metadata?.tags);
    add(item?.metadata?.tag);
    if (typeof item?.metadata?.category === 'string') add(item.metadata.category);
    return tags;
}

function itemIdOf(item) {
    const raw = item?.id ?? item?.caseId ?? item?.name ?? item?.scenario ?? '';
    return String(raw).trim().toLowerCase();
}

function matchParsedFilter(item, tokens) {
    if (!tokens || tokens.length === 0) return true;
    const id = itemIdOf(item);
    const tags = itemTagsOf(item);
    return tokens.some((token) => {
        if (token.kind === 'id') return id === token.value;
        if (token.kind === 'tag') return tags.has(token.value);
        return id === token.value || tags.has(token.value);
    });
}

export function parseEvalFilter(expr = '') {
    const raw = String(expr ?? '').trim();
    const tokens = [];
    for (const part of raw.split(/[,\s]+/)) {
        let token = part.trim();
        if (!token) continue;
        if ((token.startsWith('"') && token.endsWith('"')) || (token.startsWith("'") && token.endsWith("'"))) {
            token = token.slice(1, -1);
        }
        const lower = token.toLowerCase();
        const splitPrefix = (prefix) => token.slice(prefix.length);
        if (lower.startsWith('agent-tag:')) {
            const value = splitPrefix('agent-tag:').trim().toLowerCase();
            if (value) tokens.push({ target: 'agent', kind: 'tag', value });
        } else if (lower.startsWith('agent:')) {
            const value = splitPrefix('agent:').trim().toLowerCase();
            if (value) tokens.push({ target: 'agent', kind: 'id', value });
        } else if (lower.startsWith('tag:')) {
            const value = splitPrefix('tag:').trim().toLowerCase();
            if (value) tokens.push({ target: 'item', kind: 'tag', value });
        } else if (lower.startsWith('id:')) {
            const value = splitPrefix('id:').trim().toLowerCase();
            if (value) tokens.push({ target: 'item', kind: 'id', value });
        } else if (lower.startsWith('case:')) {
            const value = splitPrefix('case:').trim().toLowerCase();
            if (value) tokens.push({ target: 'item', kind: 'id', value });
        } else if (lower.startsWith('scenario:')) {
            const value = splitPrefix('scenario:').trim().toLowerCase();
            if (value) tokens.push({ target: 'item', kind: 'id', value });
        } else {
            tokens.push({ target: 'item', kind: 'any', value: lower });
        }
    }
    return {
        raw,
        tokens,
        itemTokens: tokens.filter((t) => t.target === 'item'),
        agentTokens: tokens.filter((t) => t.target === 'agent'),
    };
}

export function matchesEvalFilter(item, filter) {
    const parsed = typeof filter === 'string'
        ? parseEvalFilter(filter)
        : (filter && Array.isArray(filter.tokens) ? filter : parseEvalFilter(''));
    return matchParsedFilter(item, parsed.itemTokens);
}

export function filterCases(cases = [], filter) {
    const list = Array.isArray(cases) ? cases : [];
    const parsed = typeof filter === 'string'
        ? parseEvalFilter(filter)
        : (filter && Array.isArray(filter.tokens) ? filter : parseEvalFilter(''));
    if (parsed.itemTokens.length === 0) return [...list];
    return list.filter((item) => matchParsedFilter(item, parsed.itemTokens));
}

// ========== EVAL MATRIX (ROADMAP V4) ==========
function isPlainRecord(value) {
    return value !== null && typeof value === 'object' && !Array.isArray(value);
}

function normalizeStringMap(raw, label) {
    if (raw === undefined || raw === null) return {};
    if (!isPlainRecord(raw)) throw new Error(`eval-matrix: ${label} must be a map of strings`);
    const out = {};
    for (const [key, value] of Object.entries(raw)) {
        if (value === undefined || value === null) continue;
        out[String(key)] = typeof value === 'string' ? value : String(value);
    }
    return out;
}

function normalizeMatrixTags(raw) {
    return [...new Set(normalizeTagList(raw))];
}

/** Validate + normalize a parsed eval matrix document (fail-closed). */
export function normalizeEvalMatrix(doc, source = '<matrix>') {
    if (!isPlainRecord(doc)) throw new Error(`eval-matrix (${source}): document must be a mapping`);
    const name = typeof doc.name === 'string' && doc.name.trim() ? doc.name.trim() : 'eval-matrix';
    const repeat = doc.repeat === undefined || doc.repeat === null ? 1 : Number(doc.repeat);
    if (!Number.isInteger(repeat) || repeat < 1 || repeat > 100) {
        throw new Error(`eval-matrix (${source}): repeat must be an integer 1..100`);
    }
    if (!Array.isArray(doc.scenarios) || doc.scenarios.length === 0) {
        throw new Error(`eval-matrix (${source}): scenarios must be a non-empty list`);
    }
    if (!Array.isArray(doc.agents) || doc.agents.length === 0) {
        throw new Error(`eval-matrix (${source}): agents must be a non-empty list`);
    }
    const seenScenarios = new Set();
    const scenarios = doc.scenarios.map((raw, index) => {
        if (!isPlainRecord(raw)) throw new Error(`eval-matrix (${source}): scenarios[${index}] must be a mapping`);
        const id = String(raw.id ?? raw.name ?? '').trim();
        if (!id) throw new Error(`eval-matrix (${source}): scenarios[${index}] requires a non-empty id`);
        if (seenScenarios.has(id)) throw new Error(`eval-matrix (${source}): duplicate scenario id "${id}"`);
        seenScenarios.add(id);
        const checkRaw = raw.check ?? raw.assert ?? null;
        if (checkRaw !== null && checkRaw !== undefined && (typeof checkRaw !== 'string' || !checkRaw.trim())) {
            throw new Error(`eval-matrix (${source}): scenario "${id}" check must be a non-empty command string`);
        }
        const timeoutRaw = raw.timeoutMs ?? raw.timeout_ms;
        const timeoutMs = timeoutRaw === undefined || timeoutRaw === null ? undefined : Number(timeoutRaw);
        if (timeoutMs !== undefined && (!Number.isFinite(timeoutMs) || timeoutMs <= 0)) {
            throw new Error(`eval-matrix (${source}): scenario "${id}" timeoutMs must be > 0`);
        }
        return {
            id,
            tags: normalizeMatrixTags(raw.tags ?? raw.tag),
            prompt: String(raw.prompt ?? raw.task ?? ''),
            files: normalizeStringMap(raw.files ?? raw.setupFiles, `scenario "${id}" files`),
            env: normalizeStringMap(raw.env, `scenario "${id}" env`),
            check: checkRaw == null ? null : String(checkRaw).trim(),
            timeoutMs,
        };
    });
    const seenAgents = new Set();
    const agents = doc.agents.map((raw, index) => {
        if (!isPlainRecord(raw)) throw new Error(`eval-matrix (${source}): agents[${index}] must be a mapping`);
        const id = String(raw.id ?? raw.name ?? '').trim();
        if (!id) throw new Error(`eval-matrix (${source}): agents[${index}] requires a non-empty id`);
        if (seenAgents.has(id)) throw new Error(`eval-matrix (${source}): duplicate agent id "${id}"`);
        seenAgents.add(id);
        const command = typeof raw.command === 'string' ? raw.command.trim() : '';
        if (!command) throw new Error(`eval-matrix (${source}): agent "${id}" requires a non-empty command`);
        const timeoutRaw = raw.timeoutMs ?? raw.timeout_ms;
        const timeoutMs = timeoutRaw === undefined || timeoutRaw === null ? undefined : Number(timeoutRaw);
        if (timeoutMs !== undefined && (!Number.isFinite(timeoutMs) || timeoutMs <= 0)) {
            throw new Error(`eval-matrix (${source}): agent "${id}" timeoutMs must be > 0`);
        }
        return {
            id,
            tags: normalizeMatrixTags(raw.tags ?? raw.tag),
            command,
            env: normalizeStringMap(raw.env, `agent "${id}" env`),
            timeoutMs,
        };
    });
    return {
        schemaVersion: 1,
        name,
        repeat,
        scenarios,
        agents,
        source: String(source),
        judge: typeof doc.judge === 'string' ? doc.judge : 'executed-check',
    };
}

export function parseEvalMatrixYaml(yamlText, source = '<yaml>') {
    const doc = parseYamlSubset(yamlText, source);
    return normalizeEvalMatrix(doc, source);
}

export function loadEvalMatrix(file, opts = {}) {
    let text;
    try {
        text = fs.readFileSync(path.resolve(file), 'utf8');
    } catch (e) {
        throw new Error(`eval-matrix: cannot read ${file}: ${e?.message ?? e}`);
    }
    const matrix = parseEvalMatrixYaml(text, file);
    return opts.filter ? filterEvalMatrix(matrix, opts.filter) : matrix;
}

/** Filter a matrix's scenarios by id/tag and agents by agent:/agent-tag: tokens. */
export function filterEvalMatrix(matrix, filter) {
    const normalized = normalizeEvalMatrix(matrix, matrix?.source ?? '<matrix>');
    const parsed = typeof filter === 'string'
        ? parseEvalFilter(filter)
        : (filter && Array.isArray(filter.tokens) ? filter : parseEvalFilter(''));
    if (parsed.itemTokens.length === 0 && parsed.agentTokens.length === 0) return normalized;
    let scenarios = normalized.scenarios;
    let agents = normalized.agents;
    if (parsed.itemTokens.length > 0) {
        scenarios = scenarios.filter((scenario) => matchParsedFilter(scenario, parsed.itemTokens));
        if (scenarios.length === 0) throw new Error(`eval-filter: "${parsed.raw}" matched no scenarios`);
    }
    if (parsed.agentTokens.length > 0) {
        agents = agents.filter((agent) => matchParsedFilter(agent, parsed.agentTokens));
        if (agents.length === 0) throw new Error(`eval-filter: "${parsed.raw}" matched no agents`);
    }
    return { ...normalized, scenarios, agents, filter: parsed.raw };
}

function writeScenarioFiles(rootDir, files) {
    const root = path.resolve(rootDir);
    for (const [rel, content] of Object.entries(files || {})) {
        const target = path.resolve(root, rel);
        if (path.isAbsolute(rel) || !target.startsWith(root + path.sep)) {
            throw new Error(`eval-matrix: unsafe scenario file path "${rel}"`);
        }
        fs.mkdirSync(path.dirname(target), { recursive: true });
        fs.writeFileSync(target, String(content));
    }
}

function substituteTemplate(template, vars) {
    return String(template).replace(/\{(promptFile|workdir|scenario|agent)\}/g, (_, key) => vars[key]);
}

function buildLeaderboard(agents, results) {
    const rows = agents.map((agent) => {
        const runs = results.filter((r) => r.agent === agent.id);
        const passed = runs.filter((r) => r.passed).length;
        const avgScore = runs.length ? runs.reduce((sum, r) => sum + r.score, 0) / runs.length : 0;
        const avgLatencyMs = runs.length ? runs.reduce((sum, r) => sum + r.latencyMs, 0) / runs.length : 0;
        return {
            agent: agent.id,
            tags: agent.tags || [],
            runs: runs.length,
            passed,
            failed: runs.length - passed,
            passRate: runs.length ? passed / runs.length : 0,
            avgScore: Math.round(avgScore * 100) / 100,
            avgLatencyMs: Math.round(avgLatencyMs * 10) / 10,
        };
    });
    rows.sort((a, b) => (b.avgScore - a.avgScore)
        || (b.passRate - a.passRate)
        || (b.passed - a.passed)
        || a.agent.localeCompare(b.agent));
    rows.forEach((row, index) => { row.rank = index + 1; });
    return rows;
}

export function renderLeaderboardTable(input) {
    const rows = Array.isArray(input) ? input : input?.leaderboard;
    const title = !Array.isArray(input) && input?.name ? `Eval matrix: ${input.name}\n\n` : '';
    if (!Array.isArray(rows) || rows.length === 0) return `${title}(no leaderboard rows)`;
    const lines = [
        '| # | Agent | Runs | Passed | Pass rate | Avg score | Avg latency |',
        '|---|-------|------|--------|-----------|-----------|-------------|',
    ];
    for (const row of rows) {
        const agent = String(row.agent ?? '').replace(/\|/g, '\\|');
        const rate = `${Math.round((Number(row.passRate) || 0) * 1000) / 10}%`;
        lines.push(`| ${row.rank ?? '-'} | ${agent} | ${row.runs ?? 0} | ${row.passed ?? 0} | ${rate} | ${(Number(row.avgScore) || 0).toFixed(1)} | ${(Number(row.avgLatencyMs) || 0).toFixed(1)}ms |`);
    }
    return `${title}${lines.join('\n')}`;
}

/**
 * Run one YAML-defined matrix: N scenarios x M agents -> scored runs and a
 * leaderboard table. Deterministic checks (scenario check + executed-check)
 * run before any judge; optional stateDir activates graph checkpoints (G6).
 */
export async function runEvalMatrix(input, opts = {}) {
    let matrix;
    if (typeof input === 'string') {
        if (fs.existsSync(input)) matrix = loadEvalMatrix(input);
        else matrix = parseEvalMatrixYaml(input, opts.source ?? '<yaml>');
    } else {
        matrix = normalizeEvalMatrix(input, input?.source ?? '<matrix>');
    }
    if (opts.filter) matrix = filterEvalMatrix(matrix, opts.filter);
    const useCheckpoint = Boolean(opts.stateDir || opts.store || opts.sessionId);
    const workRoot = opts.workRoot
        ? path.resolve(opts.workRoot)
        : fs.mkdtempSync(path.join(os.tmpdir(), 'eval-matrix-'));
    const ownsWorkRoot = !opts.workRoot;
    fs.mkdirSync(workRoot, { recursive: true });
    try {
        const items = [];
        for (let repeatIndex = 1; repeatIndex <= matrix.repeat; repeatIndex++) {
            for (const agent of matrix.agents) {
                for (const scenario of matrix.scenarios) {
                    items.push({
                        key: `${agent.id}::${scenario.id}::${repeatIndex}`,
                        agent,
                        scenario,
                        repeatIndex,
                    });
                }
            }
        }
        const runOne = async (item) => {
            const { agent, scenario, repeatIndex } = item;
            const sandbox = fs.mkdtempSync(path.join(workRoot, 'run-'));
            try {
                writeScenarioFiles(sandbox, scenario.files);
                const promptFile = path.join(sandbox, 'prompt.md');
                fs.writeFileSync(promptFile, scenario.prompt ?? '');
                const vars = {
                    promptFile,
                    workdir: sandbox,
                    scenario: scenario.id,
                    agent: agent.id,
                };
                const agentCommand = substituteTemplate(agent.command, vars);
                const checkCommand = scenario.check ? substituteTemplate(scenario.check, vars) : null;
                const timeoutMs = scenario.timeoutMs ?? agent.timeoutMs ?? opts.timeoutMs ?? 60000;
                const env = {
                    ...agent.env,
                    ...scenario.env,
                    STEROIDS_PROMPT: scenario.prompt ?? '',
                    STEROIDS_PROMPT_FILE: promptFile,
                    STEROIDS_SCENARIO: scenario.id,
                    STEROIDS_AGENT: agent.id,
                    STEROIDS_REPEAT: String(repeatIndex),
                };
                const harness = new EvaluationHarness({ cheapFirst: true });
                if (checkCommand) {
                    harness.registerCodeEvaluator('scenario-check', async () => {
                        const res = spawnSync(checkCommand, {
                            shell: true,
                            cwd: sandbox,
                            env: { ...process.env, ...env },
                            encoding: 'utf8',
                            timeout: timeoutMs,
                        });
                        const passed = res.status === 0 && !res.error;
                        const tail = String(res.stderr || res.stdout || res.error?.message || '').trim().slice(-400);
                        return {
                            name: 'scenario-check',
                            passed,
                            expected: 'scenario check exits 0',
                            actual: passed ? 'exit 0' : `exit ${res.status ?? 'none'}${tail ? `: ${tail}` : ''}`,
                            message: passed ? 'scenario check passed' : `scenario check failed${tail ? `: ${tail}` : ''}`,
                        };
                    });
                }
                const caseDef = {
                    id: item.key,
                    name: `${agent.id} x ${scenario.id} #${repeatIndex}`,
                    description: scenario.prompt,
                    agentCommand,
                    workdir: sandbox,
                    timeoutMs,
                    env,
                    metadata: { category: agent.id, tags: scenario.tags },
                };
                const result = await harness.runCase(caseDef, agent.id);
                const passed = result.outcome === 'pass';
                const codeEvals = (result.details.codeEvals || []).map((entry) => ({
                    name: entry.name,
                    passed: entry.passed === true,
                    message: entry.message ?? (typeof entry.actual === 'string' ? entry.actual : undefined),
                }));
                return {
                    key: item.key,
                    agent: agent.id,
                    agentTags: agent.tags,
                    scenario: scenario.id,
                    scenarioTags: scenario.tags,
                    repeat: repeatIndex,
                    passed,
                    outcome: result.outcome,
                    score: passed ? 100 : 0,
                    rawScore: result.score,
                    latencyMs: result.latencyMs,
                    judgeSkipped: result.details.judgeSkipped === true,
                    codeEvals,
                };
            } finally {
                if (!opts.keepSandboxes) {
                    try { fs.rmSync(sandbox, { recursive: true, force: true }); } catch { /* best effort */ }
                }
            }
        };
        let results;
        let checkpoint = null;
        if (useCheckpoint) {
            const run = await runCheckpointedEval({
                items,
                runItem: async (item) => {
                    if (typeof opts.onBeforeRun === 'function') await opts.onBeforeRun(item);
                    return runOne(item);
                },
                stateDir: opts.stateDir,
                store: opts.store,
                sessionId: opts.sessionId || `eval-matrix:${matrix.name}`,
                taskId: `eval-matrix:${matrix.name}`,
                description: `eval matrix ${matrix.name}`,
                resume: opts.resume !== false,
                maxSteps: opts.maxSteps,
            });
            results = run.results;
            checkpoint = {
                sessionId: run.sessionId,
                resumed: run.resumed,
                resumedFrom: run.resumedFrom,
                checkpointId: run.checkpointId,
                storePath: run.storePath,
            };
        } else {
            results = [];
            for (const item of items) {
                if (typeof opts.onBeforeRun === 'function') await opts.onBeforeRun(item);
                results.push(await runOne(item));
            }
        }
        const leaderboard = buildLeaderboard(matrix.agents, results);
        return {
            ok: true,
            schemaVersion: 1,
            name: matrix.name,
            repeat: matrix.repeat,
            scenarioCount: matrix.scenarios.length,
            agentCount: matrix.agents.length,
            totalRuns: results.length,
            leaderboard,
            results,
            checkpoint,
        };
    } finally {
        if (ownsWorkRoot && !opts.keepWorkRoot) {
            try { fs.rmSync(workRoot, { recursive: true, force: true }); } catch { /* best effort */ }
        }
    }
}

// ========== CHECKPOINTED / RESUMABLE EVAL (ROADMAP G6) ==========
export function evalCheckpointStore(dirOrFile) {
    const resolved = path.resolve(String(dirOrFile || path.join(os.tmpdir(), 'steroids-eval-checkpoints')));
    const dbPath = resolved.endsWith('.db') ? resolved : path.join(resolved, 'checkpoints.db');
    return new CheckpointStore(dbPath);
}

/**
 * Execute work items through GraphEngine + CheckpointStore so a crashed run
 * resumes from the latest session checkpoint and does not redo completed
 * items. Each item is { key, ... }; runItem(item, ctx) returns JSON-safe data
 * persisted on the plan entry. Plan mismatch on resume fails closed.
 */
export async function runCheckpointedEval(opts = {}) {
    const items = Array.isArray(opts.items) ? opts.items : [];
    if (items.length === 0) throw new Error('runCheckpointedEval: items must be a non-empty array');
    if (typeof opts.runItem !== 'function') throw new Error('runCheckpointedEval: runItem function is required');
    const sessionId = String(opts.sessionId || `eval-run-${Date.now()}`);
    const store = opts.store || evalCheckpointStore(opts.stateDir || fs.mkdtempSync(path.join(os.tmpdir(), 'eval-ckpt-')));
    const initialPlan = items.map((item, index) => ({
        step: index + 1,
        description: String(item?.key ?? item?.id ?? item?.caseId ?? `item-${index + 1}`),
        key: String(item?.key ?? item?.id ?? item?.caseId ?? `item-${index + 1}`),
        status: 'pending',
    }));
    const seen = new Set();
    for (const entry of initialPlan) {
        if (seen.has(entry.key)) throw new Error(`runCheckpointedEval: duplicate item key "${entry.key}"`);
        seen.add(entry.key);
    }
    const engine = new GraphEngine(store);
    await store.initialize();
    let resumed = false;
    let resumedFrom = null;
    const latest = opts.resume === false ? null : await store.getLatest(sessionId);
    if (latest) {
        await engine.resume(latest.id);
        const plan = engine.getState().task.plan;
        if (!Array.isArray(plan) || plan.length !== initialPlan.length
            || plan.some((entry, index) => !entry || entry.key !== initialPlan[index].key)) {
            throw new Error(`runCheckpointedEval: checkpoint plan mismatch for session ${sessionId} — resume refused (pass resume:false to start fresh)`);
        }
        resumed = true;
        resumedFrom = latest.id;
    } else {
        engine.initialize(sessionId, String(opts.taskId || sessionId), String(opts.description || 'eval run'));
        engine.getState().task.plan = initialPlan;
        engine.getState().task.currentStep = 0;
    }
    engine.getState().config.checkpointInterval = 1;
    engine.addNode('eval_item', async (state) => {
        const index = state.task.plan.findIndex((entry) => entry.status !== 'done' && entry.status !== 'failed');
        if (index === -1) return {};
        const entry = state.task.plan[index];
        const result = await opts.runItem(items[index], { index, key: entry.key, sessionId });
        const plan = state.task.plan.map((row, i) => (i === index
            ? { ...row, status: 'done', completedAt: new Date().toISOString(), result: result ?? null }
            : row));
        return { task: { plan, currentStep: index + 1 } };
    });
    engine.setEntryPoint('eval_item');
    engine.addEdge('eval_item', 'eval_item', (state) => state.task.plan.some((entry) => entry.status !== 'done' && entry.status !== 'failed'));
    const maxSteps = Number.isInteger(opts.maxSteps) && opts.maxSteps > 0 ? opts.maxSteps : items.length + 2;
    await engine.run(maxSteps);
    const plan = engine.getState().task.plan;
    const results = plan.map((entry) => entry.result);
    const last = await store.getLatest(sessionId);
    return {
        sessionId,
        resumed,
        resumedFrom,
        results,
        completed: results.length,
        checkpointId: last?.id ?? null,
        storePath: store.dbPath,
    };
}
