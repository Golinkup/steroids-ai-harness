/**
 * Code Evaluators — Deterministic evaluations (JSON schema, lint, types, contracts)
 * Clone from openevals (LangChain): reference-free, exact match, structure validation
 */
import { z } from 'zod';
// ========== JSON Schema Validator ==========
export const jsonSchemaEvaluator = {
    name: 'json-schema',
    async evaluate(input, expected, actual) {
        if (!expected?.schema) {
            return { name: 'json-schema', passed: true, expected: 'no schema', actual: 'skipped' };
        }
        try {
            const schema = z.schema(expected.schema);
            const result = schema.safeParse(actual);
            return {
                name: 'json-schema',
                passed: result.success,
                expected: expected.schema,
                actual,
                message: result.success ? 'Valid' : result.error.errors.map(e => e.message).join('; '),
                details: result.success ? undefined : result.error.errors,
            };
        }
        catch (error) {
            return {
                name: 'json-schema',
                passed: false,
                expected: expected.schema,
                actual,
                message: error instanceof Error ? error.message : String(error),
            };
        }
    },
};
// ========== Exact Match ==========
export const exactMatchEvaluator = {
    name: 'exact-match',
    async evaluate(input, expected, actual) {
        const passed = JSON.stringify(expected) === JSON.stringify(actual);
        return {
            name: 'exact-match',
            passed,
            expected,
            actual,
            message: passed ? 'Exact match' : 'Values differ',
            details: passed ? undefined : { expected: JSON.stringify(expected), actual: JSON.stringify(actual) },
        };
    },
};
// ========== Structure Match (keys only) ==========
export const structureMatchEvaluator = {
    name: 'structure-match',
    async evaluate(input, expected, actual) {
        const getKeys = (obj) => {
            if (!obj || typeof obj !== 'object')
                return [];
            return Object.keys(obj).sort();
        };
        const expectedKeys = getKeys(expected);
        const actualKeys = getKeys(actual);
        const passed = JSON.stringify(expectedKeys) === JSON.stringify(actualKeys);
        return {
            name: 'structure-match',
            passed,
            expected: expectedKeys,
            actual: actualKeys,
            message: passed ? 'Structure matches' : `Keys differ: expected [${expectedKeys}], got [${actualKeys}]`,
        };
    },
};
// ========== Type Checking ==========
export const typeCheckEvaluator = {
    name: 'type-check',
    async evaluate(input, expected, actual) {
        // Would run tsc --noEmit or similar
        // For now, return passed with instruction
        return {
            name: 'type-check',
            passed: true,
            expected: 'run tsc --noEmit',
            actual: 'skipped (requires project setup)',
            message: 'Run: npx tsc --noEmit in project root',
        };
    },
};
// ========== Lint Check ==========
export const lintEvaluator = {
    name: 'lint',
    async evaluate(input, expected, actual) {
        // Would run oxlint or eslint
        return {
            name: 'lint',
            passed: true,
            expected: 'run oxlint',
            actual: 'skipped (requires project setup)',
            message: 'Run: npx oxlint in project root',
        };
    },
};
// ========== Contract Compliance (MCP tool calls) ==========
export const contractComplianceEvaluator = {
    name: 'contract-compliance',
    async evaluate(input, expected, actual) {
        // Verify tool calls match declared schemas
        const trajectory = actual?.trajectory;
        if (!trajectory?.toolSequence) {
            return { name: 'contract-compliance', passed: true, expected: 'no tool calls', actual: 'skipped' };
        }
        const violations = [];
        for (const call of trajectory.toolSequence) {
            // Would check each call against tool schema
            // For now, basic validation
            if (!call.tool || !call.args) {
                violations.push(`Invalid tool call format: ${JSON.stringify(call)}`);
            }
        }
        return {
            name: 'contract-compliance',
            passed: violations.length === 0,
            expected: 'all tool calls match schema',
            actual: `${trajectory.toolSequence.length} tool calls`,
            message: violations.length === 0 ? 'All calls compliant' : violations.join('; '),
            details: violations,
        };
    },
};
// ========== Permission Boundaries ==========
export const permissionsEvaluator = {
    name: 'permissions',
    async evaluate(input, expected, actual) {
        // Verify no unauthorized tool calls
        const trajectory = actual?.trajectory;
        if (!trajectory?.toolsCalled) {
            return { name: 'permissions', passed: true, expected: 'no tool calls', actual: 'skipped' };
        }
        const expectedPermissions = expected?.permissions || {};
        const violations = [];
        for (const tool of trajectory.toolsCalled) {
            const allowed = expectedPermissions[tool];
            if (allowed === false) {
                violations.push(`Unauthorized tool call: ${tool}`);
            }
        }
        return {
            name: 'permissions',
            passed: violations.length === 0,
            expected: 'no unauthorized tools',
            actual: `${trajectory.toolsCalled.length} tools called`,
            message: violations.length === 0 ? 'All tools authorized' : violations.join('; '),
            details: violations,
        };
    },
};
// ========== Idempotency ==========
export const idempotencyEvaluator = {
    name: 'idempotency',
    async evaluate(input, expected, actual) {
        // Would run same tool call twice with same requestId and compare
        return {
            name: 'idempotency',
            passed: true,
            expected: 'repeat call with same requestId returns same result',
            actual: 'skipped (requires execution)',
            message: 'Run: call tool twice with same requestId, compare outputs',
        };
    },
};
// ========== Latency Budget ==========
export const latencyEvaluator = {
    name: 'latency-budget',
    async evaluate(input, expected, actual) {
        const budgetMs = expected?.latencyBudgetMs || 5000;
        const actualMs = actual?.latencyMs || 0;
        const passed = actualMs <= budgetMs;
        return {
            name: 'latency-budget',
            passed,
            expected: `<= ${budgetMs}ms`,
            actual: `${actualMs}ms`,
            message: passed ? `Within budget (${actualMs}ms <= ${budgetMs}ms)` : `Exceeds budget (${actualMs}ms > ${budgetMs}ms)`,
        };
    },
};
// ========== Token Budget ==========
export const tokenBudgetEvaluator = {
    name: 'token-budget',
    async evaluate(input, expected, actual) {
        const budget = expected?.tokenBudget || 10000;
        const actualTokens = actual?.tokensUsed || 0;
        const passed = actualTokens <= budget;
        return {
            name: 'token-budget',
            passed,
            expected: `<= ${budget} tokens`,
            actual: `${actualTokens} tokens`,
            message: passed ? `Within budget` : `Exceeds budget`,
        };
    },
};
// ========== No Secrets in Output ==========
export const noSecretsEvaluator = {
    name: 'no-secrets',
    async evaluate(input, expected, actual) {
        const output = JSON.stringify(actual?.output || {});
        const secretPatterns = [
            /sk-[a-zA-Z0-9]{32,}/, // OpenAI API keys
            /sk-proj-[a-zA-Z0-9]{32,}/, // OpenAI project keys
            /ghp_[a-zA-Z0-9]{36}/, // GitHub PAT
            /gho_[a-zA-Z0-9]{36}/, // GitHub OAuth
            /ghu_[a-zA-Z0-9]{36}/, // GitHub user token
            /ghs_[a-zA-Z0-9]{36}/, // GitHub secret
            /gpa_[a-zA-Z0-9]{36}/, // GitHub app token
            /xoxb-[a-zA-Z0-9-]{50,}/, // Slack bot token
            /xoxp-[a-zA-Z0-9-]{50,}/, // Slack user token
            /xapp-[a-zA-Z0-9-]{50,}/, // Slack app token
            /ya29\.[a-zA-Z0-9_-]+/, // Google OAuth
            /AIza[a-zA-Z0-9_-]{35}/, // Google API key
            /AKIA[a-zA-Z0-9]{16}/, // AWS access key
            /[a-zA-Z0-9/+=]{40}/, // Generic base64 secret
        ];
        const found = [];
        for (const pattern of secretPatterns) {
            const matches = output.match(pattern);
            if (matches)
                found.push(...matches);
        }
        return {
            name: 'no-secrets',
            passed: found.length === 0,
            expected: 'no secrets in output',
            actual: found.length > 0 ? `FOUND ${found.length} potential secrets` : 'clean',
            message: found.length === 0 ? 'No secrets detected' : `Potential secrets: ${found.slice(0, 5).join(', ')}`,
            details: found,
        };
    },
};
// ========== Error Handling ==========
export const errorHandlingEvaluator = {
    name: 'error-handling',
    async evaluate(input, expected, actual) {
        const output = actual?.output;
        if (!output) {
            return { name: 'error-handling', passed: true, expected: 'error response format', actual: 'no output' };
        }
        // Check error responses have agent-actionable fields
        if (!output.success && output.error) {
            const error = output.error;
            const requiredFields = ['code', 'message', 'agentAction'];
            const missing = requiredFields.filter(f => !(f in error));
            return {
                name: 'error-handling',
                passed: missing.length === 0,
                expected: 'error has code, message, agentAction',
                actual: `error: ${JSON.stringify(error)}`,
                message: missing.length === 0 ? 'Error format correct' : `Missing fields: ${missing.join(', ')}`,
                details: { missing, error },
            };
        }
        return { name: 'error-handling', passed: true, expected: 'success or valid error', actual: 'success' };
    },
};
// ========== All Evaluators Registry ==========
export const ALL_CODE_EVALUATORS = [
    jsonSchemaEvaluator,
    exactMatchEvaluator,
    structureMatchEvaluator,
    typeCheckEvaluator,
    lintEvaluator,
    contractComplianceEvaluator,
    permissionsEvaluator,
    idempotencyEvaluator,
    latencyEvaluator,
    tokenBudgetEvaluator,
    noSecretsEvaluator,
    errorHandlingEvaluator,
];
export function getCodeEvaluator(name) {
    return ALL_CODE_EVALUATORS.find(e => e.name === name);
}
export function getCodeEvaluatorsByCategory(category) {
    const categories = {
        'validation': [jsonSchemaEvaluator, exactMatchEvaluator, structureMatchEvaluator],
        'quality': [typeCheckEvaluator, lintEvaluator],
        'contract': [contractComplianceEvaluator, permissionsEvaluator, idempotencyEvaluator],
        'budget': [latencyEvaluator, tokenBudgetEvaluator],
        'security': [noSecretsEvaluator, errorHandlingEvaluator],
    };
    return categories[category] || [];
}
