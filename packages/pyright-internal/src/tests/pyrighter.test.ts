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
import {
    DEFAULT_MAX_THREADS,
    resolveAutoThreadCount,
    resolveThreadCount,
    shouldUseSingleThreaded,
} from '../pyrighterThreads';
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

test('parallel --threads is enabled by default and capped at 8', () => {
    expect(resolveAutoThreadCount(1)).toBe(1);
    expect(resolveAutoThreadCount(2)).toBe(1);
    expect(resolveAutoThreadCount(3)).toBe(1);
    expect(resolveAutoThreadCount(4)).toBe(4);
    expect(resolveAutoThreadCount(8)).toBe(8);
    expect(resolveAutoThreadCount(32)).toBe(DEFAULT_MAX_THREADS);

    expect(resolveThreadCount({}, 16)).toEqual({ threadCount: DEFAULT_MAX_THREADS, explicit: false });
    expect(resolveThreadCount({}, 4)).toEqual({ threadCount: 4, explicit: false });
    expect(resolveThreadCount({}, 2)).toEqual({ threadCount: 1, explicit: false });
});

test('explicit --threads overrides are always respected', () => {
    expect(resolveThreadCount({ threads: 1 }, 16)).toEqual({ threadCount: 1, explicit: true });
    expect(resolveThreadCount({ threads: 4 }, 16)).toEqual({ threadCount: 4, explicit: true });
    expect(resolveThreadCount({ threads: 16 }, 32)).toEqual({ threadCount: 16, explicit: true });
    expect(resolveThreadCount({ threads: null }, 32)).toEqual({ threadCount: DEFAULT_MAX_THREADS, explicit: true });
});

test('incompatible flags automatically fall back to single-threaded when --threads is not explicitly set', () => {
    for (const flag of ['watch', 'stats', 'dependencies', 'verifytypes', 'createstub']) {
        expect(resolveThreadCount({ [flag]: true }, 16)).toEqual({ threadCount: 1, explicit: false });
    }
});

test('shouldUseSingleThreaded guards 0 files and small default runs', () => {
    expect(shouldUseSingleThreaded(0, 8, false)).toBe(true);
    expect(shouldUseSingleThreaded(0, 8, true)).toBe(true);
    expect(shouldUseSingleThreaded(1, 8, false)).toBe(true);
    expect(shouldUseSingleThreaded(3, 8, false)).toBe(true);
    expect(shouldUseSingleThreaded(4, 8, false)).toBe(false);
    expect(shouldUseSingleThreaded(2, 4, true)).toBe(false);
    expect(shouldUseSingleThreaded(10, 1, true)).toBe(true);
});
