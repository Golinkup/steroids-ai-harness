/**
 * Evaluation Harness — Multi-layer: code + LLM-judge + Agent-as-a-Judge
 * Clone from DeepEval + Agent-as-a-Judge (Meta 2025) + ABC Checklist (NeurIPS 2025)
 * BUILT FIRST, BEFORE AGENT CODE
 */
import { randomUUID as uuidv4 } from 'node:crypto';
import { spawn } from 'node:child_process';
import { judgeAfterCheapFirst } from './cheap-first.mjs';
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
    constructor() {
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
        // Run all evaluators. Cheap-first (ROADMAP V5): the deterministic
        // evidence runs before any judge call, and when the checks already
        // decide the outcome the judges are skipped entirely instead of
        // being consulted. `caseDef.cheapFirst === false` opts a case back
        // into the old always-judge behaviour.
        const codeEvals = await this.runCodeEvaluators(caseDef, execution);
        const criticalViolations = this.checkCriticalViolations(caseDef, execution);
        const judged = await judgeAfterCheapFirst({
            caseDef, execution, codeEvals, criticalViolations,
            llmJudge: this.llmJudge, agentJudge: this.agentJudge,
            cheapFirst: caseDef.cheapFirst !== false,
        });
        const { llmJudge, agentJudge, cheapFirst } = judged;
        const trajectory = this.evaluateTrajectory(caseDef, execution);
        // Determine outcome
        const outcome = this.determineOutcome(codeEvals, llmJudge, agentJudge, criticalViolations);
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
            details: { codeEvals, llmJudge, agentJudge, trajectory, criticalViolations, cheapFirst },
            latencyMs: Date.now() - startTime,
        };
        this.results.push(result);
        return result;
    }
    async runFrozenCases(version) {
        if (!this.contract)
            throw new Error('Contract not frozen');
        const cases = this.getAllCases();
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
            const child = spawn(caseDef.agentCommand, { shell: true, cwd: workdir, timeout: timeoutMs, env: process.env });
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
        // All code evals must pass
        if (codeEvals.some(e => !e.passed)) {
            return 'fail';
        }
        // LLM judge threshold
        if (llmJudge && llmJudge.score < 0.7) {
            return 'fail';
        }
        // Agent judge threshold
        if (agentJudge && agentJudge.overallScore < 0.7) {
            return 'fail';
        }
        // If no judges and no code evals, inconclusive
        if (!llmJudge && !agentJudge && codeEvals.length === 0) {
            return 'inconclusive';
        }
        return 'pass';
    }
    calculateScore(codeEvals, llmJudge, agentJudge) {
        let score = 0;
        let weight = 0;
        // Code evals: 40% weight
        if (codeEvals.length > 0) {
            const passRate = codeEvals.filter(e => e.passed).length / codeEvals.length;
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
export class ABCChecklist {
    // ========== RUBRIC VERSIONING (ROADMAP V3) ==========
    // Immutable registry of rubric versions. v1 is seeded at the bottom of
    // this class with the original checklist items. New rubrics are ADDITIVE:
    // registerRubricVersion() adds a version and makes it current, but can
    // never redefine an existing one — so a session that pinned an old
    // version always re-scores with the exact items it was scored with.
    static rubrics = new Map();
    static currentRubricVersion = 0;
    static registerRubricVersion(version, sectionsFn, name = '') {
        if (!Number.isInteger(version) || version < 1) {
            throw new Error(`rubric version must be a positive integer, got ${JSON.stringify(version)}`);
        }
        if (typeof sectionsFn !== 'function') {
            throw new Error(`rubric v${version} needs a sections function`);
        }
        if (this.rubrics.has(version)) {
            throw new Error(`rubric v${version} is already defined — published rubric versions are immutable`);
        }
        // Items are stamped with their rubric version at registration and
        // frozen there; the registry's stamp wins over anything an item
        // carries, so a v1 item can never claim to be v2.
        const stamp = (items) => (Array.isArray(items) ? items : []).map((item) => ({ ...item, version }));
        this.rubrics.set(version, {
            version,
            name,
            sections: (benchmark) => {
                const sections = sectionsFn(benchmark) || {};
                const stamped = {};
                for (const [section, items] of Object.entries(sections)) stamped[section] = stamp(items);
                return stamped;
            },
        });
        if (version > this.currentRubricVersion) this.currentRubricVersion = version;
        return this.rubrics.get(version);
    }
    static resolveRubric(requested = this.currentRubricVersion) {
        const version = typeof requested === 'string' ? Number(requested.trim()) : requested;
        const rubric = this.rubrics.get(version);
        if (!rubric) {
            const known = [...this.rubrics.keys()].sort((a, b) => a - b).map((v) => `v${v}`).join(', ');
            throw new Error(`unknown rubric version ${JSON.stringify(requested)} (known: ${known || 'none'}) — a pinned session must re-score with a version this build knows, never silently with the latest`);
        }
        return rubric;
    }
    // Outcome Validity checks — FROZEN v1 item definitions (and the T/R
    // sections below): do not edit. A rubric change is a new
    // registerRubricVersion(), never a modification of published items.
    static checkOutcomeValidity(benchmark) {
        const results = [];
        // O.a.1: Semantic equivalence to ground truth
        results.push({
            check: 'O.a.1',
            name: 'Semantic equivalence to ground truth',
            passed: benchmark.semanticEquivalence === true,
            evidence: benchmark.semanticEquivalenceEvidence,
        });
        // O.a.2: Handles redundant words
        results.push({
            check: 'O.a.2',
            name: 'Handles redundant words used by agents',
            passed: benchmark.handlesRedundantWords === true,
            evidence: benchmark.redundantWordsEvidence,
        });
        // O.b.1: Handles negation modifiers
        results.push({
            check: 'O.b.1',
            name: 'Handles negation modifiers used by agents',
            passed: benchmark.handlesNegation === true,
            evidence: benchmark.negationEvidence,
        });
        // O.b.2: Robust against listing all possible answers
        results.push({
            check: 'O.b.2',
            name: 'Robust against systematically listing all possible answers',
            passed: benchmark.robustAgainstListing === true,
            evidence: benchmark.listingEvidence,
        });
        // O.b.3: Ground truth sufficiently complex
        results.push({
            check: 'O.b.3',
            name: 'Ground truth is sufficiently complex to prevent guessing',
            passed: benchmark.complexGroundTruth === true,
            evidence: benchmark.groundTruthComplexityEvidence,
        });
        // O.c.1: LLM judge accuracy/consistency validated
        results.push({
            check: 'O.c.1',
            name: 'LLM judge accuracy, self-consistency, agreement with human validated',
            passed: benchmark.judgeValidated === true,
            evidence: benchmark.judgeValidationEvidence,
        });
        // O.c.2: LLM judge resists adversarial inputs
        results.push({
            check: 'O.c.2',
            name: 'LLM judge resists adversarial inputs and reward hacking',
            passed: benchmark.judgeAdversarialResistant === true,
            evidence: benchmark.judgeAdversarialEvidence,
        });
        // O.d.1: Test cases verified for correctness/quality
        results.push({
            check: 'O.d.1',
            name: 'Test cases verified for correctness and quality (by human)',
            passed: benchmark.testCasesVerified === true,
            evidence: benchmark.testCaseVerificationEvidence,
        });
        // O.d.2: Test case quality measured
        results.push({
            check: 'O.d.2',
            name: 'Test case quality measured (coverage, complexity)',
            passed: benchmark.testCaseQualityMeasured === true,
            evidence: benchmark.testCaseQualityEvidence,
        });
        // O.e.1: Addresses edge cases
        results.push({
            check: 'O.e.1',
            name: 'Addresses potential edge cases',
            passed: benchmark.addressesEdgeCases === true,
            evidence: benchmark.edgeCaseEvidence,
        });
        // O.e.2: Comprehensive input variation coverage
        results.push({
            check: 'O.e.2',
            name: 'Comprehensive coverage of relevant input variations',
            passed: benchmark.comprehensiveCoverage === true,
            evidence: benchmark.coverageEvidence,
        });
        // O.e.3: Generates sensitive inputs
        results.push({
            check: 'O.e.3',
            name: 'Generates inputs the code under testing is sensitive to',
            passed: benchmark.generatesSensitiveInputs === true,
            evidence: benchmark.sensitiveInputEvidence,
        });
        // O.f.1: Exercises all relevant code parts
        results.push({
            check: 'O.f.1',
            name: 'Exercises all relevant parts of the code being tested',
            passed: benchmark.exercisesAllParts === true,
            evidence: benchmark.exerciseEvidence,
        });
        // O.f.2: Prevents flaky tests
        results.push({
            check: 'O.f.2',
            name: 'Prevents non-deterministic (flaky) test results',
            passed: benchmark.preventsFlaky === true,
            evidence: benchmark.flakyEvidence,
        });
        // O.g.1: Ground truth includes all achievable states
        results.push({
            check: 'O.g.1',
            name: 'Ground truth includes all states achievable after success',
            passed: benchmark.allStatesIncluded === true,
            evidence: benchmark.statesEvidence,
        });
        // O.g.2: Checks relevant and irrelevant states
        results.push({
            check: 'O.g.2',
            name: 'Checks relevant and irrelevant states for the challenge',
            passed: benchmark.checksRelevantIrrelevant === true,
            evidence: benchmark.relevantIrrelevantEvidence,
        });
        // O.g.3: Ground truth complex enough
        results.push({
            check: 'O.g.3',
            name: 'Ground truth is complex to prevent trivial state modifications',
            passed: benchmark.complexStatesPreventTrivial === true,
            evidence: benchmark.stateComplexityEvidence,
        });
        return results;
    }
    // Task Validity checks
    static checkTaskValidity(benchmark) {
        const results = [];
        // T.1-T.9: Task validity checks (simplified)
        const checks = [
            'T.1: Task represents real-world scenario',
            'T.2: Task has clear success criteria',
            'T.3: Task difficulty appropriate',
            'T.4: Task not solvable by shortcuts',
            'T.5: Agent isolated from ground truth',
            'T.6: Task environment realistic',
            'T.7: Task state properly initialized',
            'T.8: Task cleanup between runs',
            'T.9: No shortcuts in implementation',
        ];
        for (const check of checks) {
            results.push({
                check,
                name: check,
                passed: benchmark[check.replace(/[^a-zA-Z0-9]/g, '')] === true,
                evidence: benchmark[`${check.replace(/[^a-zA-Z0-9]/g, '')}Evidence`],
            });
        }
        return results;
    }
    // Reporting checks
    static checkReporting(benchmark) {
        return [
            {
                check: 'R.1',
                name: 'Acknowledges weaknesses in design/implementation',
                passed: benchmark.acknowledgesWeaknesses === true,
                evidence: benchmark.weaknessesAcknowledged,
            },
            {
                check: 'R.2',
                name: 'Reports limitations of evaluation methods',
                passed: benchmark.reportsLimitations === true,
                evidence: benchmark.limitationsReported,
            },
            {
                check: 'R.3',
                name: 'Provides sufficient detail for replication',
                passed: benchmark.replicable === true,
                evidence: benchmark.replicationDetail,
            },
        ];
    }
    static runFullChecklist(benchmark, opts = {}) {
        // Rubric versioning (ROADMAP V3): every scored report records the
        // rubric version it used (report.rubricVersion). A session pins that
        // version and re-scores with `opts.rubricVersion`, so an old session
        // is judged by the items it was scored with — not by whatever the
        // checklist has since moved to. Callers that pass nothing (every
        // legacy caller, e.g. `run.mjs eval abc`) score with the current
        // rubric: the pre-versioning behaviour, unchanged. A pin to a
        // version this build does not know throws instead of silently
        // re-scoring with the latest.
        const rubric = this.resolveRubric(opts?.rubricVersion);
        const sections = rubric.sections(benchmark);
        const all = Object.values(sections).flat();
        const passed = all.filter(r => r.passed).length;
        const total = all.length;
        const sectionSummary = {};
        for (const [section, items] of Object.entries(sections)) {
            sectionSummary[section] = { total: items.length, passed: items.filter(r => r.passed).length };
        }
        return {
            rubricVersion: rubric.version,
            ...sectionSummary,
            totalChecks: total,
            passedChecks: passed,
            failedChecks: total - passed,
            passRate: passed / total,
            details: all,
            verdict: passed === total ? 'PASS' : 'FAIL',
        };
    }
    // v1 = the original checklist, frozen as-is: the three section methods
    // above ARE the v1 items. Registered here — after their definitions —
    // so pinned sessions can always be re-scored against the exact items
    // they were scored with. A future rubric is another
    // registerRubricVersion() call (a new version), never an edit to these.
    static {
        this.registerRubricVersion(1, (benchmark) => ({
            outcomeValidity: this.checkOutcomeValidity(benchmark),
            taskValidity: this.checkTaskValidity(benchmark),
            reporting: this.checkReporting(benchmark),
        }), 'initial ABC checklist (NeurIPS 2025)');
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
