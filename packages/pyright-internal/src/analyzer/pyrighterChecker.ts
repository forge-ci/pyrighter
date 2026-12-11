/*
 * pyrighterChecker.ts
 *
 * pyrighter's own diagnostic rules -- "more right than pyright".
 * https://github.com/forge-ci/pyrighter
 *
 * Every rule here comes from a real mistake coding agents made. The rules live in this
 * file (and not in checker.ts) so pulling in basedpyright changes causes few conflicts;
 * checker.ts only calls `PyrighterChecker.check` once per file.
 *
 *   reportSysPathMutation  sys.path.insert(...) / append / extend / sys.path[...] = /
 *                          sys.path += / sys.path = / site.addsitedir(...)
 *   reportDictRecord       dicts used as records (port of forge-ci/ci.yml PY-002)
 *   reportTupleRecord      fixed-length tuples used as records (PY-002)
 *   reportStringlyTyped    a str compared against 2+ distinct string literals
 */

import { DiagnosticRule } from '../common/diagnosticRules';
import { LocMessage } from '../localization/localize';
import {
    AssignmentNode,
    AugmentedAssignmentNode,
    BinaryOperationNode,
    CallNode,
    ClassNode,
    DictionaryNode,
    ExpressionNode,
    FunctionNode,
    MatchNode,
    MemberAccessNode,
    ModuleNode,
    NameNode,
    ParseNode,
    ParseNodeType,
    PatternAtomNode,
    ReturnNode,
    TypeAnnotationNode,
} from '../parser/parseNodes';
import { OperatorType } from '../parser/tokenizerTypes';
import { AnalyzerFileInfo } from './analyzerFileInfo';
import * as ParseTreeUtils from './parseTreeUtils';
import { ParseTreeWalker } from './parseTreeWalker';
import { isStubFile } from './sourceMapper';
import { TypeEvaluator } from './typeEvaluatorTypes';
import {
    ClassType,
    Type,
    isAny,
    isClassInstance,
    isFunction,
    isInstantiableClass,
    isModule,
    isTypeVar,
    isUnion,
} from './types';
import { isTupleClass, isUnboundedTupleClass } from './typeUtils';

/**
 * Type aliases that mark a serialization boundary (JSON / TOML / YAML documents). A dict whose
 * values are one of these is a parsed document, not a record, so it is allowed.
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

const dictLikeClasses = ['dict', 'Dict', 'Mapping', 'MutableMapping', 'defaultdict', 'DefaultDict', 'OrderedDict'];
const sysPathMutators = new Set(['insert', 'append', 'extend']);

/** Strict judges returns and dataclass fields; lenient judges parameters and variables. */
const enum RecordContext {
    Strict,
    Lenient,
}

interface StringComparisonSite {
    node: ExpressionNode;
    name: string;
}

interface StringComparisonGroup {
    literals: Set<string>;
    sites: StringComparisonSite[];
}

export class PyrighterChecker extends ParseTreeWalker {
    private readonly _stringComparisons = new Map<string, StringComparisonGroup>();

    private constructor(
        private readonly _evaluator: TypeEvaluator,
        private readonly _fileInfo: AnalyzerFileInfo
    ) {
        super();
    }

    static check(evaluator: TypeEvaluator, fileInfo: AnalyzerFileInfo, moduleNode: ModuleNode) {
        const rules = fileInfo.diagnosticRuleSet;
        if (
            fileInfo.isStubFile ||
            (rules.reportSysPathMutation === 'none' &&
                rules.reportDictRecord === 'none' &&
                rules.reportTupleRecord === 'none' &&
                rules.reportStringlyTyped === 'none')
        ) {
            return;
        }
        const checker = new PyrighterChecker(evaluator, fileInfo);
        checker.walk(moduleNode);
        checker._reportStringlyTyped();
    }

    private get _rules() {
        return this._fileInfo.diagnosticRuleSet;
    }

    // ---------------------------------------------------------------- visitors

    override visitCall(node: CallNode): boolean {
        if (this._rules.reportSysPathMutation !== 'none') {
            this._checkSysPathCall(node);
        }
        return true;
    }

    override visitAssignment(node: AssignmentNode): boolean {
        if (this._rules.reportSysPathMutation !== 'none') {
            const target = node.d.leftExpr;
            if (
                this._isSysPath(target) ||
                (target.nodeType === ParseNodeType.Index && this._isSysPath(target.d.leftExpr))
            ) {
                this._reportSysPath(target);
            }
        }
        if (this._rules.reportTupleRecord !== 'none') {
            this._checkTupleUnpacking(node);
        }
        if (this._rules.reportDictRecord !== 'none' && node.d.rightExpr.nodeType === ParseNodeType.Dictionary) {
            const annotation =
                node.d.leftExpr.nodeType === ParseNodeType.TypeAnnotation ? node.d.leftExpr.d.annotation : undefined;
            this._checkDictLiteral(node.d.rightExpr, annotation);
        }
        return true;
    }

    override visitAugmentedAssignment(node: AugmentedAssignmentNode): boolean {
        if (this._rules.reportSysPathMutation !== 'none' && this._isSysPath(node.d.leftExpr)) {
            this._reportSysPath(node.d.leftExpr);
        }
        return true;
    }

    override visitReturn(node: ReturnNode): boolean {
        if (this._rules.reportDictRecord !== 'none' && node.d.expr?.nodeType === ParseNodeType.Dictionary) {
            const func = ParseTreeUtils.getEnclosingFunction(node);
            this._checkDictLiteral(node.d.expr, func?.d.returnAnnotation);
        }
        return true;
    }

    override visitFunction(node: FunctionNode): boolean {
        if (node.d.returnAnnotation) {
            this._checkAnnotation(node.d.returnAnnotation, RecordContext.Strict);
        }
        for (const param of node.d.params) {
            const annotation = param.d.annotation ?? param.d.annotationComment;
            if (annotation) {
                this._checkAnnotation(annotation, RecordContext.Lenient);
            }
        }
        return true;
    }

    override visitTypeAnnotation(node: TypeAnnotationNode): boolean {
        const enclosingClass = ParseTreeUtils.getEnclosingClass(node, /* stopAtFunction */ true);
        const isDataclassField =
            enclosingClass !== undefined &&
            node.d.valueExpr.nodeType === ParseNodeType.Name &&
            this._isDataclassNode(enclosingClass);
        this._checkAnnotation(node.d.annotation, isDataclassField ? RecordContext.Strict : RecordContext.Lenient);
        return true;
    }

    override visitBinaryOperation(node: BinaryOperationNode): boolean {
        if (this._rules.reportStringlyTyped === 'none') {
            return true;
        }
        const op = node.d.operator;
        if (op === OperatorType.Equals || op === OperatorType.NotEquals) {
            const left = getStringLiteral(node.d.leftExpr);
            const right = getStringLiteral(node.d.rightExpr);
            if (right !== undefined && left === undefined) {
                this._recordStringComparison(node.d.leftExpr, [right]);
            } else if (left !== undefined && right === undefined) {
                this._recordStringComparison(node.d.rightExpr, [left]);
            }
        } else if (op === OperatorType.In || op === OperatorType.NotIn) {
            const container = node.d.rightExpr;
            if (
                container.nodeType === ParseNodeType.Tuple ||
                container.nodeType === ParseNodeType.List ||
                container.nodeType === ParseNodeType.Set
            ) {
                const literals = container.d.items.map(getStringLiteral);
                if (literals.length > 0 && literals.every((value) => value !== undefined)) {
                    this._recordStringComparison(node.d.leftExpr, literals as string[]);
                }
            }
        }
        return true;
    }

    override visitMatch(node: MatchNode): boolean {
        if (this._rules.reportStringlyTyped !== 'none') {
            const literals: string[] = [];
            for (const caseNode of node.d.cases) {
                collectPatternStrings(caseNode.d.pattern, literals);
            }
            if (literals.length > 0) {
                this._recordStringComparison(node.d.expr, literals);
            }
        }
        return true;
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
        const calleeType = this._evaluator.getType(callee);
        if (calleeType && isFunction(calleeType) && calleeType.shared.fullName === 'site.addsitedir') {
            this._reportSysPath(node);
        }
    }

    /** `sys.path`, however `sys` was imported (`import sys`, `import sys as s`). */
    private _isSysPath(node: ExpressionNode): boolean {
        if (node.nodeType !== ParseNodeType.MemberAccess || node.d.member.d.value !== 'path') {
            return false;
        }
        const leftType = this._evaluator.getType(node.d.leftExpr);
        return leftType !== undefined && isModule(leftType) && leftType.priv.moduleName === 'sys';
    }

    private _reportSysPath(node: ExpressionNode) {
        this._evaluator.addDiagnostic(DiagnosticRule.reportSysPathMutation, LocMessage.reportSysPathMutation(), node);
    }

    // ---------------------------------------------------------------- reportDictRecord / reportTupleRecord

    private _checkAnnotation(annotation: ExpressionNode, context: RecordContext) {
        const checkDicts = this._rules.reportDictRecord !== 'none';
        const checkTuples = this._rules.reportTupleRecord !== 'none';
        if (!checkDicts && !checkTuples) {
            return;
        }
        const annotationType = this._evaluator.getTypeOfAnnotation(annotation);
        const finding = this._findRecordShape(annotationType, context, new Set());
        if (finding === 'dict' && checkDicts) {
            this._evaluator.addDiagnostic(
                DiagnosticRule.reportDictRecord,
                LocMessage.reportDictRecord().format({ type: ParseTreeUtils.printExpression(annotation) }),
                annotation
            );
        } else if (finding === 'tuple' && checkTuples) {
            this._evaluator.addDiagnostic(
                DiagnosticRule.reportTupleRecord,
                LocMessage.reportTupleRecord().format({ type: ParseTreeUtils.printExpression(annotation) }),
                annotation
            );
        }
    }

    /** Walks a declared type for a record-shaped tuple or dict. Boundary aliases are never entered. */
    private _findRecordShape(type: Type, context: RecordContext, seen: Set<Type>): 'dict' | 'tuple' | undefined {
        if (seen.has(type) || isBoundaryType(type)) {
            return undefined;
        }
        seen.add(type);
        if (isUnion(type)) {
            for (const subtype of type.priv.subtypes) {
                const found = this._findRecordShape(subtype, context, seen);
                if (found) {
                    return found;
                }
            }
            return undefined;
        }
        if (!isClassInstance(type) && !isInstantiableClass(type)) {
            return undefined;
        }
        if (isTupleClass(type) && type.priv.tupleTypeArgs) {
            if (isRecordTuple(type)) {
                return 'tuple';
            }
            for (const arg of type.priv.tupleTypeArgs) {
                const found = this._findRecordShape(arg.type, context, seen);
                if (found) {
                    return found;
                }
            }
            return undefined;
        }
        const typeArgs = type.priv.typeArgs ?? [];
        if (isDictLike(type) && typeArgs.length > 0) {
            const valueType = typeArgs[typeArgs.length - 1];
            if (context === RecordContext.Strict ? isStrictDictRecord(valueType) : isComplexMap(valueType)) {
                return 'dict';
            }
        }
        for (const arg of typeArgs) {
            const found = this._findRecordShape(arg, context, seen);
            if (found) {
                return found;
            }
        }
        return undefined;
    }

    /** `a, b = f()` where `f` is first-party code returning a fixed-length tuple. */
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
        if (!uri || isStubFile(uri)) {
            return false;
        }
        const path = uri.key;
        return !path.includes('site-packages') && !path.includes('dist-packages') && !path.includes('typeshed');
    }

    /** `{"name": "x", "count": 1}` returned or assigned: fixed string keys holding values of different types. */
    private _checkDictLiteral(node: DictionaryNode, declaredAnnotation: ExpressionNode | undefined) {
        if (declaredAnnotation && mentionsBoundaryAlias(ParseTreeUtils.printExpression(declaredAnnotation))) {
            return;
        }
        if (node.d.items.length < 2) {
            return;
        }
        const valueTypes = new Set<string>();
        for (const entry of node.d.items) {
            if (entry.nodeType !== ParseNodeType.DictionaryKeyEntry) {
                return;
            }
            // record keys look like field names; `{"-p": "pkg"}` or `{"text/html": ...}` is a lookup table
            const key = getStringLiteral(entry.d.keyExpr);
            if (key === undefined || !/^[A-Za-z_][A-Za-z0-9_]*$/.test(key)) {
                return;
            }
            const valueType = this._evaluator.getType(entry.d.valueExpr);
            valueTypes.add(valueType ? this._evaluator.printType(this._evaluator.stripLiteralValue(valueType)) : '?');
        }
        const dictType = this._evaluator.getType(node);
        if (dictType && isClassInstance(dictType) && !ClassType.isBuiltIn(dictType, 'dict')) {
            return; // a TypedDict (or other declared mapping) already names its keys
        }
        if (valueTypes.size >= 2) {
            this._evaluator.addDiagnostic(DiagnosticRule.reportDictRecord, LocMessage.reportDictRecordLiteral(), node);
        }
    }

    private _isDataclassNode(node: ClassNode): boolean {
        const classType = this._evaluator.getTypeOfClass(node)?.classType;
        return classType !== undefined && ClassType.isDataClass(classType);
    }

    // ---------------------------------------------------------------- reportStringlyTyped

    private _recordStringComparison(subject: ExpressionNode, literals: string[]) {
        const key = this._stringSubjectKey(subject);
        if (key === undefined) {
            return;
        }
        let group = this._stringComparisons.get(key);
        if (!group) {
            group = { literals: new Set(), sites: [] };
            this._stringComparisons.set(key, group);
        }
        literals.forEach((value) => group!.literals.add(value));
        group.sites.push({ node: subject, name: ParseTreeUtils.printExpression(subject) });
    }

    /**
     * A stable key for a `str` variable, parameter or attribute declared in this file, or undefined when the
     * subject is not a first-party `str` (e.g. `sys.platform`, `os.name`, an enum member, `Any`).
     */
    private _stringSubjectKey(subject: ExpressionNode): string | undefined {
        let nameNode: NameNode;
        if (subject.nodeType === ParseNodeType.Name) {
            nameNode = subject;
        } else if (subject.nodeType === ParseNodeType.MemberAccess) {
            nameNode = (subject as MemberAccessNode).d.member;
        } else {
            return undefined;
        }
        if (nameNode.d.value.startsWith('__') && nameNode.d.value.endsWith('__')) {
            return undefined; // __name__ == "__main__" and friends
        }
        const subjectType = this._evaluator.getType(subject);
        if (!subjectType || !isStrType(subjectType)) {
            return undefined;
        }
        const declarations = this._evaluator.getDeclInfoForNameNode(nameNode)?.decls ?? [];
        const local = declarations.find((decl) => decl.uri.equals(this._fileInfo.fileUri));
        if (!local || declarations.some((decl) => !decl.uri.equals(this._fileInfo.fileUri))) {
            return undefined;
        }
        return `${local.node.id}`;
    }

    private _reportStringlyTyped() {
        for (const group of this._stringComparisons.values()) {
            if (group.literals.size < 2) {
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
}

// -------------------------------------------------------------------- helpers

function aliasName(type: Type): string | undefined {
    if (isTypeVar(type) && type.shared.recursiveAlias) {
        return type.shared.recursiveAlias.name;
    }
    return type.props?.typeAliasInfo?.shared.name;
}

function isBoundaryType(type: Type): boolean {
    const name = aliasName(type);
    return name !== undefined && boundaryTypeAliases.has(name);
}

function mentionsBoundaryAlias(text: string): boolean {
    for (const name of boundaryTypeAliases) {
        if (new RegExp(`\\b${name}\\b`).test(text)) {
            return true;
        }
    }
    return false;
}

function isDictLike(type: ClassType): boolean {
    return ClassType.isBuiltIn(type, dictLikeClasses);
}

/** A fixed-length tuple of two or more elements: `tuple[int, str]`, never `tuple[X, ...]`. */
function isRecordTuple(type: ClassType): boolean {
    const args = type.priv.tupleTypeArgs;
    return args !== undefined && args.length >= 2 && !isUnboundedTupleClass(type);
}

/** Returns and dataclass fields: every dict is a record unless it holds boundary values or dataclasses. */
function isStrictDictRecord(valueType: Type): boolean {
    if (containsBoundaryType(valueType, new Set())) {
        return false;
    }
    return !(isClassInstance(valueType) && ClassType.isDataClass(valueType));
}

function containsBoundaryType(type: Type, seen: Set<Type>): boolean {
    if (seen.has(type)) {
        return false;
    }
    seen.add(type);
    if (isBoundaryType(type)) {
        return true;
    }
    if (isUnion(type)) {
        return type.priv.subtypes.some((subtype) => containsBoundaryType(subtype, seen));
    }
    if (isClassInstance(type)) {
        return (type.priv.typeArgs ?? []).some((arg) => containsBoundaryType(arg, seen));
    }
    return false;
}

/**
 * Parameters and variables: a dict is a record when its values are maps (`dict[str, dict[...]]`) or untyped
 * (`object`, `Any`). Flat scalar maps, indexes of dataclasses and parsed boundary documents are allowed.
 */
function isComplexMap(valueType: Type): boolean {
    return containsMapOrUntyped(valueType, new Set());
}

function containsMapOrUntyped(type: Type, seen: Set<Type>): boolean {
    if (seen.has(type) || isBoundaryType(type)) {
        return false;
    }
    seen.add(type);
    if (isAny(type)) {
        return true;
    }
    if (isUnion(type)) {
        return type.priv.subtypes.some((subtype) => containsMapOrUntyped(subtype, seen));
    }
    if (!isClassInstance(type)) {
        return false;
    }
    if (ClassType.isBuiltIn(type, 'object') || isDictLike(type)) {
        return true;
    }
    return (type.priv.typeArgs ?? []).some((arg) => containsMapOrUntyped(arg, seen));
}

function isStrType(type: Type): boolean {
    if (isUnion(type)) {
        return type.priv.subtypes.every(isStrType);
    }
    return isClassInstance(type) && ClassType.isBuiltIn(type, 'str');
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
