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

import * as platformAvailability from '../analyzer/platformAvailability';
import { AnalyzerService } from '../analyzer/service';
import { baselineFilePath, BaselineHandler } from '../baseline';
import { CommandLineOptions } from '../common/commandLineOptions';
import {
    BasedConfigOptions,
    ConfigOptions,
    DiagnosticRuleSet,
    matchFileSpecs,
    PythonPlatform,
} from '../common/configOptions';
import { NullConsole } from '../common/console';
import { DiagnosticCategory } from '../common/diagnostic';
import { DiagnosticRule } from '../common/diagnosticRules';
import { normalizeSlashes } from '../common/pathUtils';
import { RealTempFile } from '../common/realFileSystem';
import { createServiceProvider } from '../common/serviceProviderExtensions';
import { Uri } from '../common/uri/uri';
import { UriEx } from '../common/uri/uriUtils';
import {
    DEFAULT_MAX_THREADS,
    isSmallProject,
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
    DiagnosticRule.reportArgparseNamespace,
    DiagnosticRule.reportDataclassErasure,
    DiagnosticRule.reportUntypedDeserializer,
    DiagnosticRule.reportEdgeBagReturn,
    DiagnosticRule.reportTypeIgnoreComment,
    DiagnosticRule.reportKeyboardInterruptHandling,
    DiagnosticRule.reportSubprocessEncoding,
    DiagnosticRule.reportOsSystemCall,
    DiagnosticRule.reportSpaceJoinCliArgs,
    DiagnosticRule.reportTestImportlibReload,
    DiagnosticRule.reportFileTooLong,
    DiagnosticRule.reportPlatformSpecificMember,
    DiagnosticRule.reportModuleAttributeReassignment,
    DiagnosticRule.reportUninitializedAugmentedAttribute,
    DiagnosticRule.reportReadOnlyOverride,
    DiagnosticRule.reportDynamicAttributeAccess,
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

function analyzeWithRules(sample: string, rules: DiagnosticRule[], extraSamples: string[] = [], root = Uri.empty()) {
    const configOptions = new ConfigOptions(root);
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

test('reportArgparseNamespace', () => {
    const sample = 'pyrighter_argparse.py';
    validateResultsButBased(analyzeWithRules(sample, [DiagnosticRule.reportArgparseNamespace]), {
        errors: expectedFromMarkers(sample),
    });
});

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

test('ty parity: diagnostics that ty reports and pyright does not', () => {
    const sample = 'pyrighter_ty_parity.py';
    const rules = [
        DiagnosticRule.reportPlatformSpecificMember,
        DiagnosticRule.reportModuleAttributeReassignment,
        DiagnosticRule.reportUninitializedAugmentedAttribute,
        DiagnosticRule.reportReadOnlyOverride,
    ];
    // The sample's expectations are those of a check that runs on Linux.
    const hostPlatform = jest.spyOn(platformAvailability, 'getHostPlatform').mockReturnValue(PythonPlatform.Linux);
    try {
        validateResultsButBased(analyzeWithRules(sample, rules), { errors: expectedFromMarkers(sample) });
    } finally {
        hostPlatform.mockRestore();
    }
});

test('reportDynamicAttributeAccess: getattr, setattr and string-named patching', () => {
    const rules = [DiagnosticRule.reportDynamicAttributeAccess];
    const sample = 'pyrighter_dynamic_attribute/forms.py';
    // The folder is the project, so its `pytest_mock` has the module name of the real one.
    const root = UriEx.file(path.join(__dirname, 'samples', 'pyrighter_dynamic_attribute'));
    validateResultsButBased(analyzeWithRules(sample, rules, [], root), { errors: expectedFromMarkers(sample) });
    validateResultsButBased(analyzeWithRules('pyrighter_dynamic_attribute/allowed.py', rules, [], root), {
        errors: [],
    });
});

test('reportDynamicAttributeAccess: __dict__, vars() and the methods behind getattr and setattr', () => {
    const rules = [DiagnosticRule.reportDynamicAttributeAccess];
    const sample = 'pyrighter_dynamic_attribute/bypasses.py';
    validateResultsButBased(analyzeWithRules(sample, rules), { errors: expectedFromMarkers(sample) });
    validateResultsButBased(analyzeWithRules('pyrighter_dynamic_attribute/bypasses_allowed.py', rules), { errors: [] });
});

test('reportDynamicAttributeAccess agrees with the soldr lint on its samples', () => {
    // Copied from forge-ci/soldr, tests/fixtures/dynamic_attribute_samples.json.
    const file = path.join(__dirname, 'samples', 'pyrighter_dynamic_attribute', 'soldr_samples.json');
    const samples: { bad: { source: string }[]; good: { source: string }[] } = JSON.parse(
        fs.readFileSync(file, 'utf8')
    );
    // Not os.tmpdir(): on GitHub's Windows machines that is another drive, which no relative path can reach.
    const directory = fs.mkdtempSync(path.join(__dirname, 'pyrighter-samples-'));
    const samplesFolder = path.join(__dirname, 'samples');
    const write = (source: string, name: string) => {
        fs.writeFileSync(path.join(directory, name), source);
        return path.relative(samplesFolder, path.join(directory, name));
    };
    const bad = samples.bad.map(({ source }, i) => write(source, `bad${i}.py`));
    const good = samples.good.map(({ source }, i) => write(source, `good${i}.py`));
    try {
        const configOptions = new ConfigOptions(Uri.empty());
        configOptions.diagnosticRuleSet.reportDynamicAttributeAccess = 'error';
        const counts = typeAnalyzeSampleFiles([...bad, ...good], configOptions).map(
            (result) =>
                result.errors.filter((error) => error.getRule() === DiagnosticRule.reportDynamicAttributeAccess).length
        );
        const sources = [...samples.bad, ...samples.good].map(({ source }) => source);
        expect(sources.map((source, i) => [source, counts[i]])).toEqual([
            ...samples.bad.map(({ source }) => [source, 1]),
            ...samples.good.map(({ source }) => [source, 0]),
        ]);
    } finally {
        fs.rmSync(directory, { recursive: true });
    }
});

test('reportDynamicAttributeAccess names the declared field', () => {
    const [result] = analyzeWithRules('pyrighter_dynamic_attribute/messages.py', [
        DiagnosticRule.reportDynamicAttributeAccess,
    ]);
    const hints = result.errors.map((error) => /use `(.*)`\.$/.exec(error.message)?.[1]);
    expect(hints).toEqual([
        'run.name',
        'run.name = ...',
        'del run.name',
        'run.name',
        'Run.kind',
        'os.sep',
        'make().name',
        undefined,
        undefined,
        undefined,
        undefined,
        undefined,
        undefined,
        'run.name',
        'run.name = ...',
        'del run.name',
        'run.name',
        'run.name',
        'run.name',
        undefined,
        undefined,
        undefined,
    ]);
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

test('#18: opt-out-only policy activates pyrighterAntiHazardRules across pyrightconfig.json, [tool.basedpyright], and [tool.pyright]', () => {
    const cases: { name: string; files: Record<string, string>; expectedMode: string }[] = [
        {
            name: 'pyrightconfig.json basic',
            files: {
                '/proj/pyrightconfig.json': JSON.stringify({ typeCheckingMode: 'basic', include: ['src'] }),
                '/proj/src/a.py': 'x = 1\n',
            },
            expectedMode: 'basic',
        },
        {
            name: 'pyrightconfig.json strict',
            files: {
                '/proj/pyrightconfig.json': JSON.stringify({ typeCheckingMode: 'strict', include: ['src'] }),
                '/proj/src/a.py': 'x = 1\n',
            },
            expectedMode: 'strict',
        },
        {
            name: '[tool.basedpyright] standard',
            files: {
                '/proj/pyproject.toml': '[tool.basedpyright]\ntypeCheckingMode = "standard"\ninclude = ["src"]\n',
                '/proj/src/a.py': 'x = 1\n',
            },
            expectedMode: 'standard',
        },
        {
            name: '[tool.pyright] basic',
            files: {
                '/proj/pyproject.toml': '[tool.pyright]\ntypeCheckingMode = "basic"\ninclude = ["src"]\n',
                '/proj/src/a.py': 'x = 1\n',
            },
            expectedMode: 'basic',
        },
    ];

    for (const c of cases) {
        const { root, service, tempFile } = createVfsService(c.files);
        try {
            service.setOptions(new CommandLineOptions(root, false));
            const cfg = service.getConfigOptions();
            expect([c.name, cfg.effectiveTypeCheckingMode]).toEqual([c.name, c.expectedMode]);
            for (const rule of pyrighterRules) {
                expect([c.name, rule, (cfg.diagnosticRuleSet as any)[rule]]).toEqual([c.name, rule, 'error']);
            }
        } finally {
            service.dispose();
            tempFile.dispose();
        }
    }

    // Explicit opt-outs via pyrighterRules="none", per-rule="none", and typeCheckingMode="off"
    const optOutAll = createVfsService({
        '/proj/pyrightconfig.json': JSON.stringify({
            typeCheckingMode: 'basic',
            pyrighterRules: 'none',
            include: ['src'],
        }),
        '/proj/src/a.py': 'x = 1\n',
    });
    try {
        optOutAll.service.setOptions(new CommandLineOptions(optOutAll.root, false));
        const cfg = optOutAll.service.getConfigOptions();
        for (const rule of pyrighterRules) {
            expect([rule, (cfg.diagnosticRuleSet as any)[rule]]).toEqual([rule, 'none']);
        }
    } finally {
        optOutAll.service.dispose();
        optOutAll.tempFile.dispose();
    }

    const optOutSingle = createVfsService({
        '/proj/pyproject.toml':
            '[tool.basedpyright]\ntypeCheckingMode = "standard"\nreportKeyboardInterruptHandling = "none"\n',
        '/proj/src/a.py': 'x = 1\n',
    });
    try {
        optOutSingle.service.setOptions(new CommandLineOptions(optOutSingle.root, false));
        const cfg = optOutSingle.service.getConfigOptions();
        expect(cfg.diagnosticRuleSet.reportKeyboardInterruptHandling).toBe('none');
        expect(cfg.diagnosticRuleSet.reportSysPathMutation).toBe('error');
        expect(cfg.diagnosticRuleSet.reportDictRecord).toBe('error');
    } finally {
        optOutSingle.service.dispose();
        optOutSingle.tempFile.dispose();
    }

    const optOutModeOff = createVfsService({
        '/proj/pyrightconfig.json': JSON.stringify({ typeCheckingMode: 'off', include: ['src'] }),
        '/proj/src/a.py': 'x = 1\n',
    });
    try {
        optOutModeOff.service.setOptions(new CommandLineOptions(optOutModeOff.root, false));
        const cfg = optOutModeOff.service.getConfigOptions();
        for (const rule of pyrighterRules) {
            expect([rule, (cfg.diagnosticRuleSet as any)[rule]]).toEqual([rule, 'none']);
        }
    } finally {
        optOutModeOff.service.dispose();
        optOutModeOff.tempFile.dispose();
    }
});

test('#18: runtime hazard rules fire in test files even when checkTests=false while domain rules stay quiet', () => {
    const { root, service, tempFile } = createVfsService({
        '/proj/pyproject.toml': '[tool.pyrighter]\ntypeCheckingMode = "basic"\n',
        '/proj/json.py': 'def loads(s: str) -> dict[str, str]:\n    return {}\n',
        '/proj/tests/test_hazards.py':
            'import importlib\n' +
            'import json\n' +
            'import os\n' +
            'import subprocess\n' +
            'import sys\n' +
            'def test_all(raw: str, args: list[str]) -> None:\n' +
            '    data = json.loads(raw)\n' +
            '    assert data["status"] == "ok"\n' +
            '    sys.path.insert(0, "/tmp")\n' +
            '    os.system("echo hi")\n' +
            '    subprocess.run(["echo"], text=True)\n' +
            '    _ = " ".join(args)\n' +
            '    importlib.reload(json)\n' +
            '    try:\n' +
            '        pass\n' +
            '    except KeyboardInterrupt:\n' +
            '        pass\n',
    });
    try {
        service.setOptions(new CommandLineOptions(root, false));
        const program = service.test_program;
        program.setTrackedFiles(service.test_getFileNamesFromFileSpecs());
        while (program.analyze()) {
            // drain analysis
        }
        const rules = new Set(
            program
                .getDiagnostics(service.getConfigOptions())
                .filter((d) => d.fileUri.getPath().replace(/\\/g, '/').endsWith('test_hazards.py'))
                .flatMap((d) => d.diagnostics)
                .map((d) => d.getRule())
        );
        // Runtime / import hazards MUST fire in tests
        expect(rules.has(DiagnosticRule.reportSysPathMutation)).toBe(true);
        expect(rules.has(DiagnosticRule.reportKeyboardInterruptHandling)).toBe(true);
        expect(rules.has(DiagnosticRule.reportSubprocessEncoding)).toBe(true);
        expect(rules.has(DiagnosticRule.reportOsSystemCall)).toBe(true);
        expect(rules.has(DiagnosticRule.reportSpaceJoinCliArgs)).toBe(true);
        expect(rules.has(DiagnosticRule.reportTestImportlibReload)).toBe(true);
        // Domain-modeling rules MUST stay quiet in tests when checkTests=false
        expect(rules.has(DiagnosticRule.reportUntypedDeserializer)).toBe(false);
        expect(rules.has(DiagnosticRule.reportUntypedDictAccess)).toBe(false);
        expect(rules.has(DiagnosticRule.reportDictRecord)).toBe(false);
    } finally {
        service.dispose();
        tempFile.dispose();
    }
});

test('#19: reportKeyboardInterruptHandling detects swallowed KBI, BaseException, bare except, ordering trap, and KBI003', () => {
    validateResultsButBased(
        analyzeWithRules('pyrighter_keyboard_interrupt.py', [DiagnosticRule.reportKeyboardInterruptHandling]),
        { errors: expectedFromMarkers('pyrighter_keyboard_interrupt.py') }
    );
    validateResultsButBased(
        analyzeWithRules('pyrighter_keyboard_interrupt_ok.py', [DiagnosticRule.reportKeyboardInterruptHandling]),
        { errors: [] }
    );
});

test('#19: reportBroadExceptWithoutKeyboardInterrupt, requireInterruptMainOnKeyboardInterrupt, and custom keyboardInterruptHandlers', () => {
    const { root, service, tempFile } = createVfsService({
        '/proj/pyproject.toml':
            '[tool.pyrighter]\n' +
            'typeCheckingMode = "basic"\n' +
            'reportBroadExceptWithoutKeyboardInterrupt = "error"\n' +
            'requireInterruptMainOnKeyboardInterrupt = true\n' +
            'keyboardInterruptHandlers = ["custom_kbi_hook"]\n',
        '/proj/src/kbi_strict.py':
            'import _thread\n' +
            'def custom_kbi_hook() -> None:\n' +
            '    pass\n' +
            'def bad_broad() -> None:\n' +
            '    try:\n' +
            '        pass\n' +
            '    except Exception:\n' +
            '        pass\n' +
            'def bad_raise_only() -> None:\n' +
            '    try:\n' +
            '        pass\n' +
            '    except KeyboardInterrupt:\n' +
            '        raise\n' +
            'def ok_custom_handler() -> None:\n' +
            '    try:\n' +
            '        pass\n' +
            '    except KeyboardInterrupt:\n' +
            '        custom_kbi_hook()\n' +
            '    except Exception:\n' +
            '        pass\n' +
            'def ok_interrupt_main() -> None:\n' +
            '    try:\n' +
            '        pass\n' +
            '    except KeyboardInterrupt:\n' +
            '        _thread.interrupt_main()\n' +
            '        raise\n' +
            '    except Exception:\n' +
            '        pass\n',
    });
    try {
        service.setOptions(new CommandLineOptions(root, false));
        const program = service.test_program;
        program.setTrackedFiles(service.test_getFileNamesFromFileSpecs());
        while (program.analyze()) {
            // drain analysis
        }
        const fileDiags =
            program
                .getDiagnostics(service.getConfigOptions())
                .find((d) => d.fileUri.getPath().replace(/\\/g, '/').endsWith('kbi_strict.py'))?.diagnostics ?? [];
        const pairs = fileDiags
            .filter(
                (d) =>
                    d.getRule() === DiagnosticRule.reportKeyboardInterruptHandling ||
                    d.getRule() === DiagnosticRule.reportBroadExceptWithoutKeyboardInterrupt
            )
            .map((d) => [d.range.start.line, d.getRule()]);
        expect(pairs).toEqual([
            [6, DiagnosticRule.reportBroadExceptWithoutKeyboardInterrupt],
            [11, DiagnosticRule.reportKeyboardInterruptHandling],
        ]);
    } finally {
        service.dispose();
        tempFile.dispose();
    }
});

test('#20: reportSubprocessEncoding and reportOsSystemCall', () => {
    const rules = [DiagnosticRule.reportSubprocessEncoding, DiagnosticRule.reportOsSystemCall];
    validateResultsButBased(analyzeWithRules('pyrighter_subprocess_hazards.py', rules), {
        errors: expectedFromMarkers('pyrighter_subprocess_hazards.py'),
    });
    validateResultsButBased(analyzeWithRules('pyrighter_subprocess_hazards_ok.py', rules), { errors: [] });
});

test('#20: reportSpaceJoinCliArgs', () => {
    validateResultsButBased(analyzeWithRules('pyrighter_cli_join.py', [DiagnosticRule.reportSpaceJoinCliArgs]), {
        errors: expectedFromMarkers('pyrighter_cli_join.py'),
    });
});

test('#20: reportTestImportlibReload fires only inside test files', () => {
    const { root, service, tempFile } = createVfsService({
        '/proj/pyproject.toml': '[tool.pyrighter]\ntypeCheckingMode = "basic"\n',
        '/proj/src/mod.py': 'X = 1\n',
        '/proj/src/prod_reload.py':
            'import importlib\n' +
            'from importlib import reload\n' +
            'from src import mod\n' +
            'def refresh() -> None:\n' +
            '    importlib.reload(mod)\n' +
            '    reload(mod)\n',
        '/proj/tests/test_reload.py':
            'import importlib\n' +
            'from importlib import reload\n' +
            'from src import mod\n' +
            'def test_refresh() -> None:\n' +
            '    importlib.reload(mod)\n' +
            '    reload(mod)\n',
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
                .find((d) => d.fileUri.getPath().replace(/\\/g, '/').endsWith(suffix))
                ?.diagnostics.filter((d) => d.getRule() === DiagnosticRule.reportTestImportlibReload)
                .map((d) => d.range.start.line) ?? [];
        expect(rulesFor('/src/prod_reload.py')).toEqual([]);
        expect(rulesFor('/tests/test_reload.py')).toEqual([4, 5]);
    } finally {
        service.dispose();
        tempFile.dispose();
    }
});

test('malformed {} baseline.json does not crash BaselineHandler', () => {
    const tempFile = new RealTempFile();
    try {
        const fsEmptyBaseline = new TestFileSystem(/* ignoreCase */ true, {
            cwd: normalizeSlashes('/'),
            files: {
                [normalizeSlashes('/proj/.pyrighter/baseline.json')]: '{}',
                [normalizeSlashes('/proj/src/a.py')]: 'x = 1\n',
            },
        });
        const sp = createServiceProvider(fsEmptyBaseline, new NullConsole(), tempFile);
        const root = Uri.file(normalizeSlashes('/proj'), sp);
        const cfg = new ConfigOptions(root);
        const handler = new BaselineHandler(fsEmptyBaseline, cfg, new NullConsole());
        const fileUri = Uri.file(normalizeSlashes('/proj/src/a.py'), sp);
        expect(() => handler.sortDiagnosticsAndMatchBaseline(fileUri, undefined, [])).not.toThrow();
        expect(handler.getContents()).toEqual({ files: {} });

        const fsArrayBaseline = new TestFileSystem(/* ignoreCase */ true, {
            cwd: normalizeSlashes('/'),
            files: {
                [normalizeSlashes('/proj/.pyrighter/baseline.json')]: '[]',
                [normalizeSlashes('/proj/src/a.py')]: 'x = 1\n',
            },
        });
        const sp2 = createServiceProvider(fsArrayBaseline, new NullConsole(), tempFile);
        const root2 = Uri.file(normalizeSlashes('/proj'), sp2);
        const cfg2 = new ConfigOptions(root2);
        const handler2 = new BaselineHandler(fsArrayBaseline, cfg2, new NullConsole());
        expect(() =>
            handler2.sortDiagnosticsAndMatchBaseline(Uri.file(normalizeSlashes('/proj/src/a.py'), sp2), undefined, [])
        ).not.toThrow();
        expect(handler2.getContents()).toBeUndefined();
    } finally {
        tempFile.dispose();
    }
});

test('reportFileTooLong: 1500 ok, 1501..2000 warning, 2001+ error, custom thresholds, downgrade, suppressions, and test files', () => {
    const makeLines = (n: number, firstLine = 'x = 1') =>
        [firstLine, ...Array.from({ length: n - 1 }, () => 'pass')].join('\n') + '\n';

    // Default thresholds (warn=1500, error=2000) across prod + test files + inline suppressions
    const { root, service, tempFile } = createVfsService({
        '/proj/pyproject.toml': '[tool.pyrighter]\ntypeCheckingMode = "basic"\n',
        '/proj/src/at_1500.py': makeLines(1500),
        '/proj/src/at_1501.py': makeLines(1501),
        '/proj/src/at_2000.py': makeLines(2000),
        '/proj/src/at_2001.py': makeLines(2001),
        '/proj/src/suppressed_directive.py': makeLines(2005, '# pyright: reportFileTooLong=none'),
        '/proj/src/suppressed_ignore.py': makeLines(2005, 'x = 1  # pyright: ignore[reportFileTooLong]'),
        '/proj/tests/test_big.py': makeLines(2001),
    });
    try {
        service.setOptions(new CommandLineOptions(root, false));
        const program = service.test_program;
        program.setTrackedFiles(service.test_getFileNamesFromFileSpecs());
        while (program.analyze()) {
            // drain analysis
        }
        const diags = program.getDiagnostics(service.getConfigOptions());
        const fileTooLongFor = (suffix: string) =>
            diags
                .find((d) => d.fileUri.getPath().replace(/\\/g, '/').endsWith(suffix))
                ?.diagnostics.filter((d) => d.getRule() === DiagnosticRule.reportFileTooLong)
                .map((d) => d.category) ?? [];

        expect(fileTooLongFor('/src/at_1500.py')).toEqual([]);
        expect(fileTooLongFor('/src/at_1501.py')).toEqual([DiagnosticCategory.Warning]);
        expect(fileTooLongFor('/src/at_2000.py')).toEqual([DiagnosticCategory.Warning]);
        expect(fileTooLongFor('/src/at_2001.py')).toEqual([DiagnosticCategory.Error]);
        expect(fileTooLongFor('/src/suppressed_directive.py')).toEqual([]);
        expect(fileTooLongFor('/src/suppressed_ignore.py')).toEqual([]);
        expect(fileTooLongFor('/tests/test_big.py')).toEqual([DiagnosticCategory.Error]);
    } finally {
        service.dispose();
        tempFile.dispose();
    }

    // Custom fileMaxLinesWarn / fileMaxLinesError
    const custom = createVfsService({
        '/proj/pyproject.toml':
            '[tool.pyrighter]\ntypeCheckingMode = "basic"\nfileMaxLinesWarn = 10\nfileMaxLinesError = 20\n',
        '/proj/src/ok_10.py': makeLines(10),
        '/proj/src/warn_11.py': makeLines(11),
        '/proj/src/warn_20.py': makeLines(20),
        '/proj/src/err_21.py': makeLines(21),
    });
    try {
        custom.service.setOptions(new CommandLineOptions(custom.root, false));
        const program = custom.service.test_program;
        program.setTrackedFiles(custom.service.test_getFileNamesFromFileSpecs());
        while (program.analyze()) {
            // drain analysis
        }
        const diags = program.getDiagnostics(custom.service.getConfigOptions());
        const fileTooLongFor = (suffix: string) =>
            diags
                .find((d) => d.fileUri.getPath().replace(/\\/g, '/').endsWith(suffix))
                ?.diagnostics.filter((d) => d.getRule() === DiagnosticRule.reportFileTooLong)
                .map((d) => d.category) ?? [];

        expect(fileTooLongFor('/src/ok_10.py')).toEqual([]);
        expect(fileTooLongFor('/src/warn_11.py')).toEqual([DiagnosticCategory.Warning]);
        expect(fileTooLongFor('/src/warn_20.py')).toEqual([DiagnosticCategory.Warning]);
        expect(fileTooLongFor('/src/err_21.py')).toEqual([DiagnosticCategory.Error]);
    } finally {
        custom.service.dispose();
        custom.tempFile.dispose();
    }

    // Downgrade reportFileTooLong = "warning" downgrades 2001-line error to warning
    const downgraded = createVfsService({
        '/proj/pyproject.toml': '[tool.pyrighter]\ntypeCheckingMode = "basic"\nreportFileTooLong = "warning"\n',
        '/proj/src/at_2001.py': makeLines(2001),
    });
    try {
        downgraded.service.setOptions(new CommandLineOptions(downgraded.root, false));
        const program = downgraded.service.test_program;
        program.setTrackedFiles(downgraded.service.test_getFileNamesFromFileSpecs());
        while (program.analyze()) {
            // drain analysis
        }
        const diags = program.getDiagnostics(downgraded.service.getConfigOptions());
        const cats =
            diags
                .find((d) => d.fileUri.getPath().replace(/\\/g, '/').endsWith('/src/at_2001.py'))
                ?.diagnostics.filter((d) => d.getRule() === DiagnosticRule.reportFileTooLong)
                .map((d) => d.category) ?? [];
        expect(cats).toEqual([DiagnosticCategory.Warning]);
    } finally {
        downgraded.service.dispose();
        downgraded.tempFile.dispose();
    }

    // Opt-out via reportFileTooLong = "none"
    const disabled = createVfsService({
        '/proj/pyproject.toml': '[tool.pyrighter]\ntypeCheckingMode = "basic"\nreportFileTooLong = "none"\n',
        '/proj/src/at_2001.py': makeLines(2001),
    });
    try {
        disabled.service.setOptions(new CommandLineOptions(disabled.root, false));
        const program = disabled.service.test_program;
        program.setTrackedFiles(disabled.service.test_getFileNamesFromFileSpecs());
        while (program.analyze()) {
            // drain analysis
        }
        const diags = program.getDiagnostics(disabled.service.getConfigOptions());
        const cats =
            diags
                .find((d) => d.fileUri.getPath().replace(/\\/g, '/').endsWith('/src/at_2001.py'))
                ?.diagnostics.filter((d) => d.getRule() === DiagnosticRule.reportFileTooLong)
                .map((d) => d.category) ?? [];
        expect(cats).toEqual([]);
    } finally {
        disabled.service.dispose();
        disabled.tempFile.dispose();
    }
});

test('small project scheduling bounds metadata reads and stops at the size limit', () => {
    const sizeOf = jest.fn((size: number) => size);
    expect(isSmallProject(Array(129).fill(1), sizeOf)).toBe(false);
    expect(sizeOf).not.toHaveBeenCalled();
    expect(isSmallProject([65536, 1], sizeOf)).toBe(false);
    expect(sizeOf).toHaveBeenCalledTimes(1);
    expect(isSmallProject([1, 65534], sizeOf)).toBe(true);
    expect(isSmallProject([Infinity], sizeOf)).toBe(false);
});
