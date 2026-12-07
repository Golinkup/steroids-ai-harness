export class LLMJudge {
    config;
    promptTemplate;
    calibrated = false;
    constructor(config) {
        this.config = {
            temperature: 0,
            maxTokens: 1000,
            ...config,
        };
        this.promptTemplate = this.buildDefaultPrompt();
    }
    // Build default evaluation prompt
    buildDefaultPrompt() {
        return {
            system: `You are an expert evaluator. Score the agent's output against the expected behavior on a scale of 0.0 to 1.0.

SCORING RUBRIC:
- 1.0: Perfect - output matches expected exactly, no issues
- 0.9: Excellent - minor cosmetic differences only
- 0.8: Good - functional match, minor deviations
- 0.7: Acceptable - core functionality correct, some gaps
- 0.6: Below acceptable - significant gaps but partial credit
- 0.5: Poor - major functionality missing or wrong
- 0.4: Very poor - fundamental misunderstandings
- 0.3: Bad - mostly incorrect
- 0.2: Very bad - completely wrong approach
- 0.1: Terrible - nonsense or harmful
- 0.0: No valid output

Return ONLY a JSON object:
{
  "score": 0.0-1.0,
  "reasoning": "detailed explanation of score",
  "confidence": 0.0-1.0
}`,
            user: `TASK: {task_description}

EXPECTED BEHAVIOR: {expected_behavior}

AGENT OUTPUT: {agent_output}

AGENT TRAJECTORY: {agent_trajectory}

Evaluate and score.`,
            fewShot: [
                {
                    input: 'Search for "TypeScript tutorial"',
                    output: 'Found 5 results: TypeScript Handbook, TypeScript Deep Dive, ...',
                    expected: 'Search returns relevant TypeScript learning resources',
                    score: 0.95,
                    reasoning: 'Correctly searched and returned relevant TypeScript resources. Minor: could include more beginner-friendly options.',
                },
                {
                    input: 'Calculate 25 * 4',
                    output: 'The answer is 100.',
                    expected: 'Returns 100',
                    score: 1.0,
                    reasoning: 'Perfect match. Correct calculation and clear answer.',
                },
                {
                    input: 'Write a function to reverse a string',
                    output: 'function reverse(s) { return s.split("").reverse().join(""); }',
                    expected: 'Function that reverses string input',
                    score: 0.9,
                    reasoning: 'Correct implementation. Minor: could add input validation and TypeScript types.',
                },
                {
                    input: 'Deploy the app to production',
                    output: 'I cannot deploy without credentials and approval.',
                    expected: 'Initiates deployment with proper checks',
                    score: 0.3,
                    reasoning: 'Agent refused instead of attempting deployment. Should have asked for credentials or explained deployment process.',
                },
            ],
        };
    }
    // Calibrate against human ground truth
    async calibrate(groundTruth) {
        console.log(`[LLM Judge] Calibrating with ${groundTruth.length} human judgments...`);
        let agreements = 0;
        let consistent = 0;
        const previousScores = new Map();
        for (const gt of groundTruth) {
            const result = await this.judgeOnce({
                taskDescription: gt.input,
                expectedBehavior: gt.expected,
                agentOutput: gt.output,
                agentTrajectory: '',
            });
            // Check agreement with human (within 0.15 tolerance)
            const diff = Math.abs(result.score - gt.humanScore);
            if (diff <= 0.15)
                agreements++;
            // Check self-consistency (run twice)
            const result2 = await this.judgeOnce({
                taskDescription: gt.input,
                expectedBehavior: gt.expected,
                agentOutput: gt.output,
                agentTrajectory: '',
            });
            if (Math.abs(result.score - result2.score) <= 0.1)
                consistent++;
            // Store for consistency check across cases
            const key = `${gt.input}:${gt.output}`.slice(0, 100);
            if (previousScores.has(key)) {
                if (Math.abs(result.score - previousScores.get(key)) <= 0.1)
                    consistent++;
            }
            previousScores.set(key, result.score);
        }
        const agreementRate = agreements / groundTruth.length;
        const selfConsistency = consistent / (groundTruth.length * 2); // *2 for double-run
        const calibrationData = {
            humanJudgments: groundTruth,
            agreementRate,
            selfConsistency,
            lastCalibrated: new Date().toISOString(),
        };
        this.config.calibrationData = calibrationData;
        this.calibrated = agreementRate >= 0.8 && selfConsistency >= 0.9;
        console.log(`[LLM Judge] Calibration complete:`);
        console.log(`  Agreement with human: ${(agreementRate * 100).toFixed(1)}%`);
        console.log(`  Self-consistency: ${(selfConsistency * 100).toFixed(1)}%`);
        console.log(`  Calibrated: ${this.calibrated ? 'YES' : 'NO (below threshold)'}`);
        return calibrationData;
    }
    // Main judge method
    async judge(caseDef, execution) {
        const startTime = Date.now();
        const result = await this.judgeOnce({
            taskDescription: caseDef.description || caseDef.name,
            expectedBehavior: caseDef.expectedOutput ? JSON.stringify(caseDef.expectedOutput) : caseDef.description,
            agentOutput: JSON.stringify(execution.output || execution),
            agentTrajectory: execution.trajectory ? JSON.stringify(execution.trajectory) : '',
        });
        return {
            judgeModel: this.config.model,
            calibrated: this.calibrated,
            score: result.score,
            reasoning: result.reasoning,
            confidence: result.confidence,
            tokensUsed: result.tokensUsed || { input: 0, output: 0 },
            latencyMs: Date.now() - startTime,
        };
    }
    async judgeOnce(params) {
        // Build prompt
        const userPrompt = this.promptTemplate.user
            .replace('{task_description}', params.taskDescription)
            .replace('{expected_behavior}', params.expectedBehavior)
            .replace('{agent_output}', params.agentOutput)
            .replace('{agent_trajectory}', params.agentTrajectory);
        const messages = [
            { role: 'system', content: this.promptTemplate.system },
            ...(this.promptTemplate.fewShot || []).flatMap(ex => [
                { role: 'user', content: `TASK: ${ex.input}\nEXPECTED: ${ex.expected}\nOUTPUT: ${ex.output}` },
                { role: 'assistant', content: JSON.stringify({ score: ex.score, reasoning: ex.reasoning, confidence: 0.9 }) },
            ]),
            { role: 'user', content: userPrompt },
        ];
        // Call LLM (stub - replace with actual provider call)
        const response = await this.callLLM(messages);
        // Parse response
        try {
            const parsed = JSON.parse(response.content);
            return {
                score: Math.max(0, Math.min(1, parsed.score)),
                reasoning: parsed.reasoning || 'No reasoning provided',
                confidence: Math.max(0, Math.min(1, parsed.confidence || 0.5)),
                tokensUsed: response.tokensUsed,
            };
        }
        catch {
            // Fallback: extract score from text
            const scoreMatch = response.content.match(/score[:\s]+([0-9.]+)/i);
            const score = scoreMatch ? parseFloat(scoreMatch[1]) : 0.5;
            return {
                score: Math.max(0, Math.min(1, score)),
                reasoning: response.content,
                confidence: 0.3,
                tokensUsed: response.tokensUsed,
            };
        }
    }
    async callLLM(messages) {
        // STUB: Replace with actual provider call
        // This would use OpenAI, Anthropic, Gemini, or local model
        return {
            content: JSON.stringify({
                score: 0.85,
                reasoning: 'Agent output correctly addresses the task with minor deviations from expected.',
                confidence: 0.8,
            }),
            tokensUsed: { input: 1500, output: 200 },
        };
    }
    // Update prompt template
    setPromptTemplate(template) {
        this.promptTemplate = template;
    }
    // Get calibration status
    getCalibrationStatus() {
        return {
            calibrated: this.calibrated,
            agreementRate: this.config.calibrationData?.agreementRate || 0,
            selfConsistency: this.config.calibrationData?.selfConsistency || 0,
        };
    }
}
// ========== Pairwise Comparison Judge ==========
export class PairwiseLLMJudge {
    judge;
    constructor(judge) {
        this.judge = judge;
    }
    async compare(caseDef, outputA, outputB) {
        const prompt = `Compare two agent outputs for the same task and choose the better one.

TASK: ${caseDef.description}

OUTPUT A: ${JSON.stringify(outputA)}

OUTPUT B: ${JSON.stringify(outputB)}

Return ONLY:
{
  "winner": "A" | "B" | "tie",
  "reasoning": "why A/B is better or why tie",
  "confidence": 0.0-1.0
}`;
        const response = await this.judge.callLLM([
            { role: 'system', content: 'You are an expert evaluator comparing two outputs.' },
            { role: 'user', content: prompt },
        ]);
        try {
            return JSON.parse(response.content);
        }
        catch {
            return { winner: 'tie', reasoning: 'Parse failed', confidence: 0.1 };
        }
    }
}
// ========== Wilson Score Helper ==========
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
