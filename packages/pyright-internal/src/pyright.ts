/*
 * pyright.ts
 * Copyright (c) Microsoft Corporation.
 * Licensed under the MIT license.
 * Author: Eric Traut
 *
 * Command-line entry point for pyright type checker.
 */

// Add the start timer at the very top of the file, before we import other modules.

/* eslint-disable */
import { TimingStats, timingStats } from './common/timing';
/* eslint-enable */

import chalk from 'chalk';
import commandLineArgs, { CommandLineOptions, OptionDefinition } from 'command-line-args';
import * as os from 'os';
import isCI from 'is-ci';

import { ChildProcess, fork, spawnSync } from 'child_process';
import { AnalysisPool, Inspection, inspectProgram, PersistentAnalysis, PoolFactory } from './analysisCache';
import { serve } from './analysisDaemon';
import { AnalysisResults } from './analyzer/analysis';
import { PackageTypeReport, TypeKnownStatus } from './analyzer/packageTypeReport';
import { PackageTypeVerifier } from './analyzer/packageTypeVerifier';
import { AnalyzerService } from './analyzer/service';
import {
    collectTypeStubSourceFileUris,
    createTypeStubGenerationPlan,
    generateTypeStubFiles,
    ResolvedTypeStubTargetWithSources,
    resolveTypeStubTarget,
} from './analyzer/typeStubGeneration';
import { writeGeneratedTypeStubFiles } from './analyzer/typeStubOutput';
import { maxSourceFileSize } from './analyzer/sourceFile';
import { getCodeCachePath, saveCodeCache } from './codeCache';
import { InputJournal } from './inputJournal';
import { initializeDependencies } from './common/asyncInitialization';
import { ChokidarFileWatcherProvider } from './common/chokidarFileWatcherProvider';
import { CommandLineOptions as PyrightCommandLineOptions } from './common/commandLineOptions';
import { ConsoleInterface, LogLevel, StandardConsole, StderrConsole } from './common/console';
import { fail } from './common/debug';
import { createDeferred, Deferred } from './common/deferred';
import { Diagnostic, DiagnosticCategory } from './common/diagnostic';
import { FileDiagnostics } from './common/diagnosticSink';
import { TempFile } from './common/fileSystem';
import { FullAccessHost } from './common/fullAccessHost';
import { combinePaths, normalizePath } from './common/pathUtils';
import { PythonVersion } from './common/pythonVersion';
import { RealTempFile, createFromRealFileSystem } from './common/realFileSystem';
import { ServiceKeys } from './common/serviceKeys';
import { ServiceProvider } from './common/serviceProvider';
import { createServiceProvider } from './common/serviceProviderExtensions';
import { getStdin } from './common/streamUtils';
import { Position, Range, isEmptyRange } from './common/textRange';
import { Uri } from './common/uri/uri';
import { getFileSpec, tryStat } from './common/uri/uriUtils';
import { watchSourceEdits } from './common/zccacheWatcher';
import { PyrightFileSystem } from './pyrightFileSystem';
import { configureSpareWorkers, takeSpareWorkers } from './spareWorkers';
import { slogan, toolName } from './constants';
import pyrighterVersion from './pyrighterVersion.json';
import {
    isSmallProject,
    MIN_WORKER_COST_MS,
    resolveThreadCount,
    resolveWorkerCount,
    shouldUseSingleThreaded,
} from './pyrighterThreads';
import version from './version.json';
// The package index also loads an HTTP client, a third of the CLI's startup time.
import * as command from '@actions/core/lib/command';
import { convertDiagnostics } from 'pyright-to-gitlab-ci/src/converter';
import path from 'path';
import { pluralize, userFacingOptionsList } from './common/stringUtils';
import {
    allTypeCheckingModes,
    ConfigOptions,
    getBooleanDiagnosticRules,
    getDiagLevelDiagnosticRules,
} from './common/configOptions';
import { writeFileSync } from 'fs';
import { BaselineMode, baselineModes } from './baseline';

type SeverityLevel = 'error' | 'warning' | 'information';

// These values are publicly documented. Do not change them.
enum ExitStatus {
    NoErrors = 0,
    ErrorsReported = 1,
    FatalError = 2,
    ConfigFileParseError = 3,
    ParameterError = 4,
}

// The schema for this object is publicly documented. Do not change it.
interface PyrightJsonResults {
    version: string;
    time: string;
    generalDiagnostics: PyrightJsonDiagnostic[];
    summary: PyrightJsonSummary;
    typeCompleteness?: PyrightTypeCompletenessReport;
}

// The schema for this object is publicly documented. Do not change it.
interface PyrightSymbolCount {
    withKnownType: number;
    withAmbiguousType: number;
    withUnknownType: number;
}

// The schema for this object is publicly documented. Do not change it.
interface PyrightTypeCompletenessReport {
    packageName: string;
    packageRootDirectory?: string | undefined;
    moduleName: string;
    moduleRootDirectory?: string | undefined;
    ignoreUnknownTypesFromImports: boolean;
    pyTypedPath?: string | undefined;
    exportedSymbolCounts: PyrightSymbolCount;
    otherSymbolCounts: PyrightSymbolCount;
    missingFunctionDocStringCount: number;
    missingClassDocStringCount: number;
    missingDefaultParamCount: number;
    completenessScore: number;
    modules: PyrightPublicModuleReport[];
    symbols: PyrightPublicSymbolReport[];
}

// The schema for this object is publicly documented. Do not change it.
interface PyrightPublicModuleReport {
    name: string;
}

// The schema for this object is publicly documented. Do not change it.
interface PyrightPublicSymbolReport {
    category: string;
    name: string;
    referenceCount: number;
    isTypeKnown: boolean;
    isTypeAmbiguous: boolean;
    isExported: boolean;
    diagnostics: PyrightJsonDiagnostic[];
    alternateNames?: string[] | undefined;
}

// The schema for this object is publicly documented. Do not change it.
interface PyrightJsonDiagnostic {
    file: string;
    cell: number | undefined;
    severity: SeverityLevel;
    message: string;
    range?: Range | undefined;
    rule?: string | undefined;
}

// The schema for this object is publicly documented. Do not change it.
interface PyrightJsonSummary {
    filesAnalyzed: number;
    errorCount: number;
    warningCount: number;
    informationCount: number;
    timeInSec: number;
}

// The schema for this object is publicly documented. Do not change it.
interface DiagnosticResult {
    errorCount: number;
    warningCount: number;
    informationCount: number;
    diagnosticCount: number;
}

const cancellationNone = Object.freeze({
    isCancellationRequested: false,
    onCancellationRequested: function () {
        return {
            dispose() {
                /* empty */
            },
        };
    },
});

async function processArgs(persistent?: PersistentAnalysis): Promise<ExitStatus> {
    if (persistent) {
        Object.assign(timingStats, new TimingStats());
    }
    const optionDefinitions: OptionDefinition[] = [
        { name: 'createstub', type: String },
        { name: 'dependencies', type: Boolean },
        { name: 'files', type: String, multiple: true, defaultOption: true },
        { name: 'help', alias: 'h', type: Boolean },
        { name: 'ignoreexternal', type: Boolean },
        { name: 'lib', type: Boolean },
        { name: 'level', type: String },
        { name: 'outputjson', type: Boolean },
        { name: 'gitlabcodequality', type: String },
        { name: 'writebaseline', type: Boolean },
        { name: 'baselinemode', type: String },
        { name: 'project', alias: 'p', type: String },
        { name: 'pythonpath', type: String },
        { name: 'pythonplatform', type: String },
        { name: 'pythonversion', type: String },
        { name: 'skipunannotated', type: Boolean },
        { name: 'stats', type: Boolean },
        { name: 'threads', type: parseThreadsArgValue },
        { name: 'typeshed-path', type: String },
        { name: 'baselinefile', type: String },
        { name: 'typeshedpath', alias: 't', type: String },
        { name: 'venv-path', type: String },
        { name: 'venvpath', alias: 'v', type: String },
        { name: 'verifytypes', type: String },
        { name: 'verbose', type: Boolean },
        { name: 'version', type: Boolean },
        { name: 'warnings', type: Boolean },
        { name: 'watch', alias: 'w', type: Boolean },
        // undocumented option only used internally for generating docs. pretty cringe but it's the least messy way i could think of to do it
        { name: 'printdiagnosticrulesets', type: Boolean },
    ];

    let args: CommandLineOptions;

    try {
        args = commandLineArgs(optionDefinitions);
    } catch (e: any) {
        const argErr: { name: string; optionName: string } = e;
        if (argErr && argErr.optionName) {
            console.error(`Unexpected option ${argErr.optionName}.\n${toolName} --help for usage`);
            return ExitStatus.ParameterError;
        }

        console.error(`Unexpected error\n${toolName} --help for usage`);
        return ExitStatus.ParameterError;
    }
    if (args.printdiagnosticrulesets) {
        console.log(
            JSON.stringify(
                [...getBooleanDiagnosticRules(true), ...getDiagLevelDiagnosticRules()].map((rule) => ({
                    'Diagnostic Rule': rule,
                    ...Object.fromEntries(
                        allTypeCheckingModes.map((typeCheckingMode) => [
                            typeCheckingMode,
                            ConfigOptions.getDiagnosticRuleSet(typeCheckingMode)[rule],
                        ])
                    ),
                }))
            )
        );
        return ExitStatus.NoErrors;
    }
    if (args.help !== undefined) {
        printUsage();
        return ExitStatus.NoErrors;
    }

    if (args.version !== undefined) {
        printVersion(console);
        return ExitStatus.NoErrors;
    }

    for (const [arg, value] of Object.entries(args)) {
        if (value === null && arg !== 'threads') {
            console.error(`'${arg}' option requires a value`);
            return ExitStatus.ParameterError;
        }
    }

    if (args.outputjson) {
        const incompatibleArgs = ['stats', 'verbose', 'createstub', 'dependencies'];
        for (const arg of incompatibleArgs) {
            if (args[arg] !== undefined) {
                console.error(`'outputjson' option cannot be used with '${arg}' option`);
                return ExitStatus.ParameterError;
            }
        }
    }

    if (args.verifytypes !== undefined) {
        const incompatibleArgs = ['watch', 'stats', 'createstub', 'dependencies', 'skipunannotated', 'threads'];
        for (const arg of incompatibleArgs) {
            if (args[arg] !== undefined) {
                console.error(`'verifytypes' option cannot be used with '${arg}' option`);
                return ExitStatus.ParameterError;
            }
        }
    }

    if (args.createstub) {
        const incompatibleArgs = ['watch', 'stats', 'verifytypes', 'dependencies', 'skipunannotated', 'threads'];
        for (const arg of incompatibleArgs) {
            if (args[arg] !== undefined) {
                console.error(`'createstub' option cannot be used with '${arg}' option`);
                return ExitStatus.ParameterError;
            }
        }
    }

    if ('threads' in args) {
        const incompatibleArgs = ['watch', 'stats', 'dependencies'];
        for (const arg of incompatibleArgs) {
            if (args[arg] !== undefined) {
                console.error(`'threads' option cannot be used with '${arg}' option`);
                return ExitStatus.ParameterError;
            }
        }
    }

    if (args.baselinemode) {
        const incompatibleArgs = ['writebaseline'];
        for (const arg of incompatibleArgs) {
            if (args[arg] !== undefined) {
                console.error(`'baselinemode' option cannot be used with '${arg}' option`);
                return ExitStatus.ParameterError;
            }
        }
        if (!baselineModes.includes(args.baselinemode)) {
            console.error(
                `'baselinemode' option must be one of ${userFacingOptionsList(baselineModes)} (found: ${
                    args.baselinemode
                })`
            );
            return ExitStatus.ParameterError;
        }
    }

    // Direct Node entry points must use the same broker as the Python CLI.
    if (!persistent && args.watch === undefined && !args.createstub) {
        const result = spawnSync(
            process.platform === 'win32' ? 'python' : 'python3',
            ['-I', '-m', 'pyrighter', ...process.argv.slice(2)],
            { stdio: 'inherit' }
        );
        if (result.error) {
            console.error('Pyrighter daemon failed: ' + result.error.message);
        }
        return result.status ?? ExitStatus.FatalError;
    }

    const options = new PyrightCommandLineOptions(process.cwd(), false);
    const tempFile = new RealTempFile();

    // Assume any relative paths are relative to the working directory.
    if (args.files && Array.isArray(args.files)) {
        let fileSpecList = args.files;

        // Has the caller indicated that the file list will be supplied by stdin?
        if (args.files.length === 1 && args.files[0] === '-') {
            try {
                const stdText = await getStdin();
                fileSpecList = stdText
                    .replace(/[\r\n]/g, ' ')
                    .trim()
                    .split(' ')
                    .map((s) => s.trim())
                    .filter((s) => !!s);
            } catch (e) {
                console.error('Invalid file list specified by stdin input');
                return ExitStatus.ParameterError;
            }
        }

        options.configSettings.includeFileSpecsOverride = fileSpecList;
        options.configSettings.includeFileSpecsOverride = options.configSettings.includeFileSpecsOverride.map((f) =>
            combinePaths(process.cwd(), f)
        );

        // Verify the specified file specs to make sure their wildcard roots exist.
        const tempFileSystem = new PyrightFileSystem(createFromRealFileSystem(tempFile));

        for (const fileDesc of options.configSettings.includeFileSpecsOverride) {
            const includeSpec = getFileSpec(Uri.file(process.cwd(), tempFile), fileDesc);
            try {
                const stat = tryStat(tempFileSystem, includeSpec.wildcardRoot);
                if (!stat) {
                    console.error(`File or directory "${includeSpec.wildcardRoot}" does not exist`);
                    return ExitStatus.ParameterError;
                }
            } catch {
                // Ignore exception in this case.
            }
        }
    }

    if (args.project) {
        options.configFilePath = combinePaths(process.cwd(), normalizePath(args.project));
    }

    // TODO: this code is duplicated from configOptions.ts

    if (args.pythonplatform) {
        if (['All', 'Darwin', 'Linux', 'Windows', 'iOS', 'Android'].includes(args.pythonplatform)) {
            options.configSettings.pythonPlatform = args.pythonplatform;
        } else {
            console.error(
                `'${args.pythonplatform}' is not a supported Python platform; specify All, Darwin, Linux, Windows, iOS, or Android.`
            );
            return ExitStatus.ParameterError;
        }
    }

    if (args.pythonversion) {
        const version = PythonVersion.fromString(args.pythonversion);
        if (version) {
            options.configSettings.pythonVersion = version;
        } else {
            console.error(`'${args.pythonversion}' is not a supported Python version; specify 3.3, 3.4, etc.`);
            return ExitStatus.ParameterError;
        }
    }

    if (args.pythonpath !== undefined) {
        const incompatibleArgs = ['venv-path', 'venvpath'];
        for (const arg of incompatibleArgs) {
            if (args[arg] !== undefined) {
                console.error(`'pythonpath' option cannot be used with '${arg}' option`);
                return ExitStatus.ParameterError;
            }
        }

        options.configSettings.pythonPath = combinePaths(process.cwd(), normalizePath(args['pythonpath']));
    }

    if (args['venv-path']) {
        console.warn(`'venv-path' option is deprecated; use 'venvpath' instead`);
        options.configSettings.venvPath = combinePaths(process.cwd(), normalizePath(args['venv-path']));
    }

    if (args['venvpath']) {
        options.configSettings.venvPath = combinePaths(process.cwd(), normalizePath(args['venvpath']));
    }

    if (args['typeshed-path']) {
        console.warn(`'typeshed-path' option is deprecated; use 'typeshedpath' instead`);
        options.configSettings.typeshedPath = combinePaths(process.cwd(), normalizePath(args['typeshed-path']));
    }

    if (args['typeshedpath']) {
        options.configSettings.typeshedPath = combinePaths(process.cwd(), normalizePath(args['typeshedpath']));
    }

    if (args['baselinefile']) {
        options.configSettings.baselineFile = combinePaths(process.cwd(), normalizePath(args['baselinefile']));
    }

    if (args.skipunannotated) {
        options.configSettings.analyzeUnannotatedFunctions = false;
    }

    if (args.verbose) {
        options.configSettings.verboseOutput = true;
    }

    // Always enable autoSearchPaths when using the command line.
    options.configSettings.autoSearchPaths = true;

    if (args.lib) {
        console.warn(`The --lib option is deprecated. Pyright now defaults to using library code to infer types.`);
    }

    let minSeverityLevel: SeverityLevel = 'information';
    if (args.level && typeof args.level === 'string') {
        const levelValue = args.level.toLowerCase();
        if (levelValue === 'error' || levelValue === 'warning') {
            minSeverityLevel = levelValue;
        } else {
            console.error(`'${args.level}' is not a valid value for --level; specify error or warning.`);
            return ExitStatus.ParameterError;
        }
    }

    options.languageServerSettings.checkOnlyOpenFiles = false;

    if (!!args.stats && !!args.verbose) {
        options.languageServerSettings.logTypeEvaluationTime = true;
    }

    let logLevel = LogLevel.Error;
    if (args.stats || args.verbose) {
        logLevel = LogLevel.Info;
    }

    // If using outputjson, redirect all console output to stderr so it doesn't mess
    // up the JSON output, which goes to stdout.
    const output = args.outputjson ? new StderrConsole(logLevel) : new StandardConsole(logLevel);
    const journal = persistent ? new InputJournal() : undefined;
    const real = createFromRealFileSystem(
        tempFile,
        output,
        new ChokidarFileWatcherProvider(output, args.watch !== undefined)
    );
    const fileSystem = new PyrightFileSystem(journal ? journal.observe(real) : real);

    const serviceProvider = createServiceProvider(fileSystem, output, tempFile);

    // The package type verification uses a different path.
    if (args['verifytypes'] !== undefined) {
        return verifyPackageTypes(
            serviceProvider,
            args['verifytypes'] || '',
            options,
            !!args.outputjson,
            minSeverityLevel,
            args['ignoreexternal']
        );
    } else if (args['ignoreexternal'] !== undefined) {
        console.error(`'--ignoreexternal' is valid only when used with '--verifytypes'`);
        return ExitStatus.ParameterError;
    }

    const watch = args.watch !== undefined;
    options.languageServerSettings.watchForSourceChanges = watch;
    options.languageServerSettings.watchForConfigChanges = watch;

    const service = new AnalyzerService('<default>', serviceProvider, {
        console: output,
        hostFactory: () => new FullAccessHost(serviceProvider),
        // Refresh service 2 seconds after the last library file change is detected.
        libraryReanalysisTimeProvider: () => 2 * 1000,
        skipScanningUserFiles: !!args.createstub,
        watchSourceEdits: watch ? watchSourceEdits : undefined,
        shouldRunAnalysis: () => true,
    });

    if (persistent && (args.stats || args.dependencies)) {
        // These reports need a full analysis and its timing counters.
        try {
            return await runSingleThreaded(args, options, service, minSeverityLevel, output);
        } finally {
            service.dispose();
            tempFile.dispose();
        }
    }
    if (persistent && journal) {
        const start = Date.now();
        options.languageServerSettings.enableAmbientAnalysis = false;
        configureSpareWorkers(workerSetup(options, tempFile, /* warm */ true));
        service.setOptions(options);
        service.enumerateSourceFiles(0);
        if (output.errorWasLogged) {
            service.dispose();
            tempFile.dispose();
            return ExitStatus.ConfigFileParseError;
        }
        const { threadCount, explicit } = resolveThreadCount(args, os.cpus().length);
        const files = service.backgroundAnalysisProgram.program.getSourceFileInfoList().filter((f) => f.isTracked);
        const pool: PoolFactory = (selection) => {
            const indexes = new Map(files.map((f, i) => [f.uri.getFilePath(), i]));
            const selected = selection?.missing.map((subject) => indexes.get(subject.file)!) ?? files.map((_, i) => i);
            const total = selected.length;
            const parallel =
                !shouldUseSingleThreaded(total, threadCount, explicit) &&
                (selection
                    ? selection.estimate >= MIN_WORKER_COST_MS * 2
                    : explicit || !isSmallProject(files, (file) => tryStat(service.fs, file.uri)?.size ?? Infinity));
            if (!parallel) {
                takeSpareWorkers(0);
                return undefined;
            }
            const count = selection
                ? resolveWorkerCount(selection.estimate, Math.min(threadCount, total))
                : Math.min(threadCount, total);
            output.info('Found ' + total + ' files to analyze');
            output.info('Using ' + count + ' threads');
            return createPool(
                options,
                service,
                count,
                files.map((f) => f.uri.toString()),
                selected,
                !!selection,
                journal
            );
        };
        return persistent.check(service, journal, real, tempFile, output, pool, (diagnostics, filesInProgram) => {
            const errors = outputResults(
                args,
                options,
                { diagnostics, filesInProgram, elapsedTime: (Date.now() - start) / 1000 },
                service,
                minSeverityLevel,
                output
            );
            if (!args.outputjson) {
                timingStats.printSummary(output);
            }
            if (output.errorWasLogged) {
                return ExitStatus.ConfigFileParseError;
            }
            return errors ? ExitStatus.ErrorsReported : ExitStatus.NoErrors;
        });
    }

    return runSingleThreaded(args, options, service, minSeverityLevel, output);
}

const filterOutBaselinedDiagnostics = (filesWithDiagnostics: readonly FileDiagnostics[]): readonly FileDiagnostics[] =>
    filesWithDiagnostics.map((file) => ({
        ...file,
        diagnostics: file.diagnostics.filter((diagnostic) => !diagnostic.baselined),
    }));

const outputResults = (
    args: CommandLineOptions,
    options: PyrightCommandLineOptions,
    results: Pick<AnalysisResults, 'filesInProgram' | 'elapsedTime' | 'diagnostics'>,
    service: AnalyzerService,
    minSeverityLevel: SeverityLevel,
    output: ConsoleInterface
) => {
    let baselineMode: BaselineMode;
    if (args.writebaseline) {
        baselineMode = 'force';
    } else if (args.baselinemode) {
        baselineMode = args.baselinemode;
    } else {
        baselineMode = isCI ? 'lock' : 'auto';
    }
    const baselineDiffMessage = service.backgroundAnalysisProgram.writeBaseline(
        baselineMode,
        true,
        results.diagnostics
    );
    if (baselineDiffMessage) {
        if (args.outputjson) {
            console.error(baselineDiffMessage);
        } else {
            console.info(baselineDiffMessage);
        }
    }
    // Sort all file diagnostics by the file URI so
    // we have a deterministic ordering.
    const fileDiagnostics = [...results.diagnostics].sort((a, b) =>
        a.fileUri.toString() < b.fileUri.toString() ? -1 : 1
    );
    const filteredDiagnostics = filterOutBaselinedDiagnostics(fileDiagnostics);

    const treatWarningsAsErrors =
        !!args.warnings ||
        filteredDiagnostics.some(
            (fileWithDiagnostics) =>
                fileWithDiagnostics.diagnostics.some(
                    (diagnostic) => diagnostic.category === DiagnosticCategory.Warning
                ) &&
                service.backgroundAnalysisProgram.configOptions.findExecEnvironment(fileWithDiagnostics.fileUri)
                    .diagnosticRuleSet.failOnWarnings
        );
    let errorCount = 0;
    let report: DiagnosticResult;
    if (args.outputjson) {
        report = reportDiagnosticsAsJson(
            filteredDiagnostics,
            minSeverityLevel,
            results.filesInProgram,
            results.elapsedTime
        );
    } else if (process.env['GITHUB_ACTIONS'] && !process.env['PYRIGHT_DISABLE_GITHUB_ACTIONS_OUTPUT']) {
        report = reportDiagnosticsAsGithubActionsCommands(
            filteredDiagnostics,
            minSeverityLevel,
            results.filesInProgram,
            results.elapsedTime
        );
    } else {
        printVersion(output);
        report = reportDiagnosticsAsText(filteredDiagnostics, minSeverityLevel);
    }
    if (args.gitlabcodequality) {
        writeFileSync(
            args.gitlabcodequality,
            JSON.stringify(
                createGitlabCodeQualityReport(
                    filteredDiagnostics,
                    minSeverityLevel,
                    results.filesInProgram,
                    results.elapsedTime
                )
            )
        );
    }
    errorCount += report.errorCount;
    if (treatWarningsAsErrors) {
        errorCount += report.warningCount;
    }
    return errorCount;
};

/**
 * checks for errors parsing config files and / or the baseline file and exits with a non-zero exit code
 * if there were any
 */
const checkForErrors = (exitStatus: Deferred<ExitStatus>, console: ConsoleInterface) => {
    if (console instanceof StandardConsole && console.errorWasLogged) {
        console.errorWasLogged = false;
        exitStatus.resolve(ExitStatus.ConfigFileParseError);
    }
};

async function runSingleThreaded(
    args: CommandLineOptions,
    options: PyrightCommandLineOptions,
    service: AnalyzerService,
    minSeverityLevel: SeverityLevel,
    output: ConsoleInterface
) {
    const watch = args.watch !== undefined;
    let typeStubTarget: ResolvedTypeStubTargetWithSources | undefined;

    const exitStatus = createDeferred<ExitStatus>();
    const reportTypeStubError = (error: unknown) => {
        const message = error instanceof Error ? error.message : '';
        console.error(`Error occurred when creating type stub: ${message}`);
        exitStatus.resolve(ExitStatus.FatalError);
    };

    service.setCompletionCallback((results) => {
        if (results.fatalErrorOccurred) {
            exitStatus.resolve(ExitStatus.FatalError);
            return;
        }

        const errorCount =
            args.createstub || args.verifytypes
                ? 0
                : outputResults(args, options, results, service, minSeverityLevel, output);

        checkForErrors(exitStatus, output);

        if (args.createstub) {
            try {
                try {
                    if (!typeStubTarget) {
                        throw new Error(`Import '${args.createstub}' could not be resolved`);
                    }
                    const plan = createTypeStubGenerationPlan(typeStubTarget);
                    const result = generateTypeStubFiles(
                        service.backgroundAnalysisProgram.program,
                        plan,
                        cancellationNone
                    );
                    writeGeneratedTypeStubFiles(service.fs, result.files);
                } finally {
                    service.dispose();
                }
                console.info(`Type stub was created for '${args.createstub}'`);
            } catch (err) {
                reportTypeStubError(err);
                return;
            }
            exitStatus.resolve(ExitStatus.NoErrors);
            return;
        }

        if (!args.outputjson) {
            if (!watch) {
                // Print the total time.
                timingStats.printSummary(output);
            }

            if (args.stats) {
                // Print the stats details.
                service.printStats();
                timingStats.printDetails(console);

                if (args.verbose) {
                    service.printDetailedAnalysisTimes();
                }
            }

            if (args.dependencies) {
                service.printDependencies(!!args.verbose);
            }
        }

        if (!watch) {
            exitStatus.resolve(errorCount > 0 ? ExitStatus.ErrorsReported : ExitStatus.NoErrors);
            return;
        } else if (!args.outputjson) {
            console.info('Watching for file changes...');
        }
    });

    // This will trigger the analyzer.
    service.setOptions(options);
    if (args.createstub) {
        try {
            typeStubTarget = resolveTypeStubTarget(
                service.getImportResolver(),
                service.getConfigOptions(),
                args.createstub
            );
            service.backgroundAnalysisProgram.setAllowedThirdPartyImports([args.createstub]);
            service.backgroundAnalysisProgram.setTrackedFiles([
                ...collectTypeStubSourceFileUris(service.fs, typeStubTarget, cancellationNone),
            ]);
        } catch (error) {
            service.dispose();
            reportTypeStubError(error);
            return exitStatus.promise;
        }
    }
    if (!watch) {
        service.enumerateSourceFiles(0);
    }

    return await exitStatus.promise;
}

// Almost every module needs these. A worker that waits for the parent binds them early.
const commonImports = [
    'import argparse, collections.abc, contextlib, dataclasses, enum, functools, json, os, pathlib, re, subprocess, sys',
    'import typing',
    'def main(argv: typing.Sequence[str]) -> dict[str, list[str]]:',
    '    files = [p.name for p in pathlib.Path(argv[0]).iterdir() if re.match(r"x", p.name)]',
    '    done = subprocess.run(argv, check=False, capture_output=True, text=True, encoding="utf-8")',
    '    return {os.fspath(argv[0]): files, "out": sorted(done.stdout.splitlines(), key=lambda s: len(s))}',
    '',
].join('\n');

function workerSetup(options: PyrightCommandLineOptions, tempFile: TempFile, warm: boolean) {
    return JSON.stringify({ action: 'setOptions', data: options, folder: tempFile.tmpdir().getFilePath(), warm });
}

function createPool(
    options: PyrightCommandLineOptions,
    service: AnalyzerService,
    workerCount: number,
    trackedFiles: string[],
    selected: number[],
    partial: boolean,
    journal: InputJournal
): AnalysisPool {
    // Keep adjacent modules on the same worker. Steal small batches from
    // busy workers as queues empty, then retain ownership across edits.
    // A short list arrives with the slowest file first. Hand it out one by one.
    const queues: number[][] = Array.from({ length: partial ? 1 : workerCount }, () => []);
    selected.forEach((file, i) => queues[Math.floor((i * queues.length) / selected.length)].push(file));
    queues.forEach((q) => q.reverse());
    const workers: ChildProcess[] = [];
    const latest = new Map<string, FileDiagnostics>();
    const close = () => workers.forEach((worker) => worker.kill());
    const setup = workerSetup(options, service.serviceProvider.get(ServiceKeys.tempFile), /* warm */ false);
    const track = JSON.stringify({ action: 'track', trackedFiles });
    try {
        workers.push(...takeSpareWorkers(workerCount));
        while (workers.length < workerCount) {
            const worker = fork(process.argv[1], ['worker', String(workers.length), getCodeCachePath()]);
            workers.push(worker);
            worker.on('error', () => worker.kill());
            worker.send(setup);
        }
        workers.forEach((worker) => worker.send(track));
    } catch (error) {
        close();
        throw error;
    }

    function request(worker: ChildProcess, action: string, data: number[] | string[]) {
        return new Promise<any>((resolve, reject) => {
            if (!worker.connected) {
                reject(new Error('Analysis worker disconnected'));
                return;
            }
            const cleanup = () => {
                worker.off('exit', failed);
                worker.off('error', failed);
                worker.off('message', received);
            };
            const failed = () => {
                cleanup();
                reject(new Error('Analysis worker failed'));
            };
            const received = (message: unknown) => {
                cleanup();
                try {
                    const result = JSON.parse(message as string);
                    if (result.action !== 'analysisResults') {
                        throw new Error('Invalid analysis worker response');
                    }
                    journal.merge(result.data.inputs);
                    resolve(result.data);
                } catch (error) {
                    reject(error);
                }
            };
            worker.once('exit', failed);
            worker.once('error', failed);
            worker.once('message', received);
            worker.send(JSON.stringify({ action, data }));
        });
    }

    async function diagnose(worker: ChildProcess, action: string, data: number[] | string[]) {
        const result = await request(worker, action, data);
        return result.diagnostics.map(FileDiagnostics.fromJsonObj) as FileDiagnostics[];
    }

    return {
        close,
        async inspect() {
            const results = await Promise.all(workers.map((worker) => request(worker, 'inspect', [])));
            const inspection: Inspection = { modules: [], costs: new Map() };
            for (const { modules, costs } of results) {
                inspection.modules.push(...modules);
                costs.forEach(([file, cost]: [string, number]) => inspection.costs.set(file, cost));
            }
            return inspection;
        },
        assertHealthy() {
            if (workers.some((worker) => !worker.connected)) {
                throw new Error('Analysis worker disconnected');
            }
        },
        async analyze(edits) {
            const batches = await Promise.all(
                workers.map(async (worker, index) => {
                    if (edits) {
                        return diagnose(
                            worker,
                            'refresh',
                            edits.map((uri) => uri.toString())
                        );
                    }
                    const diagnostics: FileDiagnostics[] = [];
                    for (let i = 0; i < queues.length; i++) {
                        const queue = queues[(index + i) % queues.length];
                        while (queue.length) {
                            const count = partial ? 1 : Math.min(16, Math.ceil(queue.length / workerCount));
                            diagnostics.push(
                                ...(await diagnose(worker, 'analyzeFiles', queue.splice(-count).reverse()))
                            );
                        }
                    }
                    return diagnostics;
                })
            );
            // On edits each worker sends only files whose diagnostics version
            // changed. An empty diagnostic list clears the previous error.
            for (const batch of batches) {
                for (const file of batch) {
                    latest.set(file.fileUri.key, file);
                }
            }
            return Array.from(latest.values());
        },
    };
}

// This is the message loop for a worker process used for
// multi-threaded analysis.
function runWorkerMessageLoop(workerNum: number) {
    let serviceProvider: ServiceProvider | undefined;
    let service: AnalyzerService | undefined;
    let fileSystem: PyrightFileSystem | undefined;

    let trackedFiles: Uri[] = [];
    const opened = new Set<string>();
    let version = 1;
    const journal = new InputJournal();
    // The parent receives each input once. Keep a record to describe the import graph.
    const history = new InputJournal();
    const drainJournal = () => {
        const inputs = journal.drain();
        inputs?.forEach(([op, file, hash]) => {
            history.forget(file);
            history.merge([[op, file, hash]]);
        });
        return inputs;
    };
    process.once('disconnect', () => process.exit(0));

    const sendMessageToParent = (message: string, data: any) => {
        process.send?.(JSON.stringify({ action: message, data: data }));
    };

    process.on('message', (message) => {
        let messageObj: any;

        try {
            messageObj = JSON.parse(message as string);
        } catch {
            console.error(`Invalid message from parent: ${message}`);
            return;
        }

        switch (messageObj.action) {
            case 'setOptions': {
                const options = new PyrightCommandLineOptions(process.cwd(), false);

                Object.keys(messageObj.data).forEach((key) => {
                    (options as any)[key] = messageObj.data[key];
                });

                let logLevel = LogLevel.Error;
                if (options.configSettings.verboseOutput) {
                    logLevel = LogLevel.Info;
                }

                const output = new StderrConsole(logLevel);
                const tempFile = new RealTempFile(messageObj.folder);
                fileSystem = new PyrightFileSystem(
                    journal.observe(createFromRealFileSystem(tempFile, output, new ChokidarFileWatcherProvider(output)))
                );

                serviceProvider = createServiceProvider(fileSystem, output, tempFile);
                service = new AnalyzerService('<default>', serviceProvider, {
                    console: output,
                    hostFactory: () => new FullAccessHost(serviceProvider!),
                    // Refresh service 2 seconds after the last library file change is detected.
                    libraryReanalysisTimeProvider: () => 2 * 1000,
                    shouldRunAnalysis: () => false,
                    skipScanningUserFiles: true,
                });

                // Workers receive one request at a time. The editor timer adds a delay
                // to each file and can emit unrelated completion callbacks.
                options.languageServerSettings.enableAmbientAnalysis = false;
                options.languageServerSettings.checkOnlyOpenFiles = true;
                service.setOptions(options);
                if (messageObj.warm) {
                    const uri = service.getConfigOptions().projectRoot.combinePaths('.pyrighter-warmup.py');
                    service.setFileOpened(uri, version, commonImports);
                    service.backgroundAnalysisProgram.program.analyzeFile(uri);
                }
                break;
            }

            case 'track': {
                if (!service) {
                    break;
                }
                trackedFiles = (messageObj.trackedFiles as string[]).map((path) => Uri.parse(path, serviceProvider!));
                service.backgroundAnalysisProgram.setTrackedFiles(trackedFiles);
                break;
            }

            case 'inspect': {
                if (service) {
                    const { modules, costs } = inspectProgram(service, history);
                    sendMessageToParent('analysisResults', { inputs: [], modules, costs: Array.from(costs) });
                    if (workerNum === 0) {
                        setImmediate(saveCodeCache);
                    }
                }
                break;
            }

            case 'refresh': {
                if (serviceProvider && fileSystem && service) {
                    const edits = (messageObj.data as string[]).map((path) => Uri.parse(path, serviceProvider!));
                    const program = service.backgroundAnalysisProgram.program;
                    version++;
                    for (const uri of edits) {
                        if (opened.has(uri.key)) {
                            if (fileSystem.statSync(uri).size > maxSourceFileSize) {
                                throw new Error('File larger than max');
                            }
                            service.updateOpenFileContents(uri, version, fileSystem.readFileSync(uri, 'utf8'));
                        }
                    }
                    program.markFilesDirty(edits, true);
                    program.analyze();
                    sendMessageToParent('analysisResults', {
                        inputs: drainJournal(),
                        diagnostics: program
                            .getDiagnostics(service.getConfigOptions(), true)
                            .filter((file) => opened.has(file.fileUri.key))
                            .map((file) => FileDiagnostics.toJsonObj(file)),
                    });
                }
                break;
            }

            case 'analyzeFiles': {
                if (serviceProvider && fileSystem && service) {
                    const batch: FileDiagnostics[] = [];
                    const program = service.backgroundAnalysisProgram.program;
                    for (const index of messageObj.data as number[]) {
                        const uri = trackedFiles[index];

                        // Check the file's length before attempting to read its full contents.
                        const fileStat = fileSystem.statSync(uri);
                        if (fileStat.size > maxSourceFileSize) {
                            console.error(
                                `File length of "${uri}" is ${fileStat.size} ` +
                                    `which exceeds the maximum supported file size of ${maxSourceFileSize}`
                            );
                            throw new Error('File larger than max');
                        }

                        const fileContents = fileSystem.readFileSync(uri, 'utf8');

                        opened.add(uri.key);
                        service.setFileOpened(uri, version, fileContents);
                        program.analyzeFile(uri);
                        batch.push(...program.getDiagnostics(service.getConfigOptions(), false, uri));
                    }
                    sendMessageToParent('analysisResults', {
                        inputs: drainJournal(),
                        diagnostics: batch.map((file) => FileDiagnostics.toJsonObj(file)),
                    });
                }
                break;
            }
        }
    });
}

function verifyPackageTypes(
    serviceProvider: ServiceProvider,
    packageName: string,
    options: PyrightCommandLineOptions,
    outputJson: boolean,
    minSeverityLevel: SeverityLevel,
    ignoreUnknownTypesFromImports: boolean
): ExitStatus {
    try {
        const host = new FullAccessHost(serviceProvider);
        const verifier = new PackageTypeVerifier(
            serviceProvider,
            host,
            options,
            packageName,
            ignoreUnknownTypesFromImports
        );
        const report = verifier.verify();
        const jsonReport = buildTypeCompletenessReport(packageName, report, minSeverityLevel);

        if (outputJson) {
            console.info(JSON.stringify(jsonReport, /* replacer */ undefined, 4));
        } else {
            printTypeCompletenessReportText(jsonReport, !!options.configSettings.verboseOutput);
        }

        return jsonReport.typeCompleteness!.completenessScore < 1 ? ExitStatus.ErrorsReported : ExitStatus.NoErrors;
    } catch (err) {
        let errMessage = '';
        if (err instanceof Error) {
            errMessage = ': ' + err.message;
        }

        console.error(`Error occurred when verifying types: ` + errMessage);
        return ExitStatus.FatalError;
    }
}

function accumulateReportDiagnosticStats(diag: PyrightJsonDiagnostic, report: PyrightJsonResults) {
    if (diag.severity === 'error') {
        report.summary.errorCount++;
    } else if (diag.severity === 'warning') {
        report.summary.warningCount++;
    } else if (diag.severity === 'information') {
        report.summary.informationCount++;
    }
}

function buildTypeCompletenessReport(
    packageName: string,
    completenessReport: PackageTypeReport,
    minSeverityLevel: SeverityLevel
): PyrightJsonResults {
    const report: PyrightJsonResults = {
        version,
        time: Date.now().toString(),
        generalDiagnostics: [],
        summary: {
            filesAnalyzed: completenessReport.modules.size,
            errorCount: 0,
            warningCount: 0,
            informationCount: 0,
            timeInSec: timingStats.getTotalDuration(),
        },
    };

    // Add the general diagnostics.
    completenessReport.generalDiagnostics.forEach((diag) => {
        const jsonDiag = convertDiagnosticToJson(undefined, undefined, diag);
        if (isDiagnosticIncluded(jsonDiag.severity, minSeverityLevel)) {
            report.generalDiagnostics.push(jsonDiag);
        }
        accumulateReportDiagnosticStats(jsonDiag, report);
    });

    report.typeCompleteness = {
        packageName,
        packageRootDirectory: completenessReport.packageRootDirectoryUri?.getFilePath(),
        moduleName: completenessReport.moduleName,
        moduleRootDirectory: completenessReport.moduleRootDirectoryUri?.getFilePath(),
        ignoreUnknownTypesFromImports: completenessReport.ignoreExternal,
        pyTypedPath: completenessReport.pyTypedPathUri?.getFilePath(),
        exportedSymbolCounts: {
            withKnownType: 0,
            withAmbiguousType: 0,
            withUnknownType: 0,
        },
        otherSymbolCounts: {
            withKnownType: 0,
            withAmbiguousType: 0,
            withUnknownType: 0,
        },
        missingFunctionDocStringCount: completenessReport.missingFunctionDocStringCount,
        missingClassDocStringCount: completenessReport.missingClassDocStringCount,
        missingDefaultParamCount: completenessReport.missingDefaultParamCount,
        completenessScore: 0,
        modules: [],
        symbols: [],
    };

    // Add the modules.
    completenessReport.modules.forEach((module) => {
        const jsonModule: PyrightPublicModuleReport = {
            name: module.name,
        };

        report.typeCompleteness!.modules.push(jsonModule);
    });

    // Add the symbols.
    completenessReport.symbols.forEach((symbol) => {
        const diagnostics: PyrightJsonDiagnostic[] = [];

        // Convert and filter the diagnostics.
        symbol.diagnostics.forEach((diag) => {
            const jsonDiag = convertDiagnosticToJson(diag.uri, diag.cell, diag.diagnostic);
            if (isDiagnosticIncluded(jsonDiag.severity, minSeverityLevel)) {
                diagnostics.push(jsonDiag);
            }
        });

        const jsonSymbol: PyrightPublicSymbolReport = {
            category: PackageTypeVerifier.getSymbolCategoryString(symbol.category),
            name: symbol.fullName,
            referenceCount: symbol.referenceCount,
            isExported: symbol.isExported,
            isTypeKnown: symbol.typeKnownStatus === TypeKnownStatus.Known,
            isTypeAmbiguous: symbol.typeKnownStatus === TypeKnownStatus.Ambiguous,
            diagnostics,
        };

        const alternateNames = completenessReport.alternateSymbolNames.get(symbol.fullName);
        if (alternateNames) {
            jsonSymbol.alternateNames = alternateNames;
        }

        report.typeCompleteness!.symbols.push(jsonSymbol);

        // Accumulate counts for report.
        if (symbol.typeKnownStatus === TypeKnownStatus.Known) {
            if (symbol.isExported) {
                report.typeCompleteness!.exportedSymbolCounts.withKnownType++;
            } else {
                report.typeCompleteness!.otherSymbolCounts.withKnownType++;
            }
        } else if (symbol.typeKnownStatus === TypeKnownStatus.Ambiguous) {
            if (symbol.isExported) {
                report.typeCompleteness!.exportedSymbolCounts.withAmbiguousType++;
            } else {
                report.typeCompleteness!.otherSymbolCounts.withAmbiguousType++;
            }
        } else {
            if (symbol.isExported) {
                report.typeCompleteness!.exportedSymbolCounts.withUnknownType++;
            } else {
                report.typeCompleteness!.otherSymbolCounts.withUnknownType++;
            }
        }
    });

    const unknownSymbolCount = report.typeCompleteness.exportedSymbolCounts.withUnknownType;
    const ambiguousSymbolCount = report.typeCompleteness.exportedSymbolCounts.withAmbiguousType;
    const knownSymbolCount = report.typeCompleteness.exportedSymbolCounts.withKnownType;
    const totalSymbolCount = unknownSymbolCount + ambiguousSymbolCount + knownSymbolCount;

    if (totalSymbolCount > 0) {
        report.typeCompleteness!.completenessScore = knownSymbolCount / totalSymbolCount;
    }

    return report;
}

function printTypeCompletenessReportText(results: PyrightJsonResults, verboseOutput: boolean) {
    const completenessReport = results.typeCompleteness!;

    console.info(`Module name: "${completenessReport.moduleName}"`);
    if (completenessReport.packageRootDirectory !== undefined) {
        console.info(`Package directory: "${completenessReport.packageRootDirectory}"`);
    }
    if (completenessReport.moduleRootDirectory !== undefined) {
        console.info(`Module directory: "${completenessReport.moduleRootDirectory}"`);
    }

    if (completenessReport.pyTypedPath !== undefined) {
        console.info(`Path of py.typed file: "${completenessReport.pyTypedPath}"`);
    }

    // Print list of public modules.
    if (completenessReport.modules.length > 0) {
        console.info('');
        console.info(`Public modules: ${completenessReport.modules.length}`);
        completenessReport.modules.forEach((module) => {
            console.info(`   ${module.name}`);
        });
    }

    // Print list of all symbols.
    if (completenessReport.symbols.length > 0 && verboseOutput) {
        console.info('');
        console.info(`Exported symbols: ${completenessReport.symbols.filter((sym) => sym.isExported).length}`);
        completenessReport.symbols.forEach((symbol) => {
            if (symbol.isExported) {
                const refCount = symbol.referenceCount > 1 ? ` (${symbol.referenceCount} references)` : '';
                console.info(`   ${symbol.name}${refCount}`);
            }
        });

        console.info('');
        console.info(`Other referenced symbols: ${completenessReport.symbols.filter((sym) => !sym.isExported).length}`);
        completenessReport.symbols.forEach((symbol) => {
            if (!symbol.isExported) {
                const refCount = symbol.referenceCount > 1 ? ` (${symbol.referenceCount} references)` : '';
                console.info(`   ${symbol.name}${refCount}`);
            }
        });
    }

    // Print all the general diagnostics.
    results.generalDiagnostics.forEach((diag) => {
        logDiagnosticToConsole(diag);
    });

    // Print all the symbol-specific diagnostics.
    console.info('');
    console.info(`Symbols used in public interface:`);
    results.typeCompleteness!.symbols.forEach((symbol) => {
        let diagnostics = symbol.diagnostics;
        if (!verboseOutput) {
            diagnostics = diagnostics.filter((diag) => diag.severity === 'error');
        }
        if (diagnostics.length > 0) {
            console.info(`${symbol.name}`);
            diagnostics.forEach((diag) => {
                logDiagnosticToConsole(diag);
            });
        }
    });

    // Print other stats.
    console.info('');
    console.info(
        `Symbols exported by "${completenessReport.packageName}": ${
            completenessReport.exportedSymbolCounts.withKnownType +
            completenessReport.exportedSymbolCounts.withAmbiguousType +
            completenessReport.exportedSymbolCounts.withUnknownType
        }`
    );
    console.info(`  With known type: ${completenessReport.exportedSymbolCounts.withKnownType}`);
    console.info(`  With ambiguous type: ${completenessReport.exportedSymbolCounts.withAmbiguousType}`);
    console.info(`  With unknown type: ${completenessReport.exportedSymbolCounts.withUnknownType}`);
    if (completenessReport.ignoreUnknownTypesFromImports) {
        console.info(`    (Ignoring unknown types imported from other packages)`);
    }
    console.info('');
    console.info(
        `Other symbols referenced but not exported by "${completenessReport.packageName}": ${
            completenessReport.otherSymbolCounts.withKnownType +
            completenessReport.otherSymbolCounts.withAmbiguousType +
            completenessReport.otherSymbolCounts.withUnknownType
        }`
    );
    console.info(`  With known type: ${completenessReport.otherSymbolCounts.withKnownType}`);
    console.info(`  With ambiguous type: ${completenessReport.otherSymbolCounts.withAmbiguousType}`);
    console.info(`  With unknown type: ${completenessReport.otherSymbolCounts.withUnknownType}`);
    console.info('');
    console.info(`Symbols without documentation:`);
    console.info(`  Functions without docstring: ${completenessReport.missingFunctionDocStringCount}`);
    console.info(`  Functions without default param: ${completenessReport.missingDefaultParamCount}`);
    console.info(`  Classes without docstring: ${completenessReport.missingClassDocStringCount}`);
    console.info('');
    console.info(`Type completeness score: ${Math.round(completenessReport.completenessScore * 1000) / 10}%`);
    console.info('');
    console.info(`Completed in ${results.summary.timeInSec}sec`);
    console.info('');
}

function printUsage() {
    console.info(`${toolName} - ${slogan}`);
    console.info(
        'Usage: ' +
            toolName +
            ' [options] files...\n' +
            '  Options:\n' +
            '  --createstub <IMPORT>              Create type stub file(s) for import\n' +
            '  --dependencies                     Emit import dependency information\n' +
            '  -h,--help                          Show this help message\n' +
            '  --ignoreexternal                   Ignore external imports for --verifytypes\n' +
            '  --level <LEVEL>                    Minimum diagnostic level (error or warning)\n' +
            '  --outputjson                       Output results in JSON format\n' +
            '  --gitlabcodequality <FILE>         Output results to a gitlab code quality report\n' +
            '  --writebaseline                    Write new errors to the baseline file\n' +
            '  --baselinefile <FILE>              Path to the baseline file to be used\n' +
            '  -p,--project <FILE OR DIRECTORY>   Use the configuration file at this location\n' +
            '  --pythonplatform <PLATFORM>        Analyze for a specific platform (Darwin, Linux, Windows, iOS, Android)\n' +
            '  --pythonpath <FILE>                Path to the Python interpreter\n' +
            '  --pythonversion <VERSION>          Analyze for a specific version (3.3, 3.4, etc.)\n' +
            '  --skipunannotated                  Skip analysis of functions with no type annotations\n' +
            '  --stats                            Print detailed performance stats\n' +
            '  -t,--typeshedpath <DIRECTORY>      Use typeshed type stubs at this location\n' +
            '  --daemon-stop                      Stop servers here (checks automatically start a required daemon)\n' +
            '  --threads <optional COUNT>         Use separate threads to parallelize type checking (default: auto, up to 8; use 1 to disable)\n' +
            '  -v,--venvpath <DIRECTORY>          Directory that contains virtual environments\n' +
            '  --verbose                          Emit verbose diagnostics\n' +
            '  --verifytypes <PACKAGE>            Verify type completeness of a py.typed package\n' +
            '  --version                          Print pyrighter version and exit\n' +
            '  --warnings                         Use exit code of 1 if warnings are reported\n' +
            '  -w,--watch                         Continue to run and watch for changes\n' +
            '  -                                  Read files from stdin\n'
    );
}

function printVersion(console: ConsoleInterface) {
    console.info(`${toolName} ${pyrighterVersion} (basedpyright ${version}) - ${slogan}`);
    // eslint-disable-next-line @typescript-eslint/no-var-requires
    console.info(`based on pyright ${require('../package.json').version}`);
}

function reportDiagnosticsAsJsonWithoutLogging(
    fileDiagnostics: readonly FileDiagnostics[],
    minSeverityLevel: SeverityLevel,
    filesInProgram: number,
    timeInSec: number
): PyrightJsonResults {
    const report: PyrightJsonResults = {
        version,
        time: Date.now().toString(),
        generalDiagnostics: [],
        summary: {
            filesAnalyzed: filesInProgram,
            errorCount: 0,
            warningCount: 0,
            informationCount: 0,
            timeInSec,
        },
    };

    fileDiagnostics.forEach((fileDiag) => {
        fileDiag.diagnostics.forEach((diag) => {
            if (
                diag.category === DiagnosticCategory.Error ||
                diag.category === DiagnosticCategory.Warning ||
                diag.category === DiagnosticCategory.Information
            ) {
                const jsonDiag = convertDiagnosticToJson(fileDiag.fileUri, fileDiag.cell, diag);
                if (isDiagnosticIncluded(jsonDiag.severity, minSeverityLevel)) {
                    report.generalDiagnostics.push(jsonDiag);
                }

                accumulateReportDiagnosticStats(jsonDiag, report);
            }
        });
    });

    return report;
}

const pyrightJsonResultsToDiagnosticResult = (report: PyrightJsonResults): DiagnosticResult => ({
    errorCount: report.summary.errorCount,
    warningCount: report.summary.warningCount,
    informationCount: report.summary.informationCount,
    diagnosticCount: report.summary.errorCount + report.summary.warningCount + report.summary.informationCount,
});

const reportDiagnosticsAsJson = (
    fileDiagnostics: readonly FileDiagnostics[],
    minSeverityLevel: SeverityLevel,
    filesInProgram: number,
    timeInSec: number
): DiagnosticResult => {
    const result = reportDiagnosticsAsJsonWithoutLogging(fileDiagnostics, minSeverityLevel, filesInProgram, timeInSec);

    // Output a blank line to help tools that are attempting to parse the
    // JSON output when used in watch mode.
    console.info('');

    console.info(JSON.stringify(result, /* replacer */ undefined, 4));
    return pyrightJsonResultsToDiagnosticResult(result);
};

function isDiagnosticIncluded(diagSeverity: SeverityLevel, minSeverityLevel: SeverityLevel) {
    // Errors are always included.
    if (diagSeverity === 'error') {
        return true;
    }

    // Warnings are included only if the min severity level is below error.
    if (diagSeverity === 'warning') {
        return minSeverityLevel !== 'error';
    }

    // Informations are included only if the min severity level is 'information'.
    return minSeverityLevel === 'information';
}

function convertDiagnosticCategoryToSeverity(category: DiagnosticCategory): SeverityLevel {
    switch (category) {
        case DiagnosticCategory.Error:
            return 'error';

        case DiagnosticCategory.Warning:
            return 'warning';

        case DiagnosticCategory.Information:
            return 'information';

        default:
            fail('Unexpected diagnostic category');
    }
}

function convertDiagnosticToJson(
    fileUri: Uri | undefined,
    cell: number | undefined,
    diag: Diagnostic
): PyrightJsonDiagnostic {
    return {
        file: fileUri?.getFilePath() ?? '',
        cell,
        severity: convertDiagnosticCategoryToSeverity(diag.category),
        message: diag.message,
        range: isEmptyRange(diag.range) ? undefined : diag.range,
        rule: diag.getRule(),
    };
}

const printDiagnosticSummary = (result: DiagnosticResult) => {
    console.info(
        [
            pluralize(result.errorCount, 'error'),
            pluralize(result.warningCount, 'warning'),
            // we use the word "notes" instead because "informations" sounds dumb
            pluralize(result.informationCount, 'note'),
        ].join(', ')
    );
};

function reportDiagnosticsAsText(
    fileDiagnostics: readonly FileDiagnostics[],
    minSeverityLevel: SeverityLevel
): DiagnosticResult {
    let errorCount = 0;
    let warningCount = 0;
    let informationCount = 0;

    fileDiagnostics.forEach((fileDiagnostics) => {
        // Don't report unused code or deprecated diagnostics.
        const fileErrorsAndWarnings = fileDiagnostics.diagnostics.filter(
            (diag) =>
                diag.category !== DiagnosticCategory.Hint &&
                isDiagnosticIncluded(convertDiagnosticCategoryToSeverity(diag.category), minSeverityLevel)
        );

        if (fileErrorsAndWarnings.length > 0) {
            fileErrorsAndWarnings.forEach((diag, index) => {
                const jsonDiag = convertDiagnosticToJson(fileDiagnostics.fileUri, fileDiagnostics.cell, diag);
                if (index === 0) {
                    // only log this once per file. this is only in the for loop because we need to get the cell index from one of the diagnostics
                    console.info(
                        fileDiagnostics.fileUri.toUserVisibleString() +
                            (jsonDiag.cell === undefined ? '' : ` - cell ${jsonDiag.cell + 1}`)
                    );
                }
                logDiagnosticToConsole(jsonDiag);

                if (diag.category === DiagnosticCategory.Error) {
                    errorCount++;
                } else if (diag.category === DiagnosticCategory.Warning) {
                    warningCount++;
                } else if (diag.category === DiagnosticCategory.Information) {
                    informationCount++;
                }
            });
        }
    });

    const result = {
        errorCount,
        warningCount,
        informationCount,
        diagnosticCount: errorCount + warningCount + informationCount,
    };
    printDiagnosticSummary(result);
    return result;
}

/**
 * copied from {@link https://github.com/jakebailey/pyright-action}, where it says it was copied from here,
 * but it seems to have been heavily modified so i'm copying it back
 */
const diagnosticToString = (diagnostic: PyrightJsonDiagnostic, forCommand: boolean): string => {
    let message = '';
    if (!forCommand) {
        if (diagnostic.file) {
            message += `${diagnostic.file}:`;
        }
        if (diagnostic.range && !isEmptyRange(diagnostic.range)) {
            message += `${diagnostic.range.start.line + 1}:${diagnostic.range.start.character + 1} -`;
        }
        message += ` ${diagnostic.severity}: `;
    }

    message += diagnostic.message;

    if (diagnostic.rule) {
        message += ` (${diagnostic.rule})`;
    }

    return message;
};

/**
 * if it's a notebook we have no easy way to figure out what line the diagnostic is on in the raw json,
 * so we just put them all on the first line
 */
const convertDiagnosticsForCiOutput = (generalDiagnostics: readonly PyrightJsonDiagnostic[]): PyrightJsonDiagnostic[] =>
    generalDiagnostics.map((diagnostic) => {
        if (diagnostic.cell === undefined) {
            return diagnostic;
        } else {
            const position: Position = { line: 0, character: 0 };
            return { ...diagnostic, range: { start: position, end: position } };
        }
    });

const reportDiagnosticsAsGithubActionsCommands = (
    fileDiagnostics: readonly FileDiagnostics[],
    minSeverityLevel: SeverityLevel,
    filesInProgram: number,
    timeInSec: number
): DiagnosticResult => {
    const report = reportDiagnosticsAsJsonWithoutLogging(fileDiagnostics, minSeverityLevel, filesInProgram, timeInSec);
    for (const diagnostic of convertDiagnosticsForCiOutput(report.generalDiagnostics)) {
        process.stdout.write(diagnosticToString(diagnostic, /* forCommand */ false) + os.EOL);

        if (!isDiagnosticIncluded(diagnostic.severity, minSeverityLevel)) {
            continue;
        }

        if (diagnostic.severity === 'information') {
            continue;
        }

        const line = diagnostic.range?.start.line ?? 0;
        const col = diagnostic.range?.start.character ?? 0;
        const message = diagnosticToString(diagnostic, /* forCommand */ true);

        // This is technically a log line and duplicates the core.info above,
        // but we want to have the below look nice in commit comments.
        command.issueCommand(
            diagnostic.severity,
            {
                file: diagnostic.file,
                line: line + 1,
                col: col + 1,
            },
            message
        );
    }

    const result = pyrightJsonResultsToDiagnosticResult(report);
    if (result.errorCount !== 0) {
        process.exitCode = ExitStatus.ErrorsReported;
        command.issueCommand('error', {}, pluralize(result.errorCount, 'error', 'errors'));
    }
    printDiagnosticSummary(result);
    return result;
};

const createGitlabCodeQualityReport = (
    fileDiagnostics: readonly FileDiagnostics[],
    minSeverityLevel: SeverityLevel,
    filesInProgram: number,
    timeInSec: number
) => {
    const report = reportDiagnosticsAsJsonWithoutLogging(fileDiagnostics, minSeverityLevel, filesInProgram, timeInSec);
    return convertDiagnostics(convertDiagnosticsForCiOutput(report.generalDiagnostics), path.resolve('.'));
};

function logDiagnosticToConsole(diag: PyrightJsonDiagnostic, prefix = '  ') {
    let message = prefix;
    if (diag.file) {
        message += `${diag.file}:`;
    }
    if (diag.cell !== undefined) {
        message += chalk.yellow(`${diag.cell + 1}`) + ':';
    }
    if (diag.range && !isEmptyRange(diag.range)) {
        message +=
            chalk.yellow(`${diag.range.start.line + 1}`) +
            ':' +
            chalk.yellow(`${diag.range.start.character + 1}`) +
            ' - ';
    } else {
        message += ' ';
    }

    const [firstLine, ...remainingLines] = diag.message.split('\n');

    message +=
        diag.severity === 'error'
            ? chalk.red('error')
            : diag.severity === 'warning'
            ? chalk.cyan('warning')
            : chalk.blue('information');
    message += `: ${firstLine}`;
    if (remainingLines.length > 0) {
        message += '\n' + prefix + remainingLines.join('\n' + prefix);
    }

    if (diag.rule) {
        message += chalk.gray(` (${diag.rule})`);
    }

    console.info(message);
}

function parseThreadsArgValue(input: string | null): any {
    if (input === null || input === 'auto') {
        return null;
    }

    const value = parseInt(input, 10);
    if (isNaN(value) || value < 1) {
        throw new Error(`'${input}' is not a valid value for --threads; specify a positive integer or 'auto'`);
    }

    return value;
}

// Increase the default stack trace limit from 16 to 64 to help diagnose
// crashes with deep stack traces.
Error.stackTraceLimit = 64;

export async function main() {
    await initializeDependencies();

    // Is this a worker process for multi-threaded analysis?
    if (process.send && process.argv[2] === 'worker') {
        const workerNumber = parseInt(process.argv[3]);
        runWorkerMessageLoop(workerNumber);
        return;
    }

    if (process.argv[2] === '--internal-pyrighter-server') {
        await serve(processArgs);
        return;
    }
    process.exitCode = await processArgs();
    // Don't call process.exit; stdout may not have been flushed which can break readers.
    // https://github.com/nodejs/node/issues/6379
    // https://github.com/nodejs/node/issues/6456
    // https://github.com/nodejs/node/issues/19218
}
