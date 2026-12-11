/*
 * pyrighter.test.ts
 * Tests for pyrighter's own rules (analyzer/pyrighterChecker.ts).
 *
 * Every sample marks each line that must be reported with `# E: <rule>[, <rule>...]`, so the expected
 * diagnostics are read from the sample itself and the two can never drift apart.
 */

import * as fs from 'fs';
import * as path from 'path';

import { BasedConfigOptions, ConfigOptions } from '../common/configOptions';
import { DiagnosticRule } from '../common/diagnosticRules';
import { Uri } from '../common/uri/uri';
import { typeAnalyzeSampleFiles, validateResultsButBased } from './testUtils';

type PyrighterRule =
    | DiagnosticRule.reportSysPathMutation
    | DiagnosticRule.reportDictRecord
    | DiagnosticRule.reportTupleRecord
    | DiagnosticRule.reportStringlyTyped;

const pyrighterRules: PyrighterRule[] = [
    DiagnosticRule.reportSysPathMutation,
    DiagnosticRule.reportDictRecord,
    DiagnosticRule.reportTupleRecord,
    DiagnosticRule.reportStringlyTyped,
];

function expectedFromMarkers(sample: string) {
    const lines = fs.readFileSync(path.join(__dirname, 'samples', sample), 'utf8').split(/\r?\n/);
    const expected: { code: DiagnosticRule; line: number }[] = [];
    lines.forEach((text, line) => {
        const marker = /# E: (.*)$/.exec(text);
        if (marker) {
            for (const rule of marker[1].split(',')) {
                expected.push({ code: rule.trim() as DiagnosticRule, line });
            }
        }
    });
    return expected;
}

function analyzeWithRules(sample: string, rules: PyrighterRule[]) {
    const configOptions = new ConfigOptions(Uri.empty());
    for (const rule of rules) {
        configOptions.diagnosticRuleSet[rule] = 'error';
    }
    return typeAnalyzeSampleFiles([sample], configOptions);
}

test('reportSysPathMutation', () => {
    const sample = 'pyrighter_sys_path.py';
    validateResultsButBased(analyzeWithRules(sample, [DiagnosticRule.reportSysPathMutation]), {
        errors: expectedFromMarkers(sample),
    });
});

test('reportDictRecord and reportTupleRecord (PY-002 port)', () => {
    const sample = 'pyrighter_records.py';
    validateResultsButBased(
        analyzeWithRules(sample, [DiagnosticRule.reportDictRecord, DiagnosticRule.reportTupleRecord]),
        { errors: expectedFromMarkers(sample) }
    );
});

test('reportStringlyTyped', () => {
    const sample = 'pyrighter_stringly_typed.py';
    validateResultsButBased(analyzeWithRules(sample, [DiagnosticRule.reportStringlyTyped]), {
        errors: expectedFromMarkers(sample),
    });
});

test('pyrighter rules are off in every upstream mode', () => {
    for (const mode of ['off', 'basic', 'standard', 'strict', 'recommended', 'all'] as const) {
        const ruleSet = ConfigOptions.getDiagnosticRuleSet(mode);
        for (const rule of pyrighterRules) {
            expect([mode, ruleSet[rule]]).toEqual([mode, 'none']);
        }
    }
});

test('pyrighter mode is the default and makes every pyrighter rule an error', () => {
    for (const ruleSet of [
        BasedConfigOptions.getDiagnosticRuleSet(),
        ConfigOptions.getDiagnosticRuleSet('pyrighter'),
    ]) {
        for (const rule of pyrighterRules) {
            expect(ruleSet[rule]).toBe('error');
        }
    }
});
