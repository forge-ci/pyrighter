/*
 * pyrighter.test.ts
 * Tests for pyrighter's own rules (analyzer/pyrighterChecker.ts), dot-dir discovery (#9),
 * auto-strict workflow DSL (#7, #9), baseline ergonomics (#13), and thread defaults.
 *
 * Every sample marks each line that must be reported with `# E: <rule>[, <rule>...]`, so the expected
 * diagnostics are read from the sample itself and the two can never drift apart.
 */

import * as fs from 'fs';
import * as path from 'path';

import { AnalyzerService } from '../analyzer/service';
import { baselineFilePath } from '../baseline';
import { CommandLineOptions } from '../common/commandLineOptions';
import { BasedConfigOptions, ConfigOptions, DiagnosticRuleSet, matchFileSpecs } from '../common/configOptions';
import { NullConsole } from '../common/console';
import { DiagnosticRule } from '../common/diagnosticRules';
import { normalizeSlashes } from '../common/pathUtils';
import { RealTempFile } from '../common/realFileSystem';
import { createServiceProvider } from '../common/serviceProviderExtensions';
import { Uri } from '../common/uri/uri';
import {
    DEFAULT_MAX_THREADS,
    resolveAutoThreadCount,
    resolveThreadCount,
    shouldUseSingleThreaded,
} from '../pyrighterThreads';
import { TestAccessHost } from './harness/testAccessHost';
import { TestFileSystem } from './harness/vfs/filesystem';
import { typeAnalyzeSampleFiles, validateResultsButBased } from './testUtils';

const pyrighterRules: DiagnosticRule[] = [
    DiagnosticRule.reportSysPathMutation,
    DiagnosticRule.reportDictRecord,
    DiagnosticRule.reportTupleRecord,
    DiagnosticRule.reportStringlyTyped,
    DiagnosticRule.reportStringlyTypedField,
    DiagnosticRule.reportEnumValueLeakage,
    DiagnosticRule.reportStringLiteralUnion,
    DiagnosticRule.reportStrEnum,
    DiagnosticRule.reportUntypedDictAccess,
    DiagnosticRule.reportDataclassErasure,
    DiagnosticRule.reportUntypedDeserializer,
    DiagnosticRule.reportEdgeBagReturn,
    DiagnosticRule.reportTypeIgnoreComment,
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

function analyzeWithRules(sample: string, rules: DiagnosticRule[], extraSamples: string[] = []) {
    const configOptions = new ConfigOptions(Uri.empty());
    configOptions.diagnosticRuleSet.enableTypeIgnoreComments = false;
    for (const rule of rules) {
        (configOptions.diagnosticRuleSet as any)[rule] = 'error';
    }
    const results = typeAnalyzeSampleFiles([sample, ...extraSamples], configOptions);
    return [results[0]];
}

function createVfsService(files: Record<string, string>, rootPath = '/proj') {
    const normalizedFiles: Record<string, string> = {};
    for (const [k, v] of Object.entries(files)) {
        normalizedFiles[normalizeSlashes(k)] = v;
    }
    const vfs = new TestFileSystem(/* ignoreCase */ true, {
        cwd: normalizeSlashes('/'),
        files: normalizedFiles,
    });
    const cons = new NullConsole();
    const tempFile = new RealTempFile();
    const sp = createServiceProvider(vfs, cons, tempFile);
    const host = new TestAccessHost();
    const root = Uri.file(normalizeSlashes(rootPath), sp);
    const service = new AnalyzerService('test', sp, {
        console: cons,
        hostFactory: () => host,
        shouldRunAnalysis: () => false,
    });
    return { vfs, sp, host, root, service, tempFile };
}

test('reportSysPathMutation', () => {
    const sample = 'pyrighter_sys_path.py';
    validateResultsButBased(analyzeWithRules(sample, [DiagnosticRule.reportSysPathMutation]), {
        errors: expectedFromMarkers(sample),
    });
});

test('reportDictRecord and reportTupleRecord (PY-002 reconciled)', () => {
    const sample = 'pyrighter_records.py';
    validateResultsButBased(
        analyzeWithRules(sample, [DiagnosticRule.reportDictRecord, DiagnosticRule.reportTupleRecord]),
        { errors: expectedFromMarkers(sample) }
    );
});

test('Slice A: stringly-typed closed sets, fields, Enum .value/.name, Literal unions, StrEnum', () => {
    const sliceARules = [
        DiagnosticRule.reportStringlyTyped,
        DiagnosticRule.reportStringlyTypedField,
        DiagnosticRule.reportEnumValueLeakage,
        DiagnosticRule.reportStringLiteralUnion,
        DiagnosticRule.reportStrEnum,
    ];
    validateResultsButBased(
        analyzeWithRules('pyrighter_stringly_typed.py', sliceARules, ['pyrighter_stringly_models.py']),
        { errors: expectedFromMarkers('pyrighter_stringly_typed.py') }
    );
    validateResultsButBased(analyzeWithRules('pyrighter_stringly_ok.py', sliceARules), { errors: [] });
});

test('Slice B: core-logic dict bags, untyped dict access, and dataclasses.asdict() erasure', () => {
    const sliceBRules = [
        DiagnosticRule.reportDictRecord,
        DiagnosticRule.reportUntypedDictAccess,
        DiagnosticRule.reportDataclassErasure,
    ];
    validateResultsButBased(analyzeWithRules('pyrighter_dict_bags.py', sliceBRules), {
        errors: expectedFromMarkers('pyrighter_dict_bags.py'),
    });
    validateResultsButBased(analyzeWithRules('pyrighter_dict_bags_ok.py', sliceBRules), { errors: [] });
});

test('Slice C: eager edge parsing (deserializers, edge bag returns, # type: ignore, scoped reportAny)', () => {
    const sliceCRules = [
        DiagnosticRule.reportUntypedDeserializer,
        DiagnosticRule.reportEdgeBagReturn,
        DiagnosticRule.reportTypeIgnoreComment,
        DiagnosticRule.reportDictRecord,
    ];
    validateResultsButBased(analyzeWithRules('pyrighter_edge_parsing.py', sliceCRules), {
        errors: expectedFromMarkers('pyrighter_edge_parsing.py'),
    });
    // Zero false positives even with reportAny=error enabled!
    validateResultsButBased(
        analyzeWithRules('pyrighter_edge_parsing_ok.py', [...sliceCRules, DiagnosticRule.reportAny]),
        { errors: [] }
    );
});

test('pyrighter rules are off in every upstream mode', () => {
    for (const mode of ['off', 'basic', 'standard', 'strict', 'recommended', 'all'] as const) {
        const ruleSet = ConfigOptions.getDiagnosticRuleSet(mode);
        for (const rule of pyrighterRules) {
            expect([mode, (ruleSet as any)[rule]]).toEqual([mode, 'none']);
        }
    }
});

test('pyrighter mode is the default and sets every pyrighter & proof rule to error', () => {
    const proofRules = [
        DiagnosticRule.reportMatchNotExhaustive,
        DiagnosticRule.reportUnnecessaryComparison,
        DiagnosticRule.reportUnnecessaryContains,
        DiagnosticRule.reportAny,
        DiagnosticRule.reportExplicitAny,
        DiagnosticRule.reportIgnoreCommentWithoutRule,
        DiagnosticRule.reportUnnecessaryTypeIgnoreComment,
        DiagnosticRule.reportUnnecessaryCast,
    ];
    for (const ruleSet of [
        BasedConfigOptions.getDiagnosticRuleSet(),
        ConfigOptions.getDiagnosticRuleSet('pyrighter'),
    ]) {
        for (const rule of [...pyrighterRules, ...proofRules]) {
            expect([rule, (ruleSet as any)[rule]]).toEqual([rule, 'error']);
        }
    }
});

test('Slice D: dot-dir include & CLI paths work with defaultExcludes while keeping nested dot-dirs excluded', () => {
    const { sp, root, service, tempFile } = createVfsService({
        '/proj/src/app.py': 'x: int = 1\n',
        '/proj/.github/scripts/ci_plan.py': 'x: int = 1\n',
        '/proj/.github/scripts/sub/helper.py': 'x: int = 1\n',
        '/proj/.github/scripts/.venv/lib.py': 'x: int = 1\n',
        '/proj/.github/scripts/.hidden.py': 'x: int = 1\n',
        '/proj/.claude/hooks/guard.py': 'x: int = 1\n',
        '/proj/.venv/site.py': 'x: int = 1\n',
        '/proj/.git/hook.py': 'x: int = 1\n',
        '/proj/pyproject.toml': `[tool.pyrighter]\ninclude = ["src", ".github/scripts", ".claude/hooks"]\n`,
    });
    try {
        service.setOptions(new CommandLineOptions(root, false));
        const tracked = service
            .test_getFileNamesFromFileSpecs()
            .map((u) => u.getPath().replace(/\\/g, '/'))
            .sort();
        expect(tracked).toEqual([
            '/proj/.claude/hooks/guard.py',
            '/proj/.github/scripts/ci_plan.py',
            '/proj/.github/scripts/sub/helper.py',
            '/proj/src/app.py',
        ]);
        const cfg = service.getConfigOptions();
        expect(matchFileSpecs(cfg, Uri.file(normalizeSlashes('/proj/.github/scripts/ci_plan.py'), sp))).toBe(true);
        expect(matchFileSpecs(cfg, Uri.file(normalizeSlashes('/proj/.github/scripts/.hidden.py'), sp))).toBe(false);
        expect(matchFileSpecs(cfg, Uri.file(normalizeSlashes('/proj/.github/scripts/.venv/lib.py'), sp))).toBe(false);
    } finally {
        service.dispose();
        tempFile.dispose();
    }
});

test('Slice D: explicit user exclude overrides included dot-dir and useDefaultExcludes JSON option works', () => {
    const { sp, host, root, service, tempFile } = createVfsService({
        '/proj/.github/scripts/ci_plan.py': 'x: int = 1\n',
        '/proj/.github/scripts/legacy.py': 'x: int = 1\n',
        '/proj/pyproject.toml': `[tool.pyrighter]\ninclude = [".github/scripts"]\nexclude = [".github/scripts/legacy.py"]\n`,
    });
    try {
        service.setOptions(new CommandLineOptions(root, false));
        const tracked = service
            .test_getFileNamesFromFileSpecs()
            .map((u) => u.getPath().replace(/\\/g, '/'))
            .sort();
        expect(tracked).toEqual(['/proj/.github/scripts/ci_plan.py']);

        const cfg = new ConfigOptions(root);
        const errors: string[] = [];
        const errSp = createServiceProvider(
            new TestFileSystem(/* ignoreCase */ true, { cwd: normalizeSlashes('/'), files: {} }),
            {
                error: (m: string) => errors.push(m),
                warn: () => {},
                info: () => {},
                log: () => {},
            },
            tempFile
        );
        cfg.initializeFromJson({ useDefaultExcludes: false }, root, errSp, host);
        expect(errors).toEqual([]);
        expect(cfg.useDefaultExcludes).toBe(false);
        expect(sp).toBeDefined();
    } finally {
        service.dispose();
        tempFile.dispose();
    }
});

test('Slice D: workflow DSL & CI plan files auto-elevate to strict unless opted out; non-CI plan files stay basic', () => {
    const enumSnippet = `from enum import Enum

class Mode(Enum):
    A = 1
    B = 2

def handle(m: Mode) -> int:
    match m:
        case Mode.A:
            return 1
`;
    const { root, service, tempFile } = createVfsService({
        '/proj/pyrightconfig.json': JSON.stringify({ typeCheckingMode: 'basic' }),
        '/proj/ci/ci_plan.py': enumSnippet,
        '/proj/ci/opted_out_plan.py': `# pyright: basic\n${enumSnippet}`,
        '/proj/src/billing_plan.py': enumSnippet,
    });
    try {
        service.setOptions(new CommandLineOptions(root, false));
        const program = service.test_program;
        program.setTrackedFiles(service.test_getFileNamesFromFileSpecs());
        while (program.analyze()) {
            // drain analysis
        }
        const diags = program.getDiagnostics(service.getConfigOptions());
        const rulesFor = (suffix: string) =>
            diags
                .find((f) => f.fileUri.getPath().replace(/\\/g, '/').endsWith(suffix))
                ?.diagnostics.map((d) => d.getRule()) ?? [];
        expect(rulesFor('/ci/ci_plan.py')).toContain(DiagnosticRule.reportMatchNotExhaustive);
        expect(rulesFor('/ci/opted_out_plan.py')).not.toContain(DiagnosticRule.reportMatchNotExhaustive);
        expect(rulesFor('/src/billing_plan.py')).not.toContain(DiagnosticRule.reportMatchNotExhaustive);
    } finally {
        service.dispose();
        tempFile.dispose();
    }
});

test('Slice E: composable pyrighterRules under [tool.pyrighter] + typeCheckingMode=basic and # pyright: strict', () => {
    const snippet = `x = 1\n`;
    const { sp, root, service, tempFile } = createVfsService({
        '/proj/pyproject.toml': `[tool.pyrighter]\ntypeCheckingMode = "basic"\ninclude = ["src"]\n`,
        '/proj/src/a.py': snippet,
        '/proj/src/b.py': `# pyright: strict\n${snippet}`,
        '/proj/src/c.py': `# pyright: basic\n${snippet}`,
        '/proj/src/d.py': `# pyright: reportDictRecord=none\n${snippet}`,
    });
    try {
        service.setOptions(new CommandLineOptions(root, false));
        const cfg = service.getConfigOptions();
        expect(cfg.diagnosticRuleSet.reportDictRecord).toBe('error');
        expect(cfg.diagnosticRuleSet.reportStringlyTyped).toBe('error');
        expect(cfg.diagnosticRuleSet.reportStrEnum).toBe('error');
        expect(cfg.diagnosticRuleSet.reportUntypedDeserializer).toBe('error');
        expect(cfg.diagnosticRuleSet.reportAny).toBe('none'); // basic mode stays basic!

        const program = service.test_program;
        program.setTrackedFiles(service.test_getFileNamesFromFileSpecs());
        while (program.analyze()) {
            // drain analysis
        }
        const ruleSetFor = (p: string): DiagnosticRuleSet =>
            Reflect.get(program.getSourceFile(Uri.file(normalizeSlashes(p), sp))!, '_diagnosticRuleSet');
        for (const p of ['/proj/src/a.py', '/proj/src/b.py', '/proj/src/c.py']) {
            expect(ruleSetFor(p).reportDictRecord).toBe('error');
            expect(ruleSetFor(p).reportStringlyTyped).toBe('error');
            expect(ruleSetFor(p).reportStrEnum).toBe('error');
        }
        // # pyright: strict enables strict rules while keeping pyrighter rules
        expect(ruleSetFor('/proj/src/b.py').reportMatchNotExhaustive).toBe('error');
        // Explicit per-rule file override still wins
        expect(ruleSetFor('/proj/src/d.py').reportDictRecord).toBe('none');
        expect(ruleSetFor('/proj/src/d.py').reportStrEnum).toBe('error');
    } finally {
        service.dispose();
        tempFile.dispose();
    }
});

test('Slice E: baselineFilePath prefers .pyrighter/baseline.json and falls back to .basedpyright/baseline.json', () => {
    const tempFile = new RealTempFile();
    try {
        const fsEmpty = new TestFileSystem(/* ignoreCase */ true, {
            cwd: normalizeSlashes('/'),
            files: { [normalizeSlashes('/proj/a.py')]: '' },
        });
        const sp = createServiceProvider(fsEmpty, new NullConsole(), tempFile);
        const root = Uri.file(normalizeSlashes('/proj'), sp);
        const cfg = new ConfigOptions(root);
        expect(baselineFilePath(cfg, fsEmpty).getPath().replace(/\\/g, '/')).toBe('/proj/.pyrighter/baseline.json');

        const fsLegacy = new TestFileSystem(/* ignoreCase */ true, {
            cwd: normalizeSlashes('/'),
            files: { [normalizeSlashes('/proj/.basedpyright/baseline.json')]: '{"files": {}}' },
        });
        expect(baselineFilePath(cfg, fsLegacy).getPath().replace(/\\/g, '/')).toBe('/proj/.basedpyright/baseline.json');

        const fsBoth = new TestFileSystem(/* ignoreCase */ true, {
            cwd: normalizeSlashes('/'),
            files: {
                [normalizeSlashes('/proj/.basedpyright/baseline.json')]: '{"files": {}}',
                [normalizeSlashes('/proj/.pyrighter/baseline.json')]: '{"files": {}}',
            },
        });
        expect(baselineFilePath(cfg, fsBoth).getPath().replace(/\\/g, '/')).toBe('/proj/.pyrighter/baseline.json');
    } finally {
        tempFile.dispose();
    }
});

test('Core-logic anti-hazard rules skip test files by default unless checkTests=true; workflow test files stay basic', () => {
    const { service, sp, root, tempFile } = createVfsService({
        '/proj/pyproject.toml': '[tool.pyrighter]\ntypeCheckingMode = "basic"\n',
        '/proj/json.py': 'def loads(s: str) -> dict[str, str]:\n    return {}\n',
        '/proj/ci/workflow_dsl.py': 'def make_job(name: str) -> str:\n    return name\n',
        '/proj/tests/test_workflow_dsl.py':
            'import json\nfrom ci import workflow_dsl\n' +
            'def test_fixture(raw):\n' +
            '    data = json.loads(raw)\n' +
            '    assert data["status"] == "ok"\n' +
            '    assert workflow_dsl.make_job("x") == "x"\n',
        '/proj/app.py': 'from dataclasses import dataclass\n@dataclass(frozen=True)\nclass Note:\n    reason: str\n',
    });
    try {
        const cmd = new CommandLineOptions(root, /* fromLanguageServer */ false);
        service.setOptions(cmd);
        const program = service.test_program;
        program.setTrackedFiles(service.test_getFileNamesFromFileSpecs());
        while (program.analyze()) {
            // drain analysis
        }
        const testSf = program.getSourceFile(Uri.file(normalizeSlashes('/proj/tests/test_workflow_dsl.py'), sp));
        expect(testSf).toBeDefined();
        expect((Reflect.get(testSf!, '_diagnosticRuleSet') as DiagnosticRuleSet).reportUnknownParameterType).toBe(
            'none'
        );

        const diags = program.getDiagnostics(program.configOptions);
        const testRules = diags
            .filter((d) => d.fileUri.getPath().replace(/\\/g, '/').endsWith('test_workflow_dsl.py'))
            .flatMap((d) => d.diagnostics)
            .map((d) => d.getRule());
        expect(testRules).toEqual([]);
        const appRules = diags
            .filter((d) => d.fileUri.getPath().replace(/\\/g, '/').endsWith('app.py'))
            .flatMap((d) => d.diagnostics)
            .map((d) => d.getRule());
        expect(appRules).not.toContain(DiagnosticRule.reportStringlyTypedField);
    } finally {
        service.dispose();
        tempFile.dispose();
    }

    const checked = createVfsService({
        '/proj/pyproject.toml': '[tool.pyrighter]\ntypeCheckingMode = "basic"\ncheckTests = true\n',
        '/proj/json.py': 'def loads(s: str) -> dict[str, str]:\n    return {}\n',
        '/proj/tests/test_sample.py':
            'import json\ndef test_f(raw: str) -> None:\n    data = json.loads(raw)\n    assert data["status"] == "ok"\n',
    });
    try {
        checked.service.setOptions(new CommandLineOptions(checked.root, /* fromLanguageServer */ false));
        const checkedProg = checked.service.test_program;
        checkedProg.setTrackedFiles(checked.service.test_getFileNamesFromFileSpecs());
        while (checkedProg.analyze()) {
            // drain analysis
        }
        const diags = checkedProg.getDiagnostics(checkedProg.configOptions);
        const checkedRules = new Set(
            diags
                .filter((d) => d.fileUri.getPath().replace(/\\/g, '/').endsWith('test_sample.py'))
                .flatMap((d) => d.diagnostics)
                .map((d) => d.getRule())
        );
        expect(checkedRules.has(DiagnosticRule.reportUntypedDeserializer)).toBe(true);
        expect(checkedRules.has(DiagnosticRule.reportUntypedDictAccess)).toBe(true);
    } finally {
        checked.service.dispose();
        checked.tempFile.dispose();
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
