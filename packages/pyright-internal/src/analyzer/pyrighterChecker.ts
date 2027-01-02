/*
 * pyrighterChecker.ts
 *
 * pyrighter's own diagnostic rules -- "more right than pyright".
 * https://github.com/forge-ci/pyrighter
 *
 * Every rule here comes from real-world anti-hazard policies across the estate
 * (meta issue forge-ci/pyrighter#8, Slices A-D: #9-#12). All logic lives in this
 * file so pulling in upstream basedpyright changes causes minimal conflicts;
 * checker.ts only calls `PyrighterChecker.check` once per file.
 *
 *   reportSysPathMutation        sys.path mutations & site.addsitedir(...)
 *   reportArgparseNamespace  raw CLI namespaces outside typed parsing functions
 *   reportDictRecord             bare dicts, untyped/wire bags, hetero/nested dicts,
 *                                struct bag fields, record literals, dict(k=v, ...)
 *   reportTupleRecord            fixed-length positional tuples used as records
 *   reportStringlyTyped          first-party str compared against closed-set tags
 *   reportStringlyTypedField     closed-set str fields on dataclass/NamedTuple/TypedDict
 *   reportEnumValueLeakage       first-party Enum .value / .name reads outside edges
 *   reportStringLiteralUnion     Literal["a", "b", ...] closed sets outside edges
 *   reportStrEnum                StrEnum / (str, Enum) subclasses & str comparisons
 *   reportUntypedDictAccess      untyped string-keyed [], .get/.pop/.setdefault/in/.update
 *   reportDataclassErasure       dataclasses.asdict() erasing dataclasses into dicts
 *   reportUntypedDeserializer    json.loads / yaml.safe_load / tomllib.loads outside typed edges
 *   reportEdgeBagReturn          edge/serializer functions returning untyped bags
 *   reportUntypedObjectSignature opt-in ban on `object` in non-edge signatures
 *   reportKeyboardInterruptHandling
 *                                swallowed KeyboardInterrupt / bare except / BaseException & KBI003
 *   reportBroadExceptWithoutKeyboardInterrupt
 *                                opt-in FastLED KBI001 (except Exception without KBI sibling)
 *   reportSubprocessEncoding     text-mode subprocess / RunningProcess without explicit encoding=
 *   reportOsSystemCall           os.system / os.popen
 *   reportSpaceJoinCliArgs       " ".join(...) on CLI argument/flag sequences
 *   reportTestImportlibReload    importlib.reload(...) inside test files
 *   reportFileTooLong            file line count limit (default 1500 warn / 2000 error)
 */

import { defaultPyrighterOptions, DiagnosticLevel, PyrighterOptions } from '../common/configOptions';
import { DiagnosticRule } from '../common/diagnosticRules';
import { convertOffsetToPosition, convertOffsetsToRange } from '../common/positionUtils';
import { Range, TextRange } from '../common/textRange';
import { Uri } from '../common/uri/uri';
import { LocMessage } from '../localization/localize';
import {
    ArgCategory,
    AssignmentNode,
    AugmentedAssignmentNode,
    BinaryOperationNode,
    CallNode,
    ClassNode,
    DelNode,
    DictionaryNode,
    ExceptNode,
    ExpressionNode,
    FunctionNode,
    IfNode,
    ImportAsNode,
    ImportFromNode,
    IndexNode,
    MatchNode,
    MemberAccessNode,
    ModuleNode,
    NameNode,
    ParseNode,
    ParseNodeType,
    PatternAtomNode,
    RaiseNode,
    ReturnNode,
    TernaryNode,
    TryNode,
    TypeAliasNode,
    TypeAnnotationNode,
    YieldNode,
} from '../parser/parseNodes';
import { ModuleImport } from '../parser/parser';
import { KeywordType, OperatorType } from '../parser/tokenizerTypes';
import { AnalyzerFileInfo } from './analyzerFileInfo';
import { DynamicAttributeChecker } from './dynamicAttributeChecker';
import * as ParseTreeUtils from './parseTreeUtils';
import { ParseTreeWalker } from './parseTreeWalker';
import { getScopeForNode } from './scopeUtils';
import { isStubFile } from './sourceMapper';
import { TyParityChecker } from './tyParityChecker';
import { TypeEvaluator } from './typeEvaluatorTypes';
import {
    ClassType,
    isAnyOrUnknown,
    isClass,
    isClassInstance,
    isFunction,
    isInstantiableClass,
    isModule,
    isOverloaded,
    isTypeVar,
    isUnion,
    OverloadedType,
    Type,
} from './types';
import { isTupleClass, isUnboundedTupleClass } from './typeUtils';

/**
 * Wire-boundary type aliases (JSON / TOML / YAML documents). Permitted ONLY on
 * inputs/locals of valid typed parse edges or inside declared edge-helper modules.
 */
export const boundaryTypeAliases: ReadonlySet<string> = new Set([
    'JsonValue',
    'JsonObject',
    'JsonDict',
    'JSON',
    'TomlValue',
    'TomlDict',
    'YamlValue',
]);

function isNamespace(type: Type | undefined): boolean {
    if (type && isUnion(type)) {
        return type.priv.subtypes.some(isNamespace);
    }
    return (
        !!type &&
        isClassInstance(type) &&
        type.shared.mro.some((base) => isClass(base) && base.shared.fullName === 'argparse.Namespace')
    );
}

function containsNamespace(type: Type | undefined, seen?: Set<Type>): boolean {
    if (!type || seen?.has(type)) {
        return false;
    }
    if (isClassInstance(type)) {
        if (isNamespace(type)) {
            return true;
        }
        if (!type.priv.tupleTypeArgs && !type.priv.typeArgs) {
            return false;
        }
    } else if (!isUnion(type)) {
        return false;
    }
    seen ??= new Set<Type>();
    seen.add(type);
    if (isUnion(type)) {
        return type.priv.subtypes.some((part) => containsNamespace(part, seen));
    }
    return (
        !!type.priv.tupleTypeArgs?.some((arg) => containsNamespace(arg.type, seen)) ||
        !!type.priv.typeArgs?.some((arg) => containsNamespace(arg, seen))
    );
}

function isArgumentRecord(type: Type): boolean {
    if (isUnion(type)) {
        return type.priv.subtypes.every(isArgumentRecord);
    }
    if (isTypeVar(type) && type.shared.isSynthesizedSelf && type.shared.boundType) {
        return isArgumentRecord(type.shared.boundType);
    }
    return (
        isClassInstance(type) &&
        !isNamespace(type) &&
        (ClassType.isDataClass(type) || ClassType.isNamedTupleClass(type))
    );
}

const dictLikeClasses = ['dict', 'Dict', 'Mapping', 'MutableMapping', 'defaultdict', 'DefaultDict', 'OrderedDict'];
const sysPathMutators = new Set(['insert', 'append', 'extend', 'remove', 'pop', 'clear']);
const DEFAULT_KBI_HANDLERS = new Set([
    'handle_keyboard_interrupt',
    'handle_keyboard_interrupt_properly',
    'notify_main_thread',
    'interrupt_main',
]);
const DEFAULT_MISPLACED_KBI_HELPERS = new Set([
    'handle_keyboard_interrupt',
    'handle_keyboard_interrupt_properly',
    'notify_main_thread',
]);
const KBI_HANDLER_NAME_RE = /(keyboard_interrupt|interrupt_main)/i;
const KBI_HELPER_DEF_RE = /(keyboard_interrupt|notify_main_thread)/i;
const SUBPROCESS_TEXT_CALLS = new Set([
    'subprocess.run',
    'subprocess.Popen',
    'subprocess.check_output',
    'subprocess.check_call',
    'subprocess.call',
]);
const OS_SYSTEM_CALLS = new Set(['os.system', 'os.popen', 'posix.system', 'nt.system']);
const CLI_ARG_NAME_RE = /(^|_)(args|argv|cmd|command|flags)$/i;

const DEFAULT_DESERIALIZERS = new Set([
    'json.loads',
    'json.load',
    'yaml.safe_load',
    'yaml.load',
    'yaml.full_load',
    'yaml.unsafe_load',
    'yaml.safe_load_all',
    'yaml.load_all',
    'yaml.full_load_all',
    'tomllib.loads',
    'tomllib.load',
    'tomli.loads',
    'tomli.load',
]);

const EDGE_MARKER_RE = /#\s*(?:pyrighter|stringly|typing):\s*edge(?:\b|$)(?:\s*(.*))?/;
const EDGE_HELPER_MODULE_RE = /#\s*pyrighter:\s*edge-helper(?:\b|$)/;
const QUOTED_ALTERNATIVES_RE = /#.*?(["'][^"']+["'].*?){2,}/;
const CLOSED_SET_FIELD_RE =
    /(^|_)(mode|kind|state|status|phase|tier|policy|outcome|result|verdict|trust|severity|class_name|runtime|action|role|actor|source|disposition|attendance|scope|basis)$/;
const CLOSED_SET_NAME_RE =
    /(^|_)(mode|kind|state|status|phase|tier|policy|outcome|result|verdict|trust|severity|class_name|runtime|action|role|actor|source|disposition|attendance|scope|basis|event|backend|layer|lane|provider|origin)$/;

const WORKFLOW_CI_PATH_RE = /(^|\/)(\.github\/scripts|\.github\/actions|ci|ci_lint)\//;
const WORKFLOW_PLAN_FILE_RE = /(_plan|_workflow_spec|workflow_dsl|workflow_plan_dsl)\.py$/;
const TEST_FILE_BASENAME_RE = /(^|\/)(?:test_[^/]*\.py|[^/]*_test\.py|conftest\.py)$/;
const TEST_DIR_SEGMENT_RE = /(^|\/)tests\/(?!samples\/)/;

export function isTestFileUri(uri: Uri, rootUri?: Uri): boolean {
    const normalizedPath = uri.getPath().replace(/\\/g, '/');
    const normalizedRoot = rootUri ? rootUri.getPath().replace(/\\/g, '/') : '';
    const rel =
        normalizedRoot && normalizedPath.startsWith(normalizedRoot)
            ? normalizedPath.slice(normalizedRoot.length)
            : normalizedPath;
    return TEST_FILE_BASENAME_RE.test(rel) || TEST_DIR_SEGMENT_RE.test(rel);
}

/**
 * Slice D (#7, #9): returns true when a file imports a typed workflow DSL module
 * (`ci_lint.workflow_dsl`, `workflow_plan_dsl`, `workflow_dsl`) or is a CI-scoped
 * workflow planner / spec file. Test modules are never auto-elevated.
 */
export function isWorkflowDslModule(uri: Uri, importedModules: readonly ModuleImport[], rootUri?: Uri): boolean {
    if (isTestFileUri(uri, rootUri)) {
        return false;
    }
    for (const imp of importedModules) {
        const parts = imp.nameParts;
        if (parts.length === 0) {
            continue;
        }
        const last = parts[parts.length - 1];
        if (last === 'workflow_dsl' || last === 'workflow_plan_dsl') {
            return true;
        }
    }
    const normalizedPath = uri.getPath().replace(/\\/g, '/');
    return WORKFLOW_CI_PATH_RE.test(normalizedPath) && WORKFLOW_PLAN_FILE_RE.test(normalizedPath);
}

interface FuncState {
    name: string;
    isParseEdge: boolean;
    isArgparseEdge: boolean;
    isStringlyEdge: boolean;
    isSerializer: boolean;
    hasTypedReturn: boolean;
    isDunderRepr: boolean;
}

interface StringComparisonSite {
    node: ExpressionNode;
    name: string;
}

interface StringComparisonGroup {
    shortName: string;
    isLiteralUnion: boolean;
    hasMultiTagContainer: boolean;
    literals: Set<string>;
    sites: StringComparisonSite[];
}

export class PyrighterChecker extends ParseTreeWalker {
    private readonly _options: PyrighterOptions;
    private readonly _lines: string[];
    private readonly _isTestFile: boolean;
    private readonly _checkDomainRules: boolean;
    private readonly _isEdgeHelperModule: boolean;
    private readonly _edgeFuncPatterns: RegExp[];
    private readonly _serializerFuncPatterns: RegExp[];
    private readonly _deserializers: Set<string>;
    private readonly _exemptEnumValues: Set<string>;
    private readonly _kbiHandlers: Set<string>;
    private readonly _misplacedKbiHelpers: Set<string>;
    private readonly _funcStack: FuncState[] = [];
    private readonly _classStack: { node: ClassNode; isEdge: boolean; isStruct: boolean; isTypedDict: boolean }[] = [];
    private readonly _edgeEnumFullNames = new Set<string>();
    private readonly _mutationIndexNodes = new Set<number>();
    private readonly _checkedDictLiterals = new Set<number>();
    private readonly _calleeNames = new Map<number, string | undefined>();
    private readonly _checkedKwargDictCalls = new Set<number>();
    private readonly _checkedAnnotations = new Set<number>();
    private readonly _safeDeserializerRanges: Range[] = [];
    private readonly _stringComparisons = new Map<string, StringComparisonGroup>();
    private readonly _osModuleAliases = new Set<string>(['os']);
    private readonly _osSystemAliases = new Map<string, 'os.system' | 'os.popen'>();
    private readonly _osEnvironAliases = new Set<string>();
    private readonly _sysModuleAliases = new Set<string>(['sys']);
    private readonly _importlibModuleAliases = new Set<string>(['importlib']);
    private readonly _importlibReloadAliases = new Set<string>();
    private readonly _subprocessModuleAliases = new Set<string>(['subprocess']);
    private readonly _subprocessCallAliases = new Map<string, string>();

    private constructor(
        private readonly _evaluator: TypeEvaluator,
        private readonly _fileInfo: AnalyzerFileInfo,
        isTestFile: boolean,
        checkDomainRules: boolean
    ) {
        super();
        this._options = _fileInfo.pyrighterOptions ?? defaultPyrighterOptions();
        this._lines = (_fileInfo.sourceText ?? '').split(/\r?\n/);
        this._isTestFile = isTestFile;
        this._checkDomainRules = checkDomainRules;
        this._edgeFuncPatterns = this._options.edgeFunctionPatterns.map((p) => new RegExp(p));
        this._serializerFuncPatterns = this._options.serializerFunctionPatterns.map((p) => new RegExp(p));
        this._deserializers = new Set([...DEFAULT_DESERIALIZERS, ...this._options.extraDeserializers]);
        this._exemptEnumValues = new Set(this._options.exemptEnumValueLeakage);
        this._kbiHandlers = new Set([...DEFAULT_KBI_HANDLERS, ...this._options.keyboardInterruptHandlers]);
        this._misplacedKbiHelpers = new Set([
            ...DEFAULT_MISPLACED_KBI_HELPERS,
            ...this._options.keyboardInterruptHandlers,
        ]);
        this._isEdgeHelperModule = this._detectEdgeHelperModule();
    }

    static check(evaluator: TypeEvaluator, fileInfo: AnalyzerFileInfo, moduleNode: ModuleNode) {
        if (fileInfo.isStubFile) {
            return;
        }
        TyParityChecker.check(evaluator, fileInfo, moduleNode);
        DynamicAttributeChecker.check(evaluator, fileInfo, moduleNode);

        const rules = fileInfo.diagnosticRuleSet;
        const hasRuntimeRule =
            rules.reportSysPathMutation !== 'none' ||
            rules.reportKeyboardInterruptHandling !== 'none' ||
            rules.reportBroadExceptWithoutKeyboardInterrupt !== 'none' ||
            rules.reportSubprocessEncoding !== 'none' ||
            rules.reportOsSystemCall !== 'none' ||
            rules.reportSpaceJoinCliArgs !== 'none' ||
            rules.reportTestImportlibReload !== 'none' ||
            rules.reportFileTooLong !== 'none';
        const hasDomainRule =
            rules.reportArgparseNamespace !== 'none' ||
            rules.reportDictRecord !== 'none' ||
            rules.reportTupleRecord !== 'none' ||
            rules.reportStringlyTyped !== 'none' ||
            rules.reportStringlyTypedField !== 'none' ||
            rules.reportEnumValueLeakage !== 'none' ||
            rules.reportStringLiteralUnion !== 'none' ||
            rules.reportStrEnum !== 'none' ||
            rules.reportUntypedDictAccess !== 'none' ||
            rules.reportDataclassErasure !== 'none' ||
            rules.reportUntypedDeserializer !== 'none' ||
            rules.reportEdgeBagReturn !== 'none' ||
            rules.reportUntypedObjectSignature !== 'none';

        if (!hasRuntimeRule && !hasDomainRule) {
            return;
        }

        const opts = fileInfo.pyrighterOptions ?? defaultPyrighterOptions();
        const isTestFile = isTestFileUri(fileInfo.fileUri, fileInfo.executionEnvironment.root);
        const checkDomainRules = opts.checkTests || !isTestFile;
        if (!hasRuntimeRule && !checkDomainRules) {
            return;
        }

        const checker = new PyrighterChecker(evaluator, fileInfo, isTestFile, checkDomainRules);
        if (rules.reportFileTooLong !== 'none') {
            checker._checkFileLength();
        }
        if (checkDomainRules) {
            checker._preScanEdgeEnums(moduleNode);
        }
        checker.walk(moduleNode);
        if (checkDomainRules) {
            checker._reportStringlyTyped();
            checker._suppressScopedDeserializerReportAny();
        }
    }

    // ---------------------------------------------------------------- visitors

    override visitImportAs(node: ImportAsNode): boolean {
        const modName = node.d.module.d.nameParts.map((p) => p.d.value).join('.');
        const local = node.d.alias?.d.value ?? node.d.module.d.nameParts[0]?.d.value;
        if (local) {
            if (modName === 'os') {
                this._osModuleAliases.add(local);
            } else if (modName === 'sys') {
                this._sysModuleAliases.add(local);
            } else if (modName === 'importlib') {
                this._importlibModuleAliases.add(local);
            } else if (modName === 'subprocess') {
                this._subprocessModuleAliases.add(local);
            }
        }
        return true;
    }

    override visitImportFrom(node: ImportFromNode): boolean {
        if (node.d.module.d.leadingDots > 0) {
            return true;
        }
        const modName = node.d.module.d.nameParts.map((p) => p.d.value).join('.');
        for (const imp of node.d.imports) {
            const orig = imp.d.name.d.value;
            const local = imp.d.alias?.d.value ?? orig;
            if (modName === 'os') {
                if (orig === 'system' || orig === 'popen') {
                    this._osSystemAliases.set(local, orig === 'system' ? 'os.system' : 'os.popen');
                } else if (orig === 'environ') {
                    this._osEnvironAliases.add(local);
                }
            } else if (modName === 'importlib' && orig === 'reload') {
                this._importlibReloadAliases.add(local);
            } else if (modName === 'subprocess') {
                const candidate = `subprocess.${orig}`;
                if (SUBPROCESS_TEXT_CALLS.has(candidate)) {
                    this._subprocessCallAliases.set(local, candidate);
                }
            }
        }
        return true;
    }

    override visitFunction(node: FunctionNode): boolean {
        const name = node.d.name.d.value;
        const [startLine, endLine] = this._funcHeaderLines(node);
        const markedEdge = this._hasEdgeMarker(startLine, endLine);
        const isParseEdge = markedEdge || this._edgeFuncPatterns.some((re) => re.test(name));

        let retType: Type | undefined;
        let retIsBag = false;
        if (node.d.returnAnnotation) {
            this._checkedAnnotations.add(node.d.returnAnnotation.id);
            retType = this._evaluator.getTypeOfAnnotation(node.d.returnAnnotation);
            retIsBag = isEdgeBagReturnType(retType, new Set());
        }
        const isSerializer =
            this._serializerFuncPatterns.some((re) => re.test(name)) ||
            (retType !== undefined && isTypedDictOrTypedDictContainer(retType));
        const isStringlyEdge = isParseEdge || isSerializer || name === 'main';
        const hasTypedReturn = (name === 'main' && !retIsBag) || (node.d.returnAnnotation !== undefined && !retIsBag);

        const isArgparseEdge =
            (isParseEdge || name === 'from_namespace') && retType !== undefined && isArgumentRecord(retType);
        if (node.d.returnAnnotation && retType && containsNamespace(retType)) {
            this._reportNamespace(node.d.returnAnnotation);
        }

        // Check return annotation
        if (this._checkDomainRules && node.d.returnAnnotation && retType) {
            if (!this._isEdgeHelperModule) {
                if (isParseEdge || isSerializer) {
                    if (retIsBag && this._rules.reportEdgeBagReturn !== 'none') {
                        this._evaluator.addDiagnostic(
                            DiagnosticRule.reportEdgeBagReturn,
                            LocMessage.reportEdgeBagReturn().format({
                                name,
                                type: ParseTreeUtils.printExpression(node.d.returnAnnotation),
                            }),
                            node.d.returnAnnotation
                        );
                    } else if (retIsBag && this._rules.reportDictRecord !== 'none') {
                        this._evaluator.addDiagnostic(
                            DiagnosticRule.reportDictRecord,
                            LocMessage.reportDictRecord().format({
                                type: ParseTreeUtils.printExpression(node.d.returnAnnotation),
                            }),
                            node.d.returnAnnotation
                        );
                    } else if (isHeteroOrNestedDict(retType, new Set()) && this._rules.reportDictRecord !== 'none') {
                        this._evaluator.addDiagnostic(
                            DiagnosticRule.reportDictRecord,
                            LocMessage.reportDictRecord().format({
                                type: ParseTreeUtils.printExpression(node.d.returnAnnotation),
                            }),
                            node.d.returnAnnotation
                        );
                    }
                } else {
                    this._checkCoreAnnotation(node.d.returnAnnotation, retType, /* allowEdgeBag */ false);
                }
                if (this._rules.reportTupleRecord !== 'none' && hasRecordTuple(retType, new Set())) {
                    this._evaluator.addDiagnostic(
                        DiagnosticRule.reportTupleRecord,
                        LocMessage.reportTupleRecord().format({
                            type: ParseTreeUtils.printExpression(node.d.returnAnnotation),
                        }),
                        node.d.returnAnnotation
                    );
                }
                if (!isStringlyEdge && this._rules.reportStringLiteralUnion !== 'none') {
                    this._checkStringLiteralUnion(node.d.returnAnnotation, retType, /* atDefinition */ false);
                }
                if (
                    this._rules.reportUntypedObjectSignature !== 'none' &&
                    !isDunderName(name) &&
                    isBareObjectType(retType)
                ) {
                    this._evaluator.addDiagnostic(
                        DiagnosticRule.reportUntypedObjectSignature,
                        LocMessage.reportUntypedObjectSignature().format({ name: `${name}() ->` }),
                        node.d.returnAnnotation
                    );
                }
            }
        }

        const state: FuncState = {
            name,
            isParseEdge,
            isArgparseEdge,
            isStringlyEdge,
            isSerializer,
            hasTypedReturn,
            isDunderRepr: name === '__repr__' || name === '__str__',
        };
        this._funcStack.push(state);

        // Check parameters inside function context so typed edge inputs allow bags
        const allowEdgeBagInput = this._isEdgeHelperModule || (isParseEdge && hasTypedReturn);
        for (const param of node.d.params) {
            const annotation = param.d.annotation ?? param.d.annotationComment;
            if (annotation) {
                this._checkedAnnotations.add(annotation.id);
                const paramType = this._evaluator.getTypeOfAnnotation(annotation);
                if (!isArgparseEdge && containsNamespace(paramType)) {
                    this._reportNamespace(annotation);
                }
                if (this._checkDomainRules && !this._isEdgeHelperModule) {
                    this._checkCoreAnnotation(annotation, paramType, allowEdgeBagInput);
                    if (this._rules.reportTupleRecord !== 'none' && hasRecordTuple(paramType, new Set())) {
                        this._evaluator.addDiagnostic(
                            DiagnosticRule.reportTupleRecord,
                            LocMessage.reportTupleRecord().format({
                                type: ParseTreeUtils.printExpression(annotation),
                            }),
                            annotation
                        );
                    }
                    if (!isStringlyEdge && this._rules.reportStringLiteralUnion !== 'none') {
                        this._checkStringLiteralUnion(annotation, paramType, /* atDefinition */ false);
                    }
                    if (
                        this._rules.reportUntypedObjectSignature !== 'none' &&
                        !allowEdgeBagInput &&
                        !isDunderName(name) &&
                        !(retType && isTypeGuardReturn(retType)) &&
                        isBareObjectType(paramType)
                    ) {
                        const paramName = param.d.name?.d.value ?? 'param';
                        this._evaluator.addDiagnostic(
                            DiagnosticRule.reportUntypedObjectSignature,
                            LocMessage.reportUntypedObjectSignature().format({ name: `${name}(${paramName})` }),
                            annotation
                        );
                    }
                }
            }
            if (param.d.defaultValue) {
                this.walk(param.d.defaultValue);
            }
        }

        for (const dec of node.d.decorators) {
            this.walk(dec);
        }
        this.walk(node.d.suite);
        this._funcStack.pop();
        return false;
    }

    override visitClass(node: ClassNode): boolean {
        const startLine = this._classStartLine(node);
        const nameLine = this._lineOf(node.d.name.start);
        const isEdge = this._hasEdgeMarker(startLine, nameLine);
        const classType = this._evaluator.getTypeOfClass(node)?.classType;

        if (this._checkDomainRules && classType && this._rules.reportStrEnum !== 'none' && isStrEnumClass(classType)) {
            this._evaluator.addDiagnostic(
                DiagnosticRule.reportStrEnum,
                LocMessage.reportStrEnum().format({ name: node.d.name.d.value }),
                node.d.name
            );
        }

        const isDataclass = classType !== undefined && ClassType.isDataClass(classType);
        const isNamedTuple = classType !== undefined && ClassType.isNamedTupleClass(classType);
        const isTypedDict = classType !== undefined && ClassType.isTypedDictClass(classType);
        const isStruct = isDataclass || isNamedTuple || isTypedDict;

        this._classStack.push({ node, isEdge, isStruct, isTypedDict });
        for (const dec of node.d.decorators) {
            this.walk(dec);
        }
        for (const arg of node.d.arguments) {
            this.walk(arg);
        }
        this.walk(node.d.suite);
        this._classStack.pop();
        return false;
    }

    override visitTypeAlias(node: TypeAliasNode): boolean {
        if (!this._checkDomainRules || this._isEdgeHelperModule) {
            return true;
        }
        const startLine = this._lineOf(node.start);
        const endLine = this._lineOf(TextRange.getEnd(node));
        const isEdge = this._hasEdgeMarker(startLine, endLine);
        const aliasType = this._evaluator.getTypeOfAnnotation(node.d.expr);
        if (!isEdge) {
            this._checkAliasTarget(node.d.expr, aliasType);
        }
        return false;
    }

    override visitTypeAnnotation(node: TypeAnnotationNode): boolean {
        if (this._checkedAnnotations.has(node.d.annotation.id)) {
            return true;
        }
        this._checkedAnnotations.add(node.d.annotation.id);

        if (!this._checkDomainRules || this._isEdgeHelperModule) {
            return true;
        }

        const enclosingClass = this._classStack.length > 0 ? this._classStack[this._classStack.length - 1] : undefined;
        const isDirectClassAttr =
            enclosingClass !== undefined &&
            ParseTreeUtils.getEnclosingClass(node, /* stopAtFunction */ true) === enclosingClass.node &&
            node.d.valueExpr.nodeType === ParseNodeType.Name;

        // Check `X: TypeAlias = ...` at module level
        if (
            this._funcStack.length === 0 &&
            this._classStack.length === 0 &&
            isTypeAliasAnnotation(node.d.annotation) &&
            node.parent?.nodeType === ParseNodeType.Assignment
        ) {
            const assign = node.parent as AssignmentNode;
            const startLine = this._lineOf(assign.start);
            const endLine = this._lineOf(TextRange.getEnd(assign));
            if (!this._hasEdgeMarker(startLine, endLine)) {
                const aliasType = this._evaluator.getTypeOfAnnotation(assign.d.rightExpr);
                this._checkAliasTarget(assign.d.rightExpr, aliasType);
            }
            return false;
        }

        const annType = this._evaluator.getTypeOfAnnotation(node.d.annotation);
        if (!this._curFunc()?.isArgparseEdge && containsNamespace(annType)) {
            this._reportNamespace(node.d.annotation);
        }

        if (isDirectClassAttr && enclosingClass.isStruct) {
            const fieldName = (node.d.valueExpr as NameNode).d.value;
            this._checkStructField(node, fieldName, annType, enclosingClass.isEdge, enclosingClass.isTypedDict);
        } else {
            this._checkCoreAnnotation(node.d.annotation, annType, this._inTypedParseEdge());
            if (this._rules.reportTupleRecord !== 'none' && hasRecordTuple(annType, new Set())) {
                this._evaluator.addDiagnostic(
                    DiagnosticRule.reportTupleRecord,
                    LocMessage.reportTupleRecord().format({
                        type: ParseTreeUtils.printExpression(node.d.annotation),
                    }),
                    node.d.annotation
                );
            }
            if (!this._inStringlyEdge() && !this._inEdgeClass() && this._rules.reportStringLiteralUnion !== 'none') {
                this._checkStringLiteralUnion(node.d.annotation, annType, /* atDefinition */ false);
            }
        }
        return true;
    }

    override visitAssignment(node: AssignmentNode): boolean {
        const target = node.d.leftExpr;

        // Mark subscript mutation targets so visitIndex knows Store vs Load
        this._markMutationTargets(target);

        if (this._rules.reportSysPathMutation !== 'none') {
            if (
                this._isSysPath(target) ||
                (target.nodeType === ParseNodeType.Index && this._isSysPath(target.d.leftExpr)) ||
                this._isPythonPathEnvSubscript(target)
            ) {
                this._reportSysPath(target);
            }
        }

        if (!this._checkDomainRules) {
            return true;
        }

        if (this._rules.reportTupleRecord !== 'none') {
            this._checkTupleUnpacking(node);
        }

        // Module-level functional TypedDict("Name", {...}) or plain type alias `Payload = dict[str, object]`
        if (this._funcStack.length === 0 && this._classStack.length === 0 && !this._isEdgeHelperModule) {
            if (target.nodeType === ParseNodeType.Name) {
                if (this._checkFunctionalTypedDict(node)) {
                    return true;
                }
                const startLine = this._lineOf(node.start);
                const endLine = this._lineOf(TextRange.getEnd(node));
                if (!this._hasEdgeMarker(startLine, endLine) && this._looksLikeTypeAliasRhs(node.d.rightExpr)) {
                    const aliasType = this._evaluator.getTypeOfAnnotation(node.d.rightExpr);
                    this._checkAliasTarget(node.d.rightExpr, aliasType);
                    return true;
                }
            }
        }

        if (
            this._rules.reportArgparseNamespace !== 'none' &&
            this._curFunc()?.isArgparseEdge &&
            this._storesNamespace(target, this._evaluator.getType(node.d.rightExpr))
        ) {
            this._reportNamespace(node.d.rightExpr);
        }

        // Dict literal or dict(k=v, ...) on RHS
        const declaredAnn = target.nodeType === ParseNodeType.TypeAnnotation ? target.d.annotation : undefined;
        const expectedType = declaredAnn
            ? this._evaluator.getTypeOfAnnotation(declaredAnn)
            : this._evaluator.getExpectedType(node.d.rightExpr)?.type;
        this._checkValueExpr(node.d.rightExpr, expectedType, /* inReturn */ false);

        return true;
    }

    override visitAugmentedAssignment(node: AugmentedAssignmentNode): boolean {
        this._markMutationTargets(node.d.leftExpr);
        if (
            this._rules.reportSysPathMutation !== 'none' &&
            (this._isSysPath(node.d.leftExpr) || this._isPythonPathEnvSubscript(node.d.leftExpr))
        ) {
            this._reportSysPath(node.d.leftExpr);
        }
        return true;
    }

    override visitDel(node: DelNode): boolean {
        for (const expr of node.d.targets) {
            this._markMutationTargets(expr);
            if (this._rules.reportSysPathMutation !== 'none' && this._isPythonPathEnvSubscript(expr)) {
                this._reportSysPath(expr);
            }
        }
        return true;
    }

    override visitReturn(node: ReturnNode): boolean {
        if (!this._checkDomainRules) {
            return true;
        }
        if (node.d.expr) {
            const func = ParseTreeUtils.getEnclosingFunction(node);
            const expectedType = func?.d.returnAnnotation
                ? this._evaluator.getTypeOfAnnotation(func.d.returnAnnotation)
                : undefined;
            if (
                this._rules.reportArgparseNamespace !== 'none' &&
                this._curFunc()?.isArgparseEdge &&
                containsNamespace(this._evaluator.getType(node.d.expr))
            ) {
                this._reportNamespace(node.d.expr);
            }
            this._checkValueExpr(node.d.expr, expectedType, /* inReturn */ true);
        }
        return true;
    }

    override visitYield(node: YieldNode): boolean {
        if (!this._checkDomainRules) {
            return true;
        }
        if (node.d.expr) {
            const func = ParseTreeUtils.getEnclosingFunction(node);
            const expectedType = func?.d.returnAnnotation
                ? this._evaluator.getTypeOfAnnotation(func.d.returnAnnotation)
                : undefined;
            this._checkValueExpr(node.d.expr, expectedType, /* inReturn */ true);
        }
        return true;
    }

    override visitIndex(node: IndexNode): boolean {
        if (!this._checkDomainRules || this._rules.reportUntypedDictAccess === 'none') {
            return true;
        }
        if (node.d.items.length === 1 && !node.d.items[0].d.name) {
            const key = getStringLiteral(node.d.items[0].d.valueExpr);
            if (key !== undefined) {
                const isMutation = this._mutationIndexNodes.has(node.id);
                this._checkDictAccess(
                    node.d.leftExpr,
                    node,
                    isMutation ? 'mutation' : 'read',
                    JSON.stringify(key),
                    !isMutation
                );
            }
        }
        return true;
    }

    override visitCall(node: CallNode): boolean {
        if (this._rules.reportSysPathMutation !== 'none') {
            this._checkSysPathCall(node);
        }
        if (this._rules.reportSubprocessEncoding !== 'none') {
            this._checkSubprocessEncodingCall(node);
        }
        if (this._rules.reportOsSystemCall !== 'none') {
            this._checkOsSystemCall(node);
        }
        if (this._rules.reportSpaceJoinCliArgs !== 'none') {
            this._checkSpaceJoinCliArgsCall(node);
        }
        if (this._isTestFile && this._rules.reportTestImportlibReload !== 'none') {
            this._checkTestImportlibReloadCall(node);
        }
        if (!this._checkDomainRules) {
            return true;
        }
        if (this._rules.reportArgparseNamespace !== 'none') {
            this._checkNamespaceCall(node);
        }
        if (this._rules.reportStrEnum !== 'none') {
            const calleeFullName = this._calleeFullName(node.d.leftExpr);
            if (calleeFullName === 'enum.StrEnum') {
                this._evaluator.addDiagnostic(
                    DiagnosticRule.reportStrEnum,
                    LocMessage.reportStrEnum().format({ name: 'StrEnum(...)' }),
                    node
                );
            }
        }
        if (this._rules.reportDataclassErasure !== 'none') {
            const calleeFullName = this._calleeFullName(node.d.leftExpr);
            if (calleeFullName === 'dataclasses.asdict') {
                this._evaluator.addDiagnostic(
                    DiagnosticRule.reportDataclassErasure,
                    LocMessage.reportDataclassErasure(),
                    node
                );
            }
        }
        if (this._rules.reportUntypedDeserializer !== 'none' || this._rules.reportAny !== 'none') {
            this._checkDeserializerCall(node);
        }
        if (this._rules.reportDictRecord !== 'none') {
            this._checkInlineJsonDumpCall(node);
            if (!this._checkedKwargDictCalls.has(node.id)) {
                this._checkDictKwargCall(node, undefined);
            }
        }
        if (this._rules.reportUntypedDictAccess !== 'none') {
            this._checkDictMethodCall(node);
        }
        return true;
    }

    override visitTry(node: TryNode): boolean {
        if (
            this._rules.reportKeyboardInterruptHandling !== 'none' ||
            this._rules.reportBroadExceptWithoutKeyboardInterrupt !== 'none'
        ) {
            this._checkTryKeyboardInterrupt(node);
        }
        return true;
    }

    override visitMemberAccess(node: MemberAccessNode): boolean {
        const receiver = node.d.leftExpr;
        if (
            this._checkDomainRules &&
            this._rules.reportArgparseNamespace !== 'none' &&
            (this._curFunc()?.isArgparseEdge
                ? node.d.member.d.value === '__dict__'
                : receiver.nodeType !== ParseNodeType.Call) &&
            isNamespace(this._evaluator.getType(receiver))
        ) {
            this._reportNamespace(receiver);
        }
        if (!this._checkDomainRules || this._rules.reportEnumValueLeakage === 'none' || this._inStringlyEdge()) {
            return true;
        }
        const attr = node.d.member.d.value;
        if (attr !== 'value' && attr !== 'name') {
            return true;
        }
        const curFn = this._curFunc();
        if (curFn?.isDunderRepr) {
            return true;
        }
        // Ignore assignment targets like `self.value = ...`
        if (node.parent?.nodeType === ParseNodeType.Assignment && (node.parent as AssignmentNode).d.leftExpr === node) {
            return true;
        }
        const leftType = this._evaluator.getType(node.d.leftExpr);
        if (!leftType) {
            return true;
        }
        const enumClass = findFirstPartyNonExemptEnum(leftType, this._exemptEnumValues, this._edgeEnumFullNames);
        if (enumClass) {
            this._evaluator.addDiagnostic(
                DiagnosticRule.reportEnumValueLeakage,
                LocMessage.reportEnumValueLeakage().format({ name: enumClass.shared.name, attr }),
                node
            );
        }
        return true;
    }

    override visitBinaryOperation(node: BinaryOperationNode): boolean {
        if (!this._checkDomainRules) {
            return true;
        }
        const op = node.d.operator;

        // Slice B: `"k" in untyped_dict`
        if (this._rules.reportUntypedDictAccess !== 'none' && (op === OperatorType.In || op === OperatorType.NotIn)) {
            const key = getStringLiteral(node.d.leftExpr);
            if (key !== undefined) {
                this._checkDictAccess(
                    node.d.rightExpr,
                    node,
                    'membership check',
                    JSON.stringify(key),
                    /* isRead */ true
                );
            }
        }

        // Slice A: stringly & StrEnum comparisons
        if (
            (this._rules.reportStringlyTyped === 'none' && this._rules.reportStrEnum === 'none') ||
            this._inStringlyEdge()
        ) {
            return true;
        }

        if (op === OperatorType.Equals || op === OperatorType.NotEquals) {
            const left = getStringLiteral(node.d.leftExpr);
            const right = getStringLiteral(node.d.rightExpr);
            if (right !== undefined && left === undefined) {
                this._recordComparison(node.d.leftExpr, [right], /* multiContainer */ false);
            } else if (left !== undefined && right === undefined) {
                this._recordComparison(node.d.rightExpr, [left], /* multiContainer */ false);
            }
        } else if (op === OperatorType.In || op === OperatorType.NotIn) {
            const containerLiterals = extractLiteralStringContainer(node.d.rightExpr);
            if (containerLiterals && containerLiterals.length > 0) {
                this._recordComparison(
                    node.d.leftExpr,
                    containerLiterals,
                    containerLiterals.filter(isClosedSetTag).length >= 2
                );
            }
        }
        return true;
    }

    override visitMatch(node: MatchNode): boolean {
        if (
            !this._checkDomainRules ||
            (this._rules.reportStringlyTyped === 'none' && this._rules.reportStrEnum === 'none') ||
            this._inStringlyEdge()
        ) {
            return true;
        }
        const literals: string[] = [];
        for (const caseNode of node.d.cases) {
            collectPatternStrings(caseNode.d.pattern, literals);
        }
        if (literals.length > 0) {
            this._recordComparison(node.d.expr, literals, /* multiContainer */ false);
        }
        return true;
    }

    // ---------------------------------------------------------------- private helpers

    private get _rules() {
        return this._fileInfo.diagnosticRuleSet;
    }

    private _storesNamespace(target: ExpressionNode, type: Type | undefined): boolean {
        if (!type || !containsNamespace(type)) {
            return false;
        }
        switch (target.nodeType) {
            case ParseNodeType.TypeAnnotation:
                return this._storesNamespace(target.d.valueExpr, type);
            case ParseNodeType.Unpack:
                return this._storesNamespace(target.d.expr, type);
            case ParseNodeType.Name:
                return (
                    getScopeForNode(target, this._evaluator.getAnalyzerNodeInfoReader())?.getBindingType(
                        target.d.value
                    ) !== undefined
                );
            case ParseNodeType.Tuple:
            case ParseNodeType.List: {
                // parse_known_args() returns (Namespace, list[str]). Only the
                // destination receiving the namespace needs to stay local.
                const slots = isClassInstance(type) ? type.priv.tupleTypeArgs : undefined;
                const items = target.d.items;
                const star = items.findIndex((item) => item.nodeType === ParseNodeType.Unpack);
                if (slots && !slots.some((slot) => slot.isUnbounded) && (star >= 0 || slots.length === items.length)) {
                    return slots.some((slot, index) => {
                        const dest =
                            star < 0 || index < star ? index : Math.max(star, items.length - slots.length + index);
                        return items[dest] && this._storesNamespace(items[dest], slot.type);
                    });
                }
                return items.some((item) => this._storesNamespace(item, type));
            }
            default:
                return target.nodeType === ParseNodeType.MemberAccess || target.nodeType === ParseNodeType.Index;
        }
    }

    private _checkNamespaceCall(node: CallNode) {
        // Check resolved results, including bound aliases and the tuple from parse_known_*.
        const atEdge = this._curFunc()?.isArgparseEdge;
        if (!atEdge && containsNamespace(this._evaluator.getType(node))) {
            this._reportNamespace(node);
        }
        for (const arg of node.d.args) {
            const value = arg.d.valueExpr;
            if (!atEdge && value.nodeType === ParseNodeType.Call) {
                continue; // Already diagnosed at the producing call.
            }
            const type = this._evaluator.getType(value);
            if (!(atEdge ? containsNamespace(type) : isNamespace(type))) {
                continue;
            }
            if (atEdge && isNamespace(type)) {
                const target = this._calleeFullName(node.d.leftExpr);
                if (
                    (target?.startsWith('argparse.ArgumentParser.') &&
                        [
                            'parse_args',
                            'parse_known_args',
                            'parse_intermixed_args',
                            'parse_known_intermixed_args',
                        ].includes(target.slice('argparse.ArgumentParser.'.length)) &&
                        (arg.d.name?.d.value === 'namespace' || (!arg.d.name && node.d.args[1] === arg))) ||
                    target === 'builtins.hasattr' ||
                    target === 'builtins.isinstance' ||
                    (target === 'builtins.getattr' && getStringLiteral(node.d.args[1]?.d.valueExpr) !== '__dict__') ||
                    this._isNamespaceConverter(node)
                ) {
                    continue;
                }
            }
            this._reportNamespace(value);
        }
    }

    private _isNamespaceConverter(node: CallNode): boolean {
        // A parser-like name alone must never authorize passing a namespace.
        const callee = this._evaluator.getType(node.d.leftExpr);
        const implementation = callee && isOverloaded(callee) ? OverloadedType.getImplementation(callee) : callee;
        const fn = implementation && isFunction(implementation) ? implementation.shared.declaration?.node : undefined;
        if (fn?.nodeType !== ParseNodeType.Function || !fn.d.returnAnnotation) {
            return false;
        }
        const result = this._evaluator.getType(node);
        if (!result || !isArgumentRecord(result)) {
            return false;
        }
        const name = fn.d.name.d.value;
        if (name === 'from_namespace' || this._edgeFuncPatterns.some((re) => re.test(name))) {
            return true;
        }
        const info = this._evaluator.getAnalyzerNodeInfoReader().getFileInfo(fn);
        const [start, end] = this._funcHeaderLines(fn, info);
        return this._hasEdgeMarker(start, end, info);
    }

    private _reportNamespace(node: ExpressionNode) {
        if (this._checkDomainRules && this._rules.reportArgparseNamespace !== 'none') {
            this._evaluator.addDiagnostic(
                DiagnosticRule.reportArgparseNamespace,
                LocMessage.reportArgparseNamespace(),
                node
            );
        }
    }

    private _curFunc(): FuncState | undefined {
        return this._funcStack.length > 0 ? this._funcStack[this._funcStack.length - 1] : undefined;
    }

    private _inTypedParseEdge(): boolean {
        if (this._isEdgeHelperModule) {
            return true;
        }
        const fn = this._curFunc();
        return fn !== undefined && fn.isParseEdge && fn.hasTypedReturn;
    }

    private _inStringlyEdge(): boolean {
        if (this._isEdgeHelperModule) {
            return true;
        }
        return this._funcStack.some((fn) => fn.isStringlyEdge);
    }

    private _inEdgeClass(): boolean {
        return this._classStack.some((cls) => cls.isEdge);
    }

    private _detectEdgeHelperModule(): boolean {
        const normalizedPath = this._fileInfo.fileUri.getPath().replace(/\\/g, '/');
        for (const modPath of this._options.edgeHelperModules) {
            const norm = modPath.replace(/\\/g, '/');
            if (normalizedPath === norm || normalizedPath.endsWith(`/${norm}`)) {
                return true;
            }
        }
        for (let i = 0; i < Math.min(this._lines.length, 40); i++) {
            const trimmed = this._lines[i].trim();
            if (EDGE_HELPER_MODULE_RE.test(trimmed)) {
                return true;
            }
            if (
                trimmed !== '' &&
                !trimmed.startsWith('#') &&
                !trimmed.startsWith('"""') &&
                !trimmed.startsWith("'''")
            ) {
                break;
            }
        }
        return false;
    }

    private _lineOf(offset: number): number {
        return convertOffsetToPosition(offset, this._fileInfo.lines).line;
    }

    private _hasEdgeMarker(startLine: number, endLine: number, info = this._fileInfo): boolean {
        const lines = info === this._fileInfo ? this._lines : (info.sourceText ?? '').split(/\r?\n/);
        const lo = Math.max(0, startLine - 1);
        const hi = Math.min(lines.length - 1, endLine);
        for (let line = lo; line <= hi; line++) {
            if (EDGE_MARKER_RE.test(lines[line])) {
                return true;
            }
        }
        return false;
    }

    private _preScanEdgeEnums(moduleNode: ModuleNode) {
        for (const stmt of moduleNode.d.statements) {
            if (stmt.nodeType === ParseNodeType.Class) {
                const startLine = this._classStartLine(stmt);
                const nameLine = this._lineOf(stmt.d.name.start);
                if (this._hasEdgeMarker(startLine, nameLine)) {
                    const clsType = this._evaluator.getTypeOfClass(stmt)?.classType;
                    if (clsType && ClassType.isEnumClass(clsType)) {
                        this._edgeEnumFullNames.add(clsType.shared.fullName);
                    }
                }
            }
        }
    }

    private _classStartLine(node: ClassNode): number {
        let minLine = this._lineOf(node.start);
        for (const dec of node.d.decorators) {
            minLine = Math.min(minLine, this._lineOf(dec.start));
        }
        return minLine;
    }

    private _funcHeaderLines(node: FunctionNode, info = this._fileInfo): [number, number] {
        const lineOf = (offset: number) => convertOffsetToPosition(offset, info.lines).line;
        let minLine = lineOf(node.start);
        for (const dec of node.d.decorators) {
            minLine = Math.min(minLine, lineOf(dec.start));
        }
        let endLine = lineOf(node.d.name.start);
        if (node.d.params.length > 0) {
            const lastParam = node.d.params[node.d.params.length - 1];
            endLine = Math.max(endLine, lineOf(TextRange.getEnd(lastParam)));
        }
        if (node.d.returnAnnotation) {
            endLine = Math.max(endLine, lineOf(TextRange.getEnd(node.d.returnAnnotation)));
        }
        // Check up to the line before the suite begins (handles closing `):`)
        const suiteLine = lineOf(node.d.suite.start);
        if (suiteLine > endLine) {
            endLine = Math.max(endLine, suiteLine - 1);
        }
        return [minLine, endLine];
    }

    // ---------------------------------------------------------------- reportSysPathMutation

    private _checkSysPathCall(node: CallNode) {
        const callee = node.d.leftExpr;
        if (
            callee.nodeType === ParseNodeType.MemberAccess &&
            sysPathMutators.has(callee.d.member.d.value) &&
            this._isSysPath(callee.d.leftExpr)
        ) {
            this._reportSysPath(node);
            return;
        }
        if (this._calleeFullName(callee) === 'site.addsitedir') {
            this._reportSysPath(node);
            return;
        }
        if (callee.nodeType === ParseNodeType.MemberAccess && this._isOsEnviron(callee.d.leftExpr)) {
            const method = callee.d.member.d.value;
            if (method === 'setdefault' || method === 'pop') {
                if (
                    node.d.args.length > 0 &&
                    !node.d.args[0].d.name &&
                    getStringLiteral(node.d.args[0].d.valueExpr) === 'PYTHONPATH'
                ) {
                    this._reportSysPath(node);
                }
            } else if (method === 'update') {
                const hasKwarg = node.d.args.some((a) => a.d.name?.d.value === 'PYTHONPATH');
                const hasDictKey =
                    node.d.args.length > 0 &&
                    !node.d.args[0].d.name &&
                    node.d.args[0].d.valueExpr.nodeType === ParseNodeType.Dictionary &&
                    node.d.args[0].d.valueExpr.d.items.some(
                        (it) =>
                            it.nodeType === ParseNodeType.DictionaryKeyEntry &&
                            getStringLiteral(it.d.keyExpr) === 'PYTHONPATH'
                    );
                if (hasKwarg || hasDictKey) {
                    this._reportSysPath(node);
                }
            }
        }
    }

    private _isSysPath(node: ExpressionNode): boolean {
        if (node.nodeType !== ParseNodeType.MemberAccess || node.d.member.d.value !== 'path') {
            return false;
        }
        const leftType = this._evaluator.getType(node.d.leftExpr);
        if (leftType !== undefined && isModule(leftType)) {
            return leftType.priv.moduleName === 'sys';
        }
        return node.d.leftExpr.nodeType === ParseNodeType.Name && this._sysModuleAliases.has(node.d.leftExpr.d.value);
    }

    private _isOsEnviron(node: ExpressionNode): boolean {
        if (node.nodeType === ParseNodeType.MemberAccess && node.d.member.d.value === 'environ') {
            const leftType = this._evaluator.getType(node.d.leftExpr);
            if (leftType !== undefined && isModule(leftType)) {
                return leftType.priv.moduleName === 'os';
            }
            if (node.d.leftExpr.nodeType === ParseNodeType.Name && this._osModuleAliases.has(node.d.leftExpr.d.value)) {
                return true;
            }
        }
        if (node.nodeType === ParseNodeType.Name && this._osEnvironAliases.has(node.d.value)) {
            return true;
        }
        const exprType = this._evaluator.getType(node);
        return (
            exprType !== undefined &&
            isClassInstance(exprType) &&
            (exprType.shared.fullName === 'os._Environ' || exprType.shared.name === '_Environ')
        );
    }

    private _isPythonPathEnvSubscript(node: ExpressionNode): boolean {
        if (node.nodeType !== ParseNodeType.Index) {
            return false;
        }
        if (node.d.items.length !== 1 || node.d.items[0].d.name) {
            return false;
        }
        return getStringLiteral(node.d.items[0].d.valueExpr) === 'PYTHONPATH' && this._isOsEnviron(node.d.leftExpr);
    }

    private _reportSysPath(node: ExpressionNode) {
        this._evaluator.addDiagnostic(DiagnosticRule.reportSysPathMutation, LocMessage.reportSysPathMutation(), node);
    }

    // ---------------------------------------------------------------- #19: reportKeyboardInterruptHandling

    private _checkTryKeyboardInterrupt(node: TryNode) {
        const checkKbi = this._rules.reportKeyboardInterruptHandling !== 'none';
        const checkBroad = this._rules.reportBroadExceptWithoutKeyboardInterrupt !== 'none';
        const requireInterruptMain = this._options.requireInterruptMainOnKeyboardInterrupt;

        const classified = node.d.exceptClauses.map((clause) => ({
            clause,
            info: this._classifyExceptClause(clause),
        }));
        const anyKbiHandler = classified.some((c) => c.info.catchesKbi);

        let seenPrecedingKbiHandler = false;
        for (const { clause, info } of classified) {
            const reportTarget: ParseNode = clause.d.typeExpr ?? clause;

            if (info.catchesKbi) {
                if (checkKbi && !this._suiteHandlesKbi(clause.d.exceptSuite, requireInterruptMain, new Set())) {
                    this._evaluator.addDiagnostic(
                        DiagnosticRule.reportKeyboardInterruptHandling,
                        requireInterruptMain
                            ? LocMessage.reportKeyboardInterruptRequireInterruptMain()
                            : LocMessage.reportKeyboardInterruptSwallow(),
                        reportTarget
                    );
                }
                seenPrecedingKbiHandler = true;
                continue;
            }

            if (info.isBare || info.catchesBaseException) {
                if (checkKbi && !seenPrecedingKbiHandler) {
                    const handlesDirectly = this._suiteHandlesKbi(
                        clause.d.exceptSuite,
                        requireInterruptMain,
                        new Set()
                    );
                    const handlesViaDispatch =
                        !handlesDirectly && this._dispatchesKeyboardInterrupt(clause, requireInterruptMain);
                    if (!handlesDirectly && !handlesViaDispatch) {
                        this._evaluator.addDiagnostic(
                            DiagnosticRule.reportKeyboardInterruptHandling,
                            LocMessage.reportKeyboardInterruptBroadSwallow().format({
                                clause: info.isBare ? 'except:' : 'except BaseException:',
                            }),
                            reportTarget
                        );
                    }
                }
                continue;
            }

            if (info.catchesException && checkBroad && !anyKbiHandler) {
                if (!this._dispatchesKeyboardInterrupt(clause, requireInterruptMain)) {
                    this._evaluator.addDiagnostic(
                        DiagnosticRule.reportBroadExceptWithoutKeyboardInterrupt,
                        LocMessage.reportBroadExceptWithoutKeyboardInterrupt(),
                        reportTarget
                    );
                }
            }
        }

        // KBI003: misplaced KBI handler helper called in try body or non-KBI except handler
        if (checkKbi && !this._inKbiHelperDefinition()) {
            this._reportMisplacedKbiHelpers(node.d.trySuite, /* allowInIsInstanceDispatch */ false);
            for (const { clause, info } of classified) {
                if (info.catchesKbi) {
                    continue;
                }
                this._reportMisplacedKbiHelpers(
                    clause.d.exceptSuite,
                    /* allowInIsInstanceDispatch */ info.isBare || info.catchesBaseException || info.catchesException
                );
            }
        }
    }

    private _classifyExceptClause(clause: ExceptNode): {
        isBare: boolean;
        catchesKbi: boolean;
        catchesBaseException: boolean;
        catchesException: boolean;
    } {
        const typeExpr = clause.d.typeExpr;
        if (!typeExpr) {
            return { isBare: true, catchesKbi: false, catchesBaseException: false, catchesException: false };
        }
        const items = typeExpr.nodeType === ParseNodeType.Tuple ? typeExpr.d.items : [typeExpr];
        let catchesKbi = false;
        let catchesBaseException = false;
        let catchesException = false;

        for (const expr of items) {
            const name =
                expr.nodeType === ParseNodeType.Name
                    ? expr.d.value
                    : expr.nodeType === ParseNodeType.MemberAccess
                    ? expr.d.member.d.value
                    : undefined;
            const exprType = this._evaluator.getType(expr);
            const fullName = exprType && isInstantiableClass(exprType) ? exprType.shared.fullName : undefined;

            if (
                name === 'KeyboardInterrupt' ||
                fullName === 'builtins.KeyboardInterrupt' ||
                (exprType &&
                    isInstantiableClass(exprType) &&
                    exprType.shared.mro.some(
                        (base) => isClass(base) && base.shared.fullName === 'builtins.KeyboardInterrupt'
                    ))
            ) {
                catchesKbi = true;
            } else if (name === 'BaseException' || fullName === 'builtins.BaseException') {
                catchesBaseException = true;
            } else if (name === 'Exception' || fullName === 'builtins.Exception') {
                catchesException = true;
            }
        }

        return { isBare: false, catchesKbi, catchesBaseException, catchesException };
    }

    private _inKbiHelperDefinition(): boolean {
        return this._funcStack.some((fn) => this._misplacedKbiHelpers.has(fn.name) || KBI_HELPER_DEF_RE.test(fn.name));
    }

    private _suiteHandlesKbi(suite: ParseNode, requireInterruptMain: boolean, visitedFuncs: Set<number>): boolean {
        let handled = false;
        const checker = this;
        const walker = new (class extends ParseTreeWalker {
            override visitFunction(): boolean {
                return false;
            }
            override visitClass(): boolean {
                return false;
            }
            override visitLambda(): boolean {
                return false;
            }
            override visitRaise(_node: RaiseNode): boolean {
                if (!requireInterruptMain) {
                    handled = true;
                }
                return false;
            }
            override visitCall(call: CallNode): boolean {
                if (handled) {
                    return false;
                }
                if (checker._isKbiPropagatingCall(call, requireInterruptMain, visitedFuncs)) {
                    handled = true;
                    return false;
                }
                return true;
            }
        })();
        walker.walk(suite);
        return handled;
    }

    private _isKbiPropagatingCall(call: CallNode, requireInterruptMain: boolean, visitedFuncs: Set<number>): boolean {
        const fullName = this._calleeFullName(call.d.leftExpr);
        if (fullName === '_thread.interrupt_main' || fullName === 'thread.interrupt_main') {
            return true;
        }
        const callee = call.d.leftExpr;
        if (callee.nodeType === ParseNodeType.MemberAccess) {
            const attr = callee.d.member.d.value;
            if (
                attr === 'interrupt_main' &&
                callee.d.leftExpr.nodeType === ParseNodeType.Name &&
                (callee.d.leftExpr.d.value === '_thread' || callee.d.leftExpr.d.value === 'thread')
            ) {
                return true;
            }
            if (this._kbiHandlers.has(attr) || KBI_HANDLER_NAME_RE.test(attr)) {
                return true;
            }
        } else if (callee.nodeType === ParseNodeType.Name) {
            const name = callee.d.value;
            if (this._kbiHandlers.has(name) || KBI_HANDLER_NAME_RE.test(name)) {
                return true;
            }
        }

        // First-party helper body verification: if calling a local/first-party function whose body
        // calls _thread.interrupt_main() or re-raises, accept it automatically.
        const calleeType = this._evaluator.getType(callee);
        if (calleeType && isFunction(calleeType)) {
            const decl = calleeType.shared.declaration;
            if (decl && isFirstPartyUri(decl.uri) && decl.node.nodeType === ParseNodeType.Function) {
                const fnNode = decl.node as FunctionNode;
                if (!visitedFuncs.has(fnNode.id)) {
                    visitedFuncs.add(fnNode.id);
                    return this._suiteHandlesKbi(fnNode.d.suite, requireInterruptMain, visitedFuncs);
                }
            }
        }
        return false;
    }

    private _dispatchesKeyboardInterrupt(clause: ExceptNode, requireInterruptMain: boolean): boolean {
        let dispatched = false;
        const checker = this;
        const walker = new (class extends ParseTreeWalker {
            override visitFunction(): boolean {
                return false;
            }
            override visitClass(): boolean {
                return false;
            }
            override visitLambda(): boolean {
                return false;
            }
            override visitIf(ifNode: IfNode): boolean {
                if (dispatched) {
                    return false;
                }
                if (
                    checker._testChecksKeyboardInterrupt(ifNode.d.testExpr) &&
                    checker._suiteHandlesKbi(ifNode.d.ifSuite, requireInterruptMain, new Set())
                ) {
                    dispatched = true;
                    return false;
                }
                return true;
            }
        })();
        walker.walk(clause.d.exceptSuite);
        return dispatched;
    }

    private _testChecksKeyboardInterrupt(expr: ExpressionNode): boolean {
        let found = false;
        const walker = new (class extends ParseTreeWalker {
            override visitCall(call: CallNode): boolean {
                if (found) {
                    return false;
                }
                if (
                    call.d.leftExpr.nodeType === ParseNodeType.Name &&
                    (call.d.leftExpr.d.value === 'isinstance' || call.d.leftExpr.d.value === 'issubclass') &&
                    call.d.args.length >= 2
                ) {
                    const target = call.d.args[1].d.valueExpr;
                    const items = target.nodeType === ParseNodeType.Tuple ? target.d.items : [target];
                    for (const item of items) {
                        if (
                            (item.nodeType === ParseNodeType.Name && item.d.value === 'KeyboardInterrupt') ||
                            (item.nodeType === ParseNodeType.MemberAccess &&
                                item.d.member.d.value === 'KeyboardInterrupt')
                        ) {
                            found = true;
                            return false;
                        }
                    }
                }
                return true;
            }
        })();
        walker.walk(expr);
        return found;
    }

    private _reportMisplacedKbiHelpers(suite: ParseNode, allowInIsInstanceDispatch: boolean) {
        const checker = this;
        const walker = new (class extends ParseTreeWalker {
            override visitTry(): boolean {
                // Skip nested try blocks (checked by their own visitTry) while continuing siblings
                return false;
            }
            override visitFunction(): boolean {
                return false;
            }
            override visitClass(): boolean {
                return false;
            }
            override visitLambda(): boolean {
                return false;
            }
            override visitIf(ifNode: IfNode): boolean {
                if (allowInIsInstanceDispatch && checker._testChecksKeyboardInterrupt(ifNode.d.testExpr)) {
                    if (ifNode.d.elseSuite) {
                        this.walk(ifNode.d.elseSuite);
                    }
                    return false;
                }
                return true;
            }
            override visitCall(call: CallNode): boolean {
                const name =
                    call.d.leftExpr.nodeType === ParseNodeType.Name
                        ? call.d.leftExpr.d.value
                        : call.d.leftExpr.nodeType === ParseNodeType.MemberAccess
                        ? call.d.leftExpr.d.member.d.value
                        : undefined;
                if (name && checker._misplacedKbiHelpers.has(name)) {
                    checker._evaluator.addDiagnostic(
                        DiagnosticRule.reportKeyboardInterruptHandling,
                        LocMessage.reportKeyboardInterruptMisplacedHelper().format({ name }),
                        call
                    );
                }
                return true;
            }
        })();
        walker.walk(suite);
    }

    // ---------------------------------------------------------------- #20: Subprocess, os.system, CLI join, test reload

    private _checkSubprocessEncodingCall(node: CallNode) {
        const hasUnpackedKwargs = node.d.args.some((a) => a.d.argCategory === ArgCategory.UnpackedDictionary);
        if (hasUnpackedKwargs) {
            return;
        }
        const hasEncoding = node.d.args.some((a) => a.d.name?.d.value === 'encoding');
        if (hasEncoding) {
            return;
        }

        const fullName = this._calleeFullName(node.d.leftExpr);
        const syntacticSubprocess = this._syntacticSubprocessCallName(node.d.leftExpr);
        const subprocessName = fullName && SUBPROCESS_TEXT_CALLS.has(fullName) ? fullName : syntacticSubprocess;

        if (subprocessName) {
            const isTextMode = node.d.args.some((a) => {
                const kw = a.d.name?.d.value;
                if (kw === 'text' || kw === 'universal_newlines') {
                    return isBoolLiteral(a.d.valueExpr, true);
                }
                if (kw === 'errors') {
                    return !isNoneLiteral(a.d.valueExpr);
                }
                return false;
            });
            if (isTextMode) {
                this._evaluator.addDiagnostic(
                    DiagnosticRule.reportSubprocessEncoding,
                    LocMessage.reportSubprocessEncoding().format({ name: subprocessName }),
                    node
                );
            }
            return;
        }

        const runningProcessName = this._runningProcessCallName(node.d.leftExpr, fullName);
        if (runningProcessName) {
            const isExplicitBytes = node.d.args.some(
                (a) => a.d.name?.d.value === 'text' && isBoolLiteral(a.d.valueExpr, false)
            );
            if (isExplicitBytes) {
                return;
            }
            const captures = node.d.args.some((a) => {
                const kw = a.d.name?.d.value;
                if (kw === 'capture_output' || kw === 'capture') {
                    return isBoolLiteral(a.d.valueExpr, true);
                }
                if (kw === 'stdout' || kw === 'stderr') {
                    return isPipeExpr(a.d.valueExpr);
                }
                return false;
            });
            if (captures) {
                this._evaluator.addDiagnostic(
                    DiagnosticRule.reportSubprocessEncoding,
                    LocMessage.reportSubprocessEncoding().format({ name: runningProcessName }),
                    node
                );
            }
        }
    }

    private _syntacticSubprocessCallName(callee: ExpressionNode): string | undefined {
        if (
            callee.nodeType === ParseNodeType.MemberAccess &&
            callee.d.leftExpr.nodeType === ParseNodeType.Name &&
            this._subprocessModuleAliases.has(callee.d.leftExpr.d.value)
        ) {
            const candidate = `subprocess.${callee.d.member.d.value}`;
            if (SUBPROCESS_TEXT_CALLS.has(candidate)) {
                return candidate;
            }
        }
        if (callee.nodeType === ParseNodeType.Name) {
            return this._subprocessCallAliases.get(callee.d.value);
        }
        return undefined;
    }

    private _runningProcessCallName(callee: ExpressionNode, fullName: string | undefined): string | undefined {
        if (callee.nodeType === ParseNodeType.Name && callee.d.value === 'RunningProcess') {
            return 'RunningProcess';
        }
        if (
            callee.nodeType === ParseNodeType.MemberAccess &&
            callee.d.member.d.value === 'run' &&
            callee.d.leftExpr.nodeType === ParseNodeType.Name &&
            callee.d.leftExpr.d.value === 'RunningProcess'
        ) {
            return 'RunningProcess.run';
        }
        if (fullName) {
            if (fullName === 'RunningProcess' || fullName.endsWith('.RunningProcess')) {
                return 'RunningProcess';
            }
            if (fullName.endsWith('.RunningProcess.run')) {
                return 'RunningProcess.run';
            }
        }
        return undefined;
    }

    private _checkOsSystemCall(node: CallNode) {
        const fullName = this._calleeFullName(node.d.leftExpr);
        let display: string | undefined;
        if (fullName && OS_SYSTEM_CALLS.has(fullName)) {
            display = fullName.endsWith('.popen') ? 'os.popen' : 'os.system';
        } else {
            const callee = node.d.leftExpr;
            if (
                callee.nodeType === ParseNodeType.MemberAccess &&
                callee.d.leftExpr.nodeType === ParseNodeType.Name &&
                this._osModuleAliases.has(callee.d.leftExpr.d.value) &&
                (callee.d.member.d.value === 'system' || callee.d.member.d.value === 'popen')
            ) {
                display = `os.${callee.d.member.d.value}`;
            } else if (callee.nodeType === ParseNodeType.Name) {
                display = this._osSystemAliases.get(callee.d.value);
            }
        }
        if (display) {
            this._evaluator.addDiagnostic(
                DiagnosticRule.reportOsSystemCall,
                LocMessage.reportOsSystemCall().format({ name: display }),
                node
            );
        }
    }

    private _checkSpaceJoinCliArgsCall(node: CallNode) {
        const callee = node.d.leftExpr;
        if (
            callee.nodeType !== ParseNodeType.MemberAccess ||
            callee.d.member.d.value !== 'join' ||
            getStringLiteral(callee.d.leftExpr) !== ' '
        ) {
            return;
        }
        if (
            node.d.args.length !== 1 ||
            node.d.args[0].d.name !== undefined ||
            node.d.args[0].d.argCategory !== ArgCategory.Simple
        ) {
            return;
        }
        const argExpr = node.d.args[0].d.valueExpr;
        const varName = extractCliArgVarName(argExpr);
        if (!varName || !CLI_ARG_NAME_RE.test(varName)) {
            return;
        }
        const argType = this._evaluator.getType(argExpr);
        if (argType && !isPossibleStringSequence(argType)) {
            return;
        }
        this._evaluator.addDiagnostic(
            DiagnosticRule.reportSpaceJoinCliArgs,
            LocMessage.reportSpaceJoinCliArgs().format({ name: ParseTreeUtils.printExpression(argExpr) }),
            node
        );
    }

    private _checkTestImportlibReloadCall(node: CallNode) {
        const fullName = this._calleeFullName(node.d.leftExpr);
        let isReload = fullName === 'importlib.reload';
        if (!isReload) {
            const callee = node.d.leftExpr;
            if (
                callee.nodeType === ParseNodeType.MemberAccess &&
                callee.d.member.d.value === 'reload' &&
                callee.d.leftExpr.nodeType === ParseNodeType.Name &&
                this._importlibModuleAliases.has(callee.d.leftExpr.d.value)
            ) {
                isReload = true;
            } else if (callee.nodeType === ParseNodeType.Name && this._importlibReloadAliases.has(callee.d.value)) {
                isReload = true;
            }
        }
        if (isReload) {
            this._evaluator.addDiagnostic(
                DiagnosticRule.reportTestImportlibReload,
                LocMessage.reportTestImportlibReload(),
                node
            );
        }
    }

    private _checkFileLength() {
        const ruleLevel = this._rules.reportFileTooLong;
        if (ruleLevel === 'none') {
            return;
        }
        const sourceText = this._fileInfo.sourceText ?? '';
        if (sourceText.length === 0) {
            return;
        }
        const lineCount = sourceText.endsWith('\n') ? this._lines.length - 1 : this._lines.length;
        const warnLimit = this._options.fileMaxLinesWarn;
        const errorLimit = this._options.fileMaxLinesError;

        let effectiveLevel: DiagnosticLevel | undefined;
        let limit = 0;
        if (errorLimit > 0 && lineCount > errorLimit) {
            effectiveLevel = ruleLevel;
            limit = errorLimit;
        } else if (warnLimit > 0 && lineCount > warnLimit) {
            effectiveLevel = ruleLevel === 'information' || ruleLevel === 'hint' ? ruleLevel : 'warning';
            limit = warnLimit;
        } else {
            return;
        }

        const firstLineLen = Math.min(sourceText.length, Math.max(1, (this._lines[0] ?? '').length));
        const diag = this._fileInfo.diagnosticSink.addDiagnosticWithTextRange(
            effectiveLevel,
            LocMessage.reportFileTooLong().format({ lines: lineCount, limit }),
            { start: 0, length: firstLineLen }
        );
        diag?.setRule(DiagnosticRule.reportFileTooLong);
    }

    // ---------------------------------------------------------------- Slice B & C: Dict bags, access, deserializers

    private _checkCoreAnnotation(annotation: ExpressionNode, type: Type, allowEdgeBag: boolean) {
        if (this._rules.reportDictRecord === 'none') {
            return;
        }
        if (isTypeGuardReturn(type)) {
            return;
        }
        if (isHeteroOrNestedDict(type, new Set())) {
            this._evaluator.addDiagnostic(
                DiagnosticRule.reportDictRecord,
                LocMessage.reportDictRecord().format({ type: ParseTreeUtils.printExpression(annotation) }),
                annotation
            );
            return;
        }
        if (!allowEdgeBag && isBagType(type, new Set())) {
            this._evaluator.addDiagnostic(
                DiagnosticRule.reportDictRecord,
                LocMessage.reportDictRecord().format({ type: ParseTreeUtils.printExpression(annotation) }),
                annotation
            );
        }
    }

    private _checkAliasTarget(expr: ExpressionNode, type: Type) {
        if (this._rules.reportDictRecord !== 'none') {
            if (isBagType(type, new Set()) || isHeteroOrNestedDict(type, new Set())) {
                this._evaluator.addDiagnostic(
                    DiagnosticRule.reportDictRecord,
                    LocMessage.reportDictRecord().format({ type: ParseTreeUtils.printExpression(expr) }),
                    expr
                );
            }
        }
        if (!this._inStringlyEdge() && this._rules.reportStringLiteralUnion !== 'none') {
            this._checkStringLiteralUnion(expr, type, /* atDefinition */ true);
        }
    }

    private _checkStructField(
        node: TypeAnnotationNode,
        fieldName: string,
        annType: Type,
        isEdgeClass: boolean,
        isTypedDict: boolean
    ) {
        const annNode = node.d.annotation;
        if (this._rules.reportDictRecord !== 'none') {
            const isBadField =
                isBagType(annType, new Set()) ||
                isHeteroOrNestedDict(annType, new Set()) ||
                (isTypedDict && isUntypedTypedDictField(annType));
            if (isBadField) {
                this._evaluator.addDiagnostic(
                    DiagnosticRule.reportDictRecord,
                    LocMessage.reportDictRecord().format({ type: ParseTreeUtils.printExpression(annNode) }),
                    annNode
                );
            }
        }
        if (this._rules.reportTupleRecord !== 'none' && hasRecordTuple(annType, new Set())) {
            this._evaluator.addDiagnostic(
                DiagnosticRule.reportTupleRecord,
                LocMessage.reportTupleRecord().format({ type: ParseTreeUtils.printExpression(annNode) }),
                annNode
            );
        }
        if (!isEdgeClass) {
            if (this._rules.reportStringLiteralUnion !== 'none') {
                this._checkStringLiteralUnion(annNode, annType, /* atDefinition */ false);
            }
            if (this._rules.reportStringlyTypedField !== 'none' && !isTypedDict) {
                const lineText = this._lines[this._lineOf(node.start)] ?? '';
                if (
                    isPlainStrOrOptionalStr(annType) &&
                    (CLOSED_SET_FIELD_RE.test(fieldName) || QUOTED_ALTERNATIVES_RE.test(lineText))
                ) {
                    this._evaluator.addDiagnostic(
                        DiagnosticRule.reportStringlyTypedField,
                        LocMessage.reportStringlyTypedField().format({ name: fieldName }),
                        node
                    );
                }
            }
        }
    }

    private _checkFunctionalTypedDict(node: AssignmentNode): boolean {
        const rhs = node.d.rightExpr;
        if (rhs.nodeType !== ParseNodeType.Call) {
            return false;
        }
        const calleeName = this._calleeFullName(rhs.d.leftExpr);
        const isTdCall =
            calleeName === 'typing.TypedDict' ||
            calleeName === 'typing_extensions.TypedDict' ||
            (rhs.d.leftExpr.nodeType === ParseNodeType.Name && rhs.d.leftExpr.d.value === 'TypedDict');
        if (!isTdCall) {
            return false;
        }
        const fieldsArg =
            rhs.d.args.find((a) => a.d.name?.d.value === 'fields')?.d.valueExpr ??
            (rhs.d.args.length >= 2 ? rhs.d.args[1].d.valueExpr : undefined);
        if (!fieldsArg || fieldsArg.nodeType !== ParseNodeType.Dictionary) {
            return true;
        }
        // Mark the fields dict literal as checked so it's not misreported as a record literal
        this._checkedDictLiterals.add(fieldsArg.id);
        if (this._rules.reportDictRecord === 'none') {
            return true;
        }
        for (const entry of fieldsArg.d.items) {
            if (entry.nodeType === ParseNodeType.DictionaryKeyEntry) {
                const fieldType = this._evaluator.getTypeOfAnnotation(entry.d.valueExpr);
                if (
                    isBagType(fieldType, new Set()) ||
                    isHeteroOrNestedDict(fieldType, new Set()) ||
                    isUntypedTypedDictField(fieldType)
                ) {
                    this._evaluator.addDiagnostic(
                        DiagnosticRule.reportDictRecord,
                        LocMessage.reportDictRecord().format({
                            type: ParseTreeUtils.printExpression(entry.d.valueExpr),
                        }),
                        entry.d.valueExpr
                    );
                }
            }
        }
        return true;
    }

    private _looksLikeTypeAliasRhs(expr: ExpressionNode): boolean {
        if (expr.nodeType === ParseNodeType.Index) {
            const base = expr.d.leftExpr;
            const baseType = this._evaluator.getType(base);
            if (baseType && (isInstantiableClass(baseType) || isSpecialFormType(base))) {
                return true;
            }
        }
        if (expr.nodeType === ParseNodeType.BinaryOperation && expr.d.operator === OperatorType.BitwiseOr) {
            return this._looksLikeTypeAliasRhs(expr.d.leftExpr) || this._looksLikeTypeAliasRhs(expr.d.rightExpr);
        }
        if (expr.nodeType === ParseNodeType.Name) {
            const t = this._evaluator.getType(expr);
            if (
                t &&
                isInstantiableClass(t) &&
                (isDictLike(t) || isBagType(t, new Set()) || isHeteroOrNestedDict(t, new Set()))
            ) {
                return true;
            }
            // Alias to another type alias (e.g. `Again = Outer`)
            if (expr.d.value.length > 0 && /^[A-Z]/.test(expr.d.value)) {
                const decls = this._evaluator.getDeclInfoForNameNode(expr)?.decls ?? [];
                if (decls.some((d) => d.node.parent?.nodeType === ParseNodeType.Assignment)) {
                    const resolved = this._evaluator.getTypeOfAnnotation(expr);
                    return isBagType(resolved, new Set()) || isHeteroOrNestedDict(resolved, new Set());
                }
            }
        }
        return false;
    }

    private _checkValueExpr(expr: ExpressionNode, expectedType: Type | undefined, inReturn: boolean) {
        if (this._rules.reportDictRecord === 'none') {
            return;
        }
        if (expr.nodeType === ParseNodeType.Ternary) {
            const tern = expr as TernaryNode;
            this._checkValueExpr(tern.d.ifExpr, expectedType, inReturn);
            this._checkValueExpr(tern.d.elseExpr, expectedType, inReturn);
            return;
        }
        if (expr.nodeType === ParseNodeType.Dictionary) {
            this._checkDictLiteral(expr, expectedType, inReturn);
            return;
        }
        if (expr.nodeType === ParseNodeType.Call) {
            this._checkDictKwargCall(expr, expectedType);
            return;
        }
        if (
            (expr.nodeType === ParseNodeType.List || expr.nodeType === ParseNodeType.Tuple) &&
            expectedType &&
            allowsRecordLiteralByExpectedType(expectedType)
        ) {
            const items = expr.nodeType === ParseNodeType.List ? expr.d.items : expr.d.items;
            for (const item of items) {
                if (item.nodeType === ParseNodeType.Dictionary) {
                    this._checkedDictLiterals.add(item.id);
                }
            }
        }
    }

    private _checkDictLiteral(node: DictionaryNode, expectedType: Type | undefined, inReturn: boolean) {
        if (this._checkedDictLiterals.has(node.id)) {
            return;
        }
        this._checkedDictLiterals.add(node.id);

        if (expectedType && allowsRecordLiteralByExpectedType(expectedType)) {
            return;
        }
        const inferredExpected = this._evaluator.getExpectedType(node)?.type;
        if (inferredExpected && allowsRecordLiteralByExpectedType(inferredExpected)) {
            return;
        }

        let strKeyCount = 0;
        let hasSpread = false;
        let spreadAllSafe = true;
        const spreadValueTypes = new Set<string>();
        const valueTypes = new Set<string>();

        for (const entry of node.d.items) {
            if (entry.nodeType === ParseNodeType.DictionaryExpandEntry) {
                hasSpread = true;
                const spreadType = this._evaluator.getType(entry.d.expr);
                if (!spreadType || !isSafeHomogeneousOrEnv(spreadType)) {
                    spreadAllSafe = false;
                } else if (
                    isClassInstance(spreadType) &&
                    spreadType.priv.typeArgs &&
                    spreadType.priv.typeArgs.length >= 2
                ) {
                    spreadValueTypes.add(
                        this._evaluator.printType(this._evaluator.stripLiteralValue(spreadType.priv.typeArgs[1]))
                    );
                }
                continue;
            }
            if (entry.nodeType !== ParseNodeType.DictionaryKeyEntry) {
                return;
            }
            const key = getStringLiteral(entry.d.keyExpr);
            if (key === undefined || !/^[A-Za-z_][A-Za-z0-9_]*$/.test(key)) {
                return; // non-identifier keys like {"-p": "pkg", "--jobs": 4} are lookup tables
            }
            strKeyCount++;
            const valType = this._evaluator.getType(entry.d.valueExpr);
            valueTypes.add(valType ? this._evaluator.printType(this._evaluator.stripLiteralValue(valType)) : '?');
        }

        const isUnsafeSingleSpreadPatch = hasSpread && !spreadAllSafe && strKeyCount >= 1;
        if (strKeyCount < 2 && !isUnsafeSingleSpreadPatch) {
            return;
        }

        const dictType = this._evaluator.getType(node);
        if (dictType && isClassInstance(dictType) && ClassType.isTypedDictClass(dictType)) {
            return;
        }

        // `{**os.environ, "FOO": "1", "BAR": "2"}`: safe spread + uniform matching value type
        if (hasSpread && spreadAllSafe && valueTypes.size === 1) {
            const addedType = [...valueTypes][0];
            if (spreadValueTypes.size === 0 || (spreadValueTypes.size === 1 && spreadValueTypes.has(addedType))) {
                return;
            }
        }

        // Uniform constant lookup tables outside return/yield/json.dumps (e.g. `LABELS = {"ok": "OK", "bad": "BAD"}`)
        if (!inReturn && !hasSpread && valueTypes.size === 1 && this._isUniformLookupLiteral(node)) {
            return;
        }

        this._evaluator.addDiagnostic(DiagnosticRule.reportDictRecord, LocMessage.reportDictRecordLiteral(), node);
    }

    private _isUniformLookupLiteral(node: DictionaryNode): boolean {
        for (const entry of node.d.items) {
            if (entry.nodeType !== ParseNodeType.DictionaryKeyEntry) {
                return false;
            }
            const val = entry.d.valueExpr;
            const valType = this._evaluator.getType(val);
            if (!valType) {
                return false;
            }
            const stripped = this._evaluator.stripLiteralValue(valType);
            if (isFunction(stripped) || isOverloaded(stripped)) {
                continue;
            }
            if (isClassInstance(stripped) && ClassType.isEnumClass(stripped)) {
                if (val.nodeType === ParseNodeType.MemberAccess) {
                    continue;
                }
                return false;
            }
            if (isClassInstance(stripped) && ClassType.isBuiltIn(stripped, ['str', 'int', 'float', 'bool'])) {
                if (isStaticScalarLiteral(val)) {
                    continue;
                }
                return false;
            }
            return false;
        }
        return true;
    }

    private _checkInlineJsonDumpCall(node: CallNode) {
        const fullName = this._calleeFullName(node.d.leftExpr);
        if (fullName !== 'json.dumps' && fullName !== 'json.dump') {
            return;
        }
        if (node.d.args.length > 0 && node.d.args[0].d.valueExpr.nodeType === ParseNodeType.Dictionary) {
            this._checkDictLiteral(node.d.args[0].d.valueExpr, undefined, /* inReturn */ true);
        }
    }

    private _checkDictKwargCall(node: CallNode, expectedType: Type | undefined) {
        if (this._checkedKwargDictCalls.has(node.id)) {
            return;
        }
        const kwArgs = node.d.args.filter((a) => a.d.name !== undefined);
        if (kwArgs.length < 2) {
            return;
        }
        const calleeType = this._evaluator.getType(node.d.leftExpr);
        if (!calleeType || !isInstantiableClass(calleeType) || !ClassType.isBuiltIn(calleeType, 'dict')) {
            return;
        }
        this._checkedKwargDictCalls.add(node.id);
        expectedType ??= this._evaluator.getExpectedType(node)?.type;

        if (expectedType && allowsRecordLiteralByExpectedType(expectedType)) {
            return;
        }
        const posArgs = node.d.args.filter((a) => a.d.name === undefined);
        if (posArgs.length > 0) {
            const arg0Type = this._evaluator.getType(posArgs[0].d.valueExpr);
            if (arg0Type && isSafeHomogeneousOrEnv(arg0Type)) {
                return;
            }
        }
        this._evaluator.addDiagnostic(DiagnosticRule.reportDictRecord, LocMessage.reportDictRecordKwargs(), node);
    }

    private _checkDictMethodCall(node: CallNode) {
        if (node.d.leftExpr.nodeType !== ParseNodeType.MemberAccess) {
            return;
        }
        const member = node.d.leftExpr.d.member.d.value;
        const receiver = node.d.leftExpr.d.leftExpr;
        if (member === 'get' || member === 'pop' || member === 'setdefault') {
            if (node.d.args.length > 0 && !node.d.args[0].d.name) {
                const key = getStringLiteral(node.d.args[0].d.valueExpr);
                if (key !== undefined) {
                    const isRead = member === 'get';
                    this._checkDictAccess(receiver, node, `.${member}()`, JSON.stringify(key), isRead);
                }
            }
        } else if (member === 'update') {
            const hasKwargs = node.d.args.some((a) => a.d.name !== undefined);
            const hasStrDictArg =
                node.d.args.length > 0 &&
                !node.d.args[0].d.name &&
                node.d.args[0].d.valueExpr.nodeType === ParseNodeType.Dictionary &&
                (node.d.args[0].d.valueExpr as DictionaryNode).d.items.some(
                    (it) =>
                        it.nodeType === ParseNodeType.DictionaryKeyEntry && getStringLiteral(it.d.keyExpr) !== undefined
                );
            if (hasKwargs || hasStrDictArg) {
                this._checkDictAccess(receiver, node, '.update()', 'keys', /* isRead */ false);
            }
        }
    }

    private _checkDictAccess(
        receiver: ExpressionNode,
        reportNode: ParseNode,
        op: string,
        keyDisplay: string,
        isRead: boolean
    ) {
        if (this._isEdgeHelperModule) {
            return;
        }
        const recvType = this._evaluator.getType(receiver);
        if (!recvType) {
            return;
        }
        if (isSafeDictAccessReceiver(recvType)) {
            return;
        }
        if (isRead && this._inTypedParseEdge()) {
            return;
        }
        if (isUntypedOrBagDictReceiver(recvType)) {
            this._evaluator.addDiagnostic(
                DiagnosticRule.reportUntypedDictAccess,
                LocMessage.reportUntypedDictAccess().format({ op, key: keyDisplay }),
                reportNode
            );
        }
    }

    private _checkDeserializerCall(node: CallNode) {
        const fullName = this._calleeFullName(node.d.leftExpr);
        if (!fullName || !this._deserializers.has(fullName)) {
            return;
        }
        if (this._inTypedParseEdge()) {
            // Safe inside typed parse edge: record range to tolerate direct reportAny on narrowed bindings
            if (this._isNarrowedDeserializerCall(node)) {
                this._safeDeserializerRanges.push(
                    convertOffsetsToRange(node.start, TextRange.getEnd(node), this._fileInfo.lines)
                );
            }
            return;
        }
        if (this._rules.reportUntypedDeserializer !== 'none') {
            this._evaluator.addDiagnostic(
                DiagnosticRule.reportUntypedDeserializer,
                LocMessage.reportUntypedDeserializer().format({ name: fullName }),
                node
            );
        }
    }

    private _isNarrowedDeserializerCall(node: CallNode): boolean {
        // `doc: object = json.loads(raw)` or `doc: JsonValue = json.loads(raw)`
        if (node.parent?.nodeType === ParseNodeType.Assignment) {
            const assign = node.parent as AssignmentNode;
            if (assign.d.rightExpr === node && assign.d.leftExpr.nodeType === ParseNodeType.TypeAnnotation) {
                const targetType = this._evaluator.getTypeOfAnnotation(assign.d.leftExpr.d.annotation);
                return !isAnyOrUnknown(targetType);
            }
        }
        // Passed directly into a narrowing call like `isinstance(json.loads(raw), dict)` or `as_object(json.loads(raw))`
        if (node.parent?.nodeType === ParseNodeType.Argument) {
            return true;
        }
        return false;
    }

    private _suppressScopedDeserializerReportAny() {
        if (this._safeDeserializerRanges.length === 0) {
            return;
        }
        this._fileInfo.diagnosticSink.filterDiagnostics((diag) => {
            if (diag.getRule() !== DiagnosticRule.reportAny) {
                return true;
            }
            return !this._safeDeserializerRanges.some(
                (r) => diag.range.start.line >= r.start.line && diag.range.end.line <= r.end.line
            );
        });
    }

    private _markMutationTargets(target: ExpressionNode) {
        if (target.nodeType === ParseNodeType.Index) {
            this._mutationIndexNodes.add(target.id);
        } else if (target.nodeType === ParseNodeType.Tuple) {
            target.d.items.forEach((it) => this._markMutationTargets(it));
        } else if (target.nodeType === ParseNodeType.List) {
            target.d.items.forEach((it) => this._markMutationTargets(it));
        } else if (target.nodeType === ParseNodeType.TypeAnnotation) {
            this._markMutationTargets(target.d.valueExpr);
        }
    }

    // ---------------------------------------------------------------- reportTupleRecord

    private _checkTupleUnpacking(node: AssignmentNode) {
        const target = node.d.leftExpr;
        const value = node.d.rightExpr;
        if (
            (target.nodeType !== ParseNodeType.Tuple && target.nodeType !== ParseNodeType.List) ||
            value.nodeType !== ParseNodeType.Call
        ) {
            return;
        }
        const calleeType = this._evaluator.getType(value.d.leftExpr);
        if (!calleeType || !this._isFirstPartyCallable(calleeType)) {
            return;
        }
        const resultType = this._evaluator.getType(value);
        if (resultType && isClassInstance(resultType) && isTupleClass(resultType) && isRecordTuple(resultType)) {
            this._evaluator.addDiagnostic(
                DiagnosticRule.reportTupleRecord,
                LocMessage.reportTupleRecordUnpack().format({
                    name: ParseTreeUtils.printExpression(value.d.leftExpr),
                    type: this._evaluator.printType(resultType),
                }),
                target
            );
        }
    }

    private _isFirstPartyCallable(type: Type): boolean {
        const uri = isFunction(type) ? type.shared.declaration?.uri : undefined;
        return uri !== undefined && isFirstPartyUri(uri);
    }

    // ---------------------------------------------------------------- Slice A: Stringly & Literal & StrEnum

    private _checkStringLiteralUnion(node: ExpressionNode, type: Type, atDefinition: boolean) {
        if (hasStringLiteralUnion(type, new Set(), atDefinition)) {
            this._evaluator.addDiagnostic(
                DiagnosticRule.reportStringLiteralUnion,
                LocMessage.reportStringLiteralUnion().format({ type: ParseTreeUtils.printExpression(node) }),
                node
            );
        }
    }

    private _recordComparison(subject: ExpressionNode, literals: string[], multiTagContainer: boolean) {
        const subjectType = this._evaluator.getType(subject);
        if (!subjectType) {
            return;
        }

        // StrEnum compared against string literal
        if (this._rules.reportStrEnum !== 'none' && isStrEnumType(subjectType)) {
            this._evaluator.addDiagnostic(
                DiagnosticRule.reportStrEnum,
                LocMessage.reportStrEnumComparison().format({ name: ParseTreeUtils.printExpression(subject) }),
                subject
            );
            return;
        }

        if (this._rules.reportStringlyTyped === 'none') {
            return;
        }

        const tags = literals.filter(isClosedSetTag);
        if (tags.length === 0) {
            return;
        }

        const subjectInfo = this._stringSubjectInfo(subject, subjectType);
        if (!subjectInfo) {
            return;
        }

        let group = this._stringComparisons.get(subjectInfo.key);
        if (!group) {
            group = {
                shortName: subjectInfo.shortName,
                isLiteralUnion: hasStringLiteralUnion(subjectType, new Set()),
                hasMultiTagContainer: false,
                literals: new Set(),
                sites: [],
            };
            this._stringComparisons.set(subjectInfo.key, group);
        }
        if (multiTagContainer) {
            group.hasMultiTagContainer = true;
        }
        tags.forEach((value) => group!.literals.add(value));
        group.sites.push({ node: subject, name: ParseTreeUtils.printExpression(subject) });
    }

    private _unwrapStringSubject(expr: ExpressionNode): ExpressionNode {
        let cur = expr;
        for (let depth = 0; depth < 8; depth++) {
            if (cur.nodeType === ParseNodeType.BinaryOperation && cur.d.operator === OperatorType.Or) {
                if (getStringLiteral(cur.d.rightExpr) !== undefined) {
                    cur = cur.d.leftExpr;
                    continue;
                }
            }
            if (cur.nodeType === ParseNodeType.Call) {
                const callee = cur.d.leftExpr;
                // `str(inner)`
                if (
                    cur.d.args.length === 1 &&
                    !cur.d.args[0].d.name &&
                    callee.nodeType === ParseNodeType.Name &&
                    callee.d.value === 'str'
                ) {
                    cur = cur.d.args[0].d.valueExpr;
                    continue;
                }
                // `inner.strip()`, `inner.lower()`, `inner.upper()`, `inner.casefold()`, `inner.lstrip()`, `inner.rstrip()`
                if (
                    callee.nodeType === ParseNodeType.MemberAccess &&
                    (cur.d.args.length === 0 ||
                        (cur.d.args.length === 1 && getStringLiteral(cur.d.args[0].d.valueExpr) !== undefined)) &&
                    STRING_NORMALIZER_METHODS.has(callee.d.member.d.value)
                ) {
                    cur = callee.d.leftExpr;
                    continue;
                }
            }
            break;
        }
        return cur;
    }

    private _firstPartyReceiverKey(receiver: ExpressionNode): string | undefined {
        const recvType = this._evaluator.getType(receiver);
        if (recvType) {
            if (isModule(recvType)) {
                return undefined;
            }
            const parts = unwrapOptionalParts(recvType);
            if (parts.some((p) => isClassInstance(p) && isCounterOrEnviron(p))) {
                return undefined;
            }
        }
        if (receiver.nodeType === ParseNodeType.Name) {
            const decls = this._evaluator.getDeclInfoForNameNode(receiver)?.decls ?? [];
            if (decls.length === 0 || decls.some((d) => !isFirstPartyUri(d.uri))) {
                return undefined;
            }
            const primary = decls[0];
            return `${primary.uri.key}:${primary.node.id}`;
        }
        if (receiver.nodeType === ParseNodeType.MemberAccess) {
            const leftType = this._evaluator.getType(receiver.d.leftExpr);
            if (!leftType || isModule(leftType)) {
                return undefined;
            }
            const ownerClass = unwrapClassInstance(leftType);
            if (!ownerClass || !isFirstPartyUri(ownerClass.shared.fileUri)) {
                return undefined;
            }
            return `${ownerClass.shared.fullName}.${receiver.d.member.d.value}`;
        }
        return undefined;
    }

    private _stringSubjectInfo(
        subject: ExpressionNode,
        subjectType: Type
    ): { key: string; shortName: string } | undefined {
        if (!isStrOrOptionalStr(subjectType)) {
            return undefined;
        }

        const inner = this._unwrapStringSubject(subject);

        if (inner.nodeType === ParseNodeType.Name) {
            const name = inner.d.value;
            if (isDunderName(name)) {
                return undefined;
            }
            const decls = this._evaluator.getDeclInfoForNameNode(inner)?.decls ?? [];
            if (decls.length === 0 || decls.some((d) => !isFirstPartyUri(d.uri))) {
                return undefined;
            }
            const primary = decls[0];
            return { key: `${primary.uri.key}:${primary.node.id}`, shortName: name };
        }

        if (inner.nodeType === ParseNodeType.MemberAccess) {
            const member = inner.d.member.d.value;
            if (isDunderName(member)) {
                return undefined;
            }
            const leftType = this._evaluator.getType(inner.d.leftExpr);
            if (!leftType || isModule(leftType)) {
                return undefined;
            }
            const ownerClass = unwrapClassInstance(leftType);
            if (!ownerClass || !isFirstPartyUri(ownerClass.shared.fileUri)) {
                return undefined;
            }
            return { key: `${ownerClass.shared.fullName}.${member}`, shortName: member };
        }

        // String-keyed dict/TypedDict index: `row["status"] == "cancelled"`
        if (inner.nodeType === ParseNodeType.Index && inner.d.items.length === 1 && !inner.d.items[0].d.name) {
            const keyStr = getStringLiteral(inner.d.items[0].d.valueExpr);
            if (keyStr !== undefined && /^[A-Za-z_][A-Za-z0-9_]*$/.test(keyStr)) {
                const recvKey = this._firstPartyReceiverKey(inner.d.leftExpr);
                if (recvKey) {
                    return { key: `${recvKey}[${keyStr}]`, shortName: keyStr };
                }
            }
        }

        // String-keyed dict/TypedDict `.get("payment_split_mode", ...)`
        if (
            inner.nodeType === ParseNodeType.Call &&
            inner.d.leftExpr.nodeType === ParseNodeType.MemberAccess &&
            inner.d.leftExpr.d.member.d.value === 'get' &&
            inner.d.args.length >= 1 &&
            !inner.d.args[0].d.name
        ) {
            const keyStr = getStringLiteral(inner.d.args[0].d.valueExpr);
            if (keyStr !== undefined && /^[A-Za-z_][A-Za-z0-9_]*$/.test(keyStr)) {
                const recvKey = this._firstPartyReceiverKey(inner.d.leftExpr.d.leftExpr);
                if (recvKey) {
                    return { key: `${recvKey}[${keyStr}]`, shortName: keyStr };
                }
            }
        }

        return undefined;
    }

    private _reportStringlyTyped() {
        for (const group of this._stringComparisons.values()) {
            const shouldReport =
                group.literals.size >= 2 ||
                group.hasMultiTagContainer ||
                (group.literals.size >= 1 && (CLOSED_SET_NAME_RE.test(group.shortName) || group.isLiteralUnion));
            if (!shouldReport) {
                continue;
            }
            const values = [...group.literals]
                .sort()
                .map((value) => JSON.stringify(value))
                .join(', ');
            for (const site of group.sites) {
                this._evaluator.addDiagnostic(
                    DiagnosticRule.reportStringlyTyped,
                    LocMessage.reportStringlyTyped().format({ name: site.name, values }),
                    site.node
                );
            }
        }
    }

    // ---------------------------------------------------------------- callee resolution

    private _calleeFullName(callee: ExpressionNode): string | undefined {
        // Several independent rules inspect the same call during this file's walk.
        if (!this._calleeNames.has(callee.id)) {
            this._calleeNames.set(callee.id, this._resolveCalleeName(callee));
        }
        return this._calleeNames.get(callee.id);
    }

    private _resolveCalleeName(callee: ExpressionNode): string | undefined {
        const calleeType = this._evaluator.getType(callee);
        if (!calleeType) {
            return undefined;
        }
        if (isFunction(calleeType)) {
            return calleeType.shared.fullName;
        }
        if (isOverloaded(calleeType)) {
            const overloads = OverloadedType.getOverloads(calleeType);
            if (overloads.length > 0) {
                return overloads[0].shared.fullName;
            }
        }
        if (isInstantiableClass(calleeType)) {
            return calleeType.shared.fullName;
        }
        return undefined;
    }
}

// -------------------------------------------------------------------- pure helpers

function isFirstPartyUri(uri: Uri): boolean {
    if (isStubFile(uri)) {
        return false;
    }
    const key = uri.key;
    return !key.includes('site-packages') && !key.includes('dist-packages') && !key.includes('typeshed');
}

function isDunderName(name: string): boolean {
    return name.length >= 4 && name.startsWith('__') && name.endsWith('__');
}

function aliasName(type: Type): string | undefined {
    if (isTypeVar(type) && type.shared.recursiveAlias) {
        return type.shared.recursiveAlias.name;
    }
    return type.props?.typeAliasInfo?.shared.name;
}

function isWireBagAlias(type: Type): boolean {
    const name = aliasName(type);
    return name !== undefined && boundaryTypeAliases.has(name);
}

function isDictLike(type: ClassType): boolean {
    if (ClassType.isTypedDictClass(type)) {
        return false;
    }
    if (type.shared.fullName === 'collections.Counter' || type.shared.fullName === 'os._Environ') {
        return false;
    }
    return ClassType.isBuiltIn(type, dictLikeClasses);
}

function isCounterOrEnviron(type: ClassType): boolean {
    return (
        type.shared.fullName === 'collections.Counter' ||
        type.shared.fullName === 'os._Environ' ||
        type.shared.name === '_Environ'
    );
}

function isStrClass(type: Type): boolean {
    return isClassInstance(type) && ClassType.isBuiltIn(type, 'str');
}

function isNoneType(type: Type): boolean {
    return isClassInstance(type) && ClassType.isBuiltIn(type, 'NoneType');
}

function unwrapOptionalParts(type: Type): Type[] {
    if (isUnion(type)) {
        return type.priv.subtypes.filter((s) => !isNoneType(s));
    }
    return isNoneType(type) ? [] : [type];
}

function unwrapClassInstance(type: Type): ClassType | undefined {
    const parts = unwrapOptionalParts(type);
    if (parts.length === 1 && isClassInstance(parts[0])) {
        return parts[0];
    }
    return undefined;
}

function isRecordTuple(type: ClassType): boolean {
    const args = type.priv.tupleTypeArgs;
    return args !== undefined && args.length >= 2 && !isUnboundedTupleClass(type);
}

function hasRecordTuple(type: Type, seen: Set<Type>): boolean {
    if (seen.has(type)) {
        return false;
    }
    seen.add(type);
    if (isUnion(type)) {
        return type.priv.subtypes.some((s) => hasRecordTuple(s, seen));
    }
    if (!isClassInstance(type) && !isInstantiableClass(type)) {
        return false;
    }
    if (isTupleClass(type) && type.priv.tupleTypeArgs) {
        if (isRecordTuple(type)) {
            return true;
        }
        return type.priv.tupleTypeArgs.some((arg) => hasRecordTuple(arg.type, seen));
    }
    return (type.priv.typeArgs ?? []).some((arg) => hasRecordTuple(arg, seen));
}

function isBareObjectType(type: Type): boolean {
    const parts = unwrapOptionalParts(type);
    return parts.some((p) => isClassInstance(p) && ClassType.isBuiltIn(p, 'object'));
}

function isTypeGuardReturn(type: Type): boolean {
    return (
        isClassInstance(type) &&
        (type.shared.fullName === 'typing.TypeGuard' || type.shared.fullName === 'typing.TypeIs')
    );
}

function isUntypedTypedDictField(type: Type): boolean {
    const parts = unwrapOptionalParts(type);
    return parts.some(
        (p) => isAnyOrUnknown(p) || isWireBagAlias(p) || (isClassInstance(p) && ClassType.isBuiltIn(p, 'object'))
    );
}

/**
 * True if `type` is an untyped bag (wire alias, bare dict, dict with Any/Unknown/object value,
 * or a container/union carrying one).
 */
function isBagType(type: Type, seen: Set<Type>): boolean {
    if (seen.has(type)) {
        return false;
    }
    seen.add(type);
    if (isWireBagAlias(type)) {
        return true;
    }
    if (isUnion(type)) {
        return type.priv.subtypes.some((s) => isBagType(s, seen));
    }
    if (!isClassInstance(type) && !isInstantiableClass(type)) {
        return false;
    }
    if (isDictLike(type)) {
        const args = type.priv.typeArgs;
        if (!args || args.length < 2) {
            return true; // bare dict / Mapping
        }
        const [k, v] = args;
        if (isAnyOrUnknown(k) || isAnyOrUnknown(v)) {
            return true;
        }
        // Read-only `Mapping[object, object]` is the canonical type-safe JSON narrowing target
        // (`isinstance(x, Mapping)`), whereas `dict[str, object]` / `Mapping[str, object]` is a bag.
        if (
            ClassType.isBuiltIn(type, 'Mapping') &&
            isClassInstance(k) &&
            ClassType.isBuiltIn(k, 'object') &&
            isClassInstance(v) &&
            ClassType.isBuiltIn(v, 'object')
        ) {
            return false;
        }
        if (containsUntypedOrWireValue(v, new Set())) {
            return true;
        }
        return false;
    }
    return (type.priv.typeArgs ?? []).some((arg) => isBagType(arg, seen));
}

function containsUntypedOrWireValue(type: Type, seen: Set<Type>): boolean {
    if (seen.has(type)) {
        return false;
    }
    seen.add(type);
    if (isAnyOrUnknown(type) || isWireBagAlias(type)) {
        return true;
    }
    if (isUnion(type)) {
        return type.priv.subtypes.some((s) => containsUntypedOrWireValue(s, seen));
    }
    if (!isClassInstance(type) && !isInstantiableClass(type)) {
        return false;
    }
    if (ClassType.isBuiltIn(type, 'object')) {
        return true;
    }
    return (type.priv.typeArgs ?? []).some((arg) => containsUntypedOrWireValue(arg, seen));
}

/**
 * Edge/serializer return check (SD002): rejects Any, Unknown, bare object, and all bag types.
 */
function isEdgeBagReturnType(type: Type, seen: Set<Type>): boolean {
    if (seen.has(type)) {
        return false;
    }
    seen.add(type);
    if (isAnyOrUnknown(type) || isWireBagAlias(type)) {
        return true;
    }
    if (isUnion(type)) {
        return type.priv.subtypes.some((s) => isEdgeBagReturnType(s, seen));
    }
    if (!isClassInstance(type) && !isInstantiableClass(type)) {
        return false;
    }
    if (ClassType.isBuiltIn(type, 'object')) {
        return true;
    }
    if (isBagType(type, new Set())) {
        return true;
    }
    return (type.priv.typeArgs ?? []).some((arg) => isEdgeBagReturnType(arg, seen));
}

/**
 * Heterogeneous value union (`dict[str, str | int]`) or untyped nested dict (`dict[str, dict[str, float]]`).
 * Allows TypedDict unions (`dict[str, SlotsEvent | ReadyEvent]`) and domain-keyed nested record maps
 * (`dict[str, dict[LaneName, Slot]]`).
 */
function isHeteroOrNestedDict(type: Type, seen: Set<Type>): boolean {
    if (seen.has(type)) {
        return false;
    }
    seen.add(type);
    if (isWireBagAlias(type) || isBagType(type, new Set())) {
        return false; // handled as bag
    }
    if (isUnion(type)) {
        return type.priv.subtypes.some((s) => isHeteroOrNestedDict(s, seen));
    }
    if (!isClassInstance(type) && !isInstantiableClass(type)) {
        return false;
    }
    if (isDictLike(type)) {
        const args = type.priv.typeArgs ?? [];
        if (args.length >= 2) {
            const [k, v] = args;
            const kParts = unwrapOptionalParts(k);
            if (kParts.length >= 3) {
                return true;
            }
            const vParts = unwrapOptionalParts(v);
            if (isStrClass(k) && vParts.length >= 2) {
                const allTypedRecords = vParts.every(
                    (p) => isClassInstance(p) && (ClassType.isTypedDictClass(p) || ClassType.isDataClass(p))
                );
                if (!allTypedRecords) {
                    return true;
                }
            }
            if (vParts.length === 1 && isClassInstance(vParts[0]) && isDictLike(vParts[0])) {
                const innerArgs = vParts[0].priv.typeArgs ?? [];
                if (innerArgs.length < 2) {
                    return true;
                }
                const [ik, iv] = innerArgs;
                const domainKey = isClassInstance(ik) && (ClassType.isNewTypeClass(ik) || ClassType.isEnumClass(ik));
                const ivParts = unwrapOptionalParts(iv);
                const typedRecordVal =
                    ivParts.length > 0 &&
                    ivParts.every(
                        (p) => isClassInstance(p) && (ClassType.isDataClass(p) || ClassType.isTypedDictClass(p))
                    );
                if (!(domainKey && typedRecordVal)) {
                    return true;
                }
            }
        }
    }
    return (type.priv.typeArgs ?? []).some((arg) => isHeteroOrNestedDict(arg, seen));
}

function isTypedDictOrUnion(type: Type): boolean {
    const parts = unwrapOptionalParts(type);
    return parts.length > 0 && parts.every((p) => isClassInstance(p) && ClassType.isTypedDictClass(p));
}

function isTypedDictOrTypedDictContainer(type: Type): boolean {
    if (isTypedDictOrUnion(type)) {
        return true;
    }
    const parts = unwrapOptionalParts(type);
    if (parts.length === 1 && isClassInstance(parts[0])) {
        const cls = parts[0];
        const args = cls.priv.typeArgs ?? [];
        if (isDictLike(cls) && args.length >= 2) {
            return isTypedDictOrUnion(args[1]);
        }
        if (args.length === 1 && isTypedDictOrUnion(args[0])) {
            return true;
        }
    }
    return false;
}

function isSafeHomogeneousOrEnv(type: Type): boolean {
    const parts = unwrapOptionalParts(type);
    if (parts.length === 0) {
        return false;
    }
    return parts.every((p) => {
        if (!isClassInstance(p)) {
            return false;
        }
        if (isCounterOrEnviron(p)) {
            return true;
        }
        return isDictLike(p) && !isBagType(p, new Set()) && !isHeteroOrNestedDict(p, new Set());
    });
}

function allowsRecordLiteralByExpectedType(expectedType: Type): boolean {
    if (isTypedDictOrUnion(expectedType) || isSafeHomogeneousOrEnv(expectedType)) {
        return true;
    }
    const parts = unwrapOptionalParts(expectedType);
    if (parts.length === 1 && isClassInstance(parts[0])) {
        const cls = parts[0];
        if (isDictLike(cls) && cls.priv.typeArgs && cls.priv.typeArgs.length >= 2) {
            return isTypedDictOrUnion(cls.priv.typeArgs[1]) || isSafeHomogeneousOrEnv(cls);
        }
        const elemArgs = cls.priv.typeArgs ?? [];
        if (elemArgs.length === 1 && isTypedDictOrUnion(elemArgs[0])) {
            return true;
        }
    }
    return false;
}

function isSafeDictAccessReceiver(type: Type): boolean {
    const parts = unwrapOptionalParts(type);
    if (parts.length === 0) {
        return false;
    }
    return parts.every((p) => {
        if (isAnyOrUnknown(p) || isWireBagAlias(p)) {
            return false;
        }
        if (!isClassInstance(p)) {
            return false;
        }
        if (ClassType.isTypedDictClass(p) || isCounterOrEnviron(p)) {
            return true;
        }
        if (isDictLike(p)) {
            return !isBagType(p, new Set()) && !isHeteroOrNestedDict(p, new Set());
        }
        // Non-dict types like str, list, set, re.Match, custom classes
        return true;
    });
}

function isUntypedOrBagDictReceiver(type: Type): boolean {
    const parts = unwrapOptionalParts(type);
    return parts.some((p) => isAnyOrUnknown(p) || isBagType(p, new Set()) || isHeteroOrNestedDict(p, new Set()));
}

function isTypeAliasAnnotation(node: ExpressionNode): boolean {
    if (node.nodeType === ParseNodeType.Name) {
        return node.d.value === 'TypeAlias';
    }
    if (node.nodeType === ParseNodeType.MemberAccess) {
        return node.d.member.d.value === 'TypeAlias';
    }
    return false;
}

function isSpecialFormType(node: ExpressionNode): boolean {
    const name =
        node.nodeType === ParseNodeType.Name
            ? node.d.value
            : node.nodeType === ParseNodeType.MemberAccess
            ? node.d.member.d.value
            : undefined;
    return name === 'Literal' || name === 'Union' || name === 'Optional' || name === 'Annotated';
}

function isStrEnumClass(cls: ClassType): boolean {
    if (!ClassType.isEnumClass(cls)) {
        return false;
    }
    return cls.shared.mro.some((base) => isClass(base) && ClassType.isBuiltIn(base, 'str'));
}

function isStrEnumType(type: Type): boolean {
    const parts = unwrapOptionalParts(type);
    return parts.length > 0 && parts.every((p) => isClassInstance(p) && isStrEnumClass(p));
}

function isStrOrOptionalStr(type: Type): boolean {
    const parts = unwrapOptionalParts(type);
    return (
        parts.length > 0 &&
        parts.every((p) => isClassInstance(p) && ClassType.isBuiltIn(p, 'str') && !ClassType.isEnumClass(p))
    );
}

function isPlainStrOrOptionalStr(type: Type): boolean {
    if (aliasName(type) === 'FreeText') {
        return false;
    }
    const parts = unwrapOptionalParts(type);
    return (
        parts.length > 0 &&
        parts.every(
            (p) =>
                aliasName(p) !== 'FreeText' &&
                isClassInstance(p) &&
                ClassType.isBuiltIn(p, 'str') &&
                !ClassType.isNewTypeClass(p) &&
                !ClassType.isEnumClass(p) &&
                p.priv.literalValue === undefined
        )
    );
}

function hasStringLiteralUnion(type: Type, seen: Set<Type>, atDefinition = true): boolean {
    if (seen.has(type)) {
        return false;
    }
    // At use sites (not alias definitions), do not re-report an imported/named TypeAlias
    // so wire Literal aliases are flagged once at their declaration (or exempt if edge-marked).
    if (!atDefinition && type.props?.typeAliasInfo !== undefined) {
        return false;
    }
    seen.add(type);
    if (isUnion(type)) {
        const strLiterals = new Set<string>();
        for (const sub of type.priv.subtypes) {
            if (isClassInstance(sub) && ClassType.isBuiltIn(sub, 'str') && typeof sub.priv.literalValue === 'string') {
                strLiterals.add(sub.priv.literalValue);
            } else if (hasStringLiteralUnion(sub, seen, atDefinition)) {
                return true;
            }
        }
        return strLiterals.size >= 2;
    }
    if (isClassInstance(type) || isInstantiableClass(type)) {
        return (type.priv.typeArgs ?? []).some((arg) => hasStringLiteralUnion(arg, seen, atDefinition));
    }
    return false;
}

function findFirstPartyNonExemptEnum(
    type: Type,
    exemptNames: ReadonlySet<string>,
    edgeEnumFullNames: ReadonlySet<string>
): ClassType | undefined {
    const parts = unwrapOptionalParts(type);
    for (const part of parts) {
        if (isClassInstance(part) && ClassType.isEnumClass(part)) {
            if (!isFirstPartyUri(part.shared.fileUri)) {
                continue;
            }
            if (
                exemptNames.has(part.shared.name) ||
                exemptNames.has(part.shared.fullName) ||
                edgeEnumFullNames.has(part.shared.fullName)
            ) {
                continue;
            }
            return part;
        }
    }
    return undefined;
}

function isClosedSetTag(value: string): boolean {
    if (value.length === 0 || value === '__main__') {
        return false;
    }
    if (value.startsWith('-') || value.startsWith(':') || value.endsWith(':')) {
        return false;
    }
    return /^[a-z0-9_:-]+$/.test(value) && /[a-z]/.test(value);
}

const STRING_NORMALIZER_METHODS = new Set(['strip', 'lstrip', 'rstrip', 'lower', 'upper', 'casefold']);

function isStaticScalarLiteral(node: ExpressionNode): boolean {
    if (getStringLiteral(node) !== undefined) {
        return true;
    }
    if (node.nodeType === ParseNodeType.Number) {
        return true;
    }
    if (node.nodeType === ParseNodeType.Constant) {
        return (
            node.d.constType === KeywordType.True ||
            node.d.constType === KeywordType.False ||
            node.d.constType === KeywordType.None
        );
    }
    if (
        node.nodeType === ParseNodeType.UnaryOperation &&
        (node.d.operator === OperatorType.Subtract || node.d.operator === OperatorType.Add)
    ) {
        return node.d.expr.nodeType === ParseNodeType.Number;
    }
    return false;
}

function getStringLiteral(node: ExpressionNode | undefined): string | undefined {
    if (!node || node.nodeType !== ParseNodeType.StringList) {
        return undefined;
    }
    if (node.d.strings.some((part) => part.nodeType !== ParseNodeType.String)) {
        return undefined; // f-strings are not literals
    }
    return node.d.strings.map((part) => part.d.value).join('');
}

function extractLiteralStringContainer(node: ExpressionNode): string[] | undefined {
    let items: readonly ExpressionNode[] | undefined;
    if (
        node.nodeType === ParseNodeType.Tuple ||
        node.nodeType === ParseNodeType.List ||
        node.nodeType === ParseNodeType.Set
    ) {
        items = node.d.items;
    } else if (
        node.nodeType === ParseNodeType.Call &&
        node.d.leftExpr.nodeType === ParseNodeType.Name &&
        node.d.leftExpr.d.value === 'frozenset' &&
        node.d.args.length === 1 &&
        !node.d.args[0].d.name
    ) {
        const inner = node.d.args[0].d.valueExpr;
        if (
            inner.nodeType === ParseNodeType.Tuple ||
            inner.nodeType === ParseNodeType.List ||
            inner.nodeType === ParseNodeType.Set
        ) {
            items = inner.d.items;
        }
    }
    if (!items || items.length === 0) {
        return undefined;
    }
    const literals = items.map(getStringLiteral);
    if (literals.every((v) => v !== undefined)) {
        return literals as string[];
    }
    return undefined;
}

function collectPatternStrings(pattern: PatternAtomNode | ParseNode, out: string[]) {
    if (pattern.nodeType === ParseNodeType.PatternLiteral) {
        const value = getStringLiteral(pattern.d.expr);
        if (value !== undefined) {
            out.push(value);
        }
    } else if (pattern.nodeType === ParseNodeType.PatternAs) {
        pattern.d.orPatterns.forEach((sub) => collectPatternStrings(sub, out));
    }
}

function isBoolLiteral(node: ExpressionNode, expected: boolean): boolean {
    return (
        node.nodeType === ParseNodeType.Constant &&
        node.d.constType === (expected ? KeywordType.True : KeywordType.False)
    );
}

function isNoneLiteral(node: ExpressionNode): boolean {
    return node.nodeType === ParseNodeType.Constant && node.d.constType === KeywordType.None;
}

function isPipeExpr(node: ExpressionNode): boolean {
    if (node.nodeType === ParseNodeType.Name) {
        return node.d.value === 'PIPE';
    }
    if (node.nodeType === ParseNodeType.MemberAccess) {
        return node.d.member.d.value === 'PIPE';
    }
    return false;
}

function extractCliArgVarName(node: ExpressionNode): string | undefined {
    if (node.nodeType === ParseNodeType.Name) {
        return node.d.value;
    }
    if (node.nodeType === ParseNodeType.MemberAccess) {
        return node.d.member.d.value;
    }
    if (node.nodeType === ParseNodeType.Index) {
        return extractCliArgVarName(node.d.leftExpr);
    }
    return undefined;
}

function isPossibleStringSequence(type: Type): boolean {
    if (isAnyOrUnknown(type)) {
        return true;
    }
    if (isUnion(type)) {
        return type.priv.subtypes.some((s) => isPossibleStringSequence(s));
    }
    if (!isClassInstance(type)) {
        return false;
    }
    // Reject bare scalars (str, bytes, int, float, bool)
    if (ClassType.isBuiltIn(type, ['str', 'bytes', 'int', 'float', 'bool', 'NoneType'])) {
        return false;
    }
    if (isTupleClass(type) && type.priv.tupleTypeArgs) {
        return type.priv.tupleTypeArgs.every((arg) => isAnyOrUnknown(arg.type) || isStrClass(arg.type));
    }
    const typeArgs = type.priv.typeArgs;
    if (typeArgs && typeArgs.length === 1) {
        return isAnyOrUnknown(typeArgs[0]) || isStrClass(typeArgs[0]);
    }
    return true;
}
