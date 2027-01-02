/*
 * dynamicAttributeChecker.ts
 *
 * reportDynamicAttributeAccess: attributes that are read, written or replaced through a string, which
 * no type checker can follow. Covers `getattr` and its siblings, `operator.attrgetter`, the methods behind
 * them such as `__setattr__`, entries of `obj.__dict__` and `vars(obj)`, pytest's `MonkeyPatch.setattr` and
 * `unittest.mock.patch`.
 *
 * A use is a reference, called or not, that resolves to one of those functions. `read = getattr` is
 * therefore reported once, where the alias is made. Functions are recognized by declaration and methods
 * by the type of their object. Only an object of unknown type falls back to a name, see `_isPatchMethod`
 * and `_isMockerFixture`.
 *
 * `obj.__dict__` and `vars(obj)` may be passed on as a whole. Only looking up or changing an entry by name is
 * reported, also through one variable that holds nothing else.
 */

import { PythonPlatform } from '../common/configOptions';
import { DiagnosticRule } from '../common/diagnosticRules';
import { LocMessage } from '../localization/localize';
import {
    CallNode,
    ExpressionNode,
    ImportAsNode,
    ImportFromAsNode,
    ImportFromNode,
    MemberAccessNode,
    ModuleNode,
    NameNode,
    ParseNode,
    ParseNodeType,
} from '../parser/parseNodes';
import { OperatorType } from '../parser/tokenizerTypes';
import { AnalyzerFileInfo } from './analyzerFileInfo';
import { Declaration, DeclarationType } from './declaration';
import * as ParseTreeUtils from './parseTreeUtils';
import { ParseTreeWalker } from './parseTreeWalker';
import { PlatformAvailability } from './platformAvailability';
import { Symbol } from './symbol';
import { TypeEvaluator } from './typeEvaluatorTypes';
import {
    ClassType,
    isAnyOrUnknown,
    isClass,
    isClassInstance,
    isInstantiableClass,
    isModule,
    ModuleType,
    Type,
} from './types';
import { doForEachSubtype, lookUpClassMember, MemberAccessFlags } from './typeUtils';

const enum Access {
    Read,
    Write,
    Patch,
    // `vars`: depends on what is done with the result.
    Namespace,
}

const functions = new Map([
    ['builtins.getattr', Access.Read],
    ['builtins.hasattr', Access.Read],
    ['builtins.setattr', Access.Write],
    ['builtins.delattr', Access.Write],
    ['builtins.vars', Access.Namespace],
    ['inspect.getattr_static', Access.Read],
]);

const objectMethods = new Map([
    ['__getattribute__', Access.Read],
    ['__setattr__', Access.Write],
    ['__delattr__', Access.Write],
]);

const monkeyPatchClass = '_pytest.monkeypatch.MonkeyPatch';
const monkeyPatchMethods = new Set(['setattr', 'delattr']);

const mockModules = new Set(['unittest.mock', 'mock.mock']);
const patcherClasses = new Set([
    'unittest.mock._patcher',
    'mock.mock._patcher',
    'pytest_mock.plugin.MockerFixture._Patcher',
]);
// `patch.dict` replaces entries of a dict, not attributes.
const patcherMethods = new Set(['object', 'multiple']);
const mockerFixtures = new Set(['mocker', 'class_mocker', 'module_mocker', 'package_mocker', 'session_mocker']);

// Methods of `obj.__dict__` that take names, unlike `items` or `copy`.
const namespaceMethods = new Map([
    ['get', Access.Read],
    ['__contains__', Access.Read],
    ['__getitem__', Access.Read],
    ['pop', Access.Write],
    ['setdefault', Access.Write],
    ['update', Access.Write],
    ['__delitem__', Access.Write],
    ['__setitem__', Access.Write],
]);

/** An expression that looks up or changes an entry of `obj.__dict__`. */
interface NamespaceUse {
    node: ExpressionNode;
    access: Access;
    // The name of the entry, when plain attribute access can replace the expression.
    attribute?: ExpressionNode;
    isDelete?: boolean;
}

interface DeclaredAttribute {
    type: string;
    name: string;
    access: string;
}

export class DynamicAttributeChecker extends ParseTreeWalker {
    // Only these names are resolved. `from m import getattr as read` adds `read`.
    private readonly _names = new Set([
        ...[...functions.keys()].map((fullName) => fullName.split('.')[1]),
        'attrgetter',
        'patch',
    ]);

    // For each variable assigned from `obj.__dict__` or `vars(obj)`, the `obj`. The key is its name node.
    private readonly _namespaces = new Map<ParseNode, ExpressionNode>();

    private readonly _platforms: PlatformAvailability[];

    private constructor(private readonly _evaluator: TypeEvaluator) {
        super();
        this._platforms = [PythonPlatform.Darwin, PythonPlatform.Linux, PythonPlatform.Windows].map(
            (platform) => new PlatformAvailability(_evaluator, platform)
        );
    }

    static check(evaluator: TypeEvaluator, fileInfo: AnalyzerFileInfo, moduleNode: ModuleNode) {
        if (fileInfo.diagnosticRuleSet.reportDynamicAttributeAccess !== 'none') {
            new DynamicAttributeChecker(evaluator).walk(moduleNode);
        }
    }

    // Importing one of the functions isn't a use of it.
    override visitImportAs(node: ImportAsNode): boolean {
        return false;
    }

    override visitImportFrom(node: ImportFromNode): boolean {
        node.d.imports.forEach((importNode) => this._addImportedName(importNode));
        return false;
    }

    override visitName(node: NameNode): boolean {
        if (this._names.has(node.d.value) && this._evaluator.isNodeReachable(node)) {
            const access = this._getAccessOfDeclarations(this._evaluator.getDeclInfoForNameNode(node)?.decls);
            this._checkReference(node, node, access);
        }
        if (this._namespaces.size > 0) {
            this._checkNamespaceVariable(node);
        }
        return true;
    }

    override visitMemberAccess(node: MemberAccessNode): boolean {
        // The member is a name too, but what it refers to depends on the object.
        this.walk(node.d.leftExpr);
        if (!this._evaluator.isNodeReachable(node)) {
            return false;
        }
        if (node.d.member.d.value === '__dict__') {
            this._checkNamespace(node, node.d.leftExpr, node.d.member);
        } else {
            this._checkReference(node, node.d.member, this._getAccessOfMember(node));
        }
        return false;
    }

    private _checkReference(node: NameNode | MemberAccessNode, errorNode: NameNode, access: Access | undefined) {
        if (access === undefined || isPatcherObject(node, access)) {
            return;
        }
        const call =
            node.parent?.nodeType === ParseNodeType.Call && node.parent.d.leftExpr === node ? node.parent : undefined;
        if (access !== Access.Namespace) {
            this._report(
                ParseTreeUtils.printExpression(node),
                errorNode,
                access,
                call && this._getDeclaredByCall(call, access)
            );
        } else if (call && call.d.args.length > 0) {
            this._checkNamespace(call, call.d.args[0].d.valueExpr, errorNode);
        }
    }

    /** Checks what is done with `obj.__dict__` or `vars(obj)`. */
    private _checkNamespace(node: ExpressionNode, object: ExpressionNode, errorNode: NameNode) {
        if (node.parent?.nodeType === ParseNodeType.Assignment && node.parent.d.rightExpr === node) {
            const target = node.parent.d.leftExpr;
            this._namespaces.set(
                target.nodeType === ParseNodeType.TypeAnnotation ? target.d.valueExpr : target,
                object
            );
        }
        const use = getNamespaceUse(node);
        if (!use) {
            return;
        }
        // `Class.__dict__["method"]` is the function or descriptor itself, unlike `Class.method`.
        const objectType = this._evaluator.getType(object);
        const isSame = use.attribute && objectType && !this._someSubtype(objectType, isInstantiableClass);
        const declared = isSame ? this._getDeclared(object, use.attribute, use.access, use.isDelete) : undefined;
        this._report(ParseTreeUtils.printExpression(use.node), errorNode, use.access, declared);
    }

    private _checkNamespaceVariable(node: NameNode) {
        if (!getNamespaceUse(node) || !this._evaluator.isNodeReachable(node)) {
            return;
        }
        // A variable that is also assigned something else may not hold the attributes here.
        const objects = (this._evaluator.getDeclInfoForNameNode(node)?.decls ?? []).map((decl) =>
            this._namespaces.get(decl.node)
        );
        if (objects.length === 1 && objects[0]) {
            this._checkNamespace(node, objects[0], node);
        }
    }

    private _addImportedName(node: ImportFromAsNode) {
        const name = node.d.alias ?? node.d.name;
        if (
            !this._names.has(name.d.value) &&
            this._getAccessOfDeclarations(this._evaluator.getDeclInfoForNameNode(name)?.decls) !== undefined
        ) {
            this._names.add(name.d.value);
        }
    }

    private _getAccessOfDeclarations(decls: Declaration[] | undefined): Access | undefined {
        for (const decl of decls ?? []) {
            const target = this._evaluator.resolveAliasDeclaration(decl, /* resolveLocalNames */ true);
            const access = target && getAccessOfDeclaration(target);
            if (access !== undefined) {
                return access;
            }
        }
        return undefined;
    }

    private _getAccessOfMember(node: MemberAccessNode): Access | undefined {
        const name = node.d.member.d.value;
        const objectType = this._evaluator.getType(node.d.leftExpr);
        if (!objectType) {
            return undefined;
        }
        const method = objectMethods.get(name);
        if (method !== undefined) {
            const isDefinition = node.parent?.nodeType === ParseNodeType.Assignment && node.parent.d.leftExpr === node;
            return isDefinition || this._isOverrideCallingSuper(node) ? undefined : method;
        }
        if (isModule(objectType)) {
            return this._getAccessOfDeclarations(ModuleType.getField(objectType, name)?.getDeclarations());
        }
        const isPatch =
            (monkeyPatchMethods.has(name) && this._isPatchMethod(objectType)) ||
            (name === 'patch' && this._isMockerFixture(node.d.leftExpr, objectType)) ||
            (patcherMethods.has(name) && this._isPatcher(node.d.leftExpr, objectType));
        return isPatch ? Access.Patch : undefined;
    }

    /** Whether this is `super().__setattr__` in a class that defines `__setattr__`, or the same for its siblings. */
    private _isOverrideCallingSuper(node: MemberAccessNode): boolean {
        const object = node.d.leftExpr;
        if (
            object.nodeType !== ParseNodeType.Call ||
            object.d.leftExpr.nodeType !== ParseNodeType.Name ||
            object.d.leftExpr.d.value !== 'super'
        ) {
            return false;
        }
        const classNode = ParseTreeUtils.getEnclosingClass(node);
        const classType = classNode && this._evaluator.getTypeOfClass(classNode)?.classType;
        return !!classType && ClassType.getSymbolTable(classType).has(node.d.member.d.value);
    }

    /**
     * Whether `<object>.setattr` or `<object>.delattr` belongs to pytest's MonkeyPatch. An unannotated
     * `monkeypatch` parameter has no type, nor has what its `context()` returns. No other well-known
     * class has a method with these names, so they are enough when nothing is known about the object.
     */
    private _isPatchMethod(objectType: Type): boolean {
        return this._someSubtype(
            objectType,
            (subtype) => isAnyOrUnknown(subtype) || (isClass(subtype) && subtype.shared.fullName === monkeyPatchClass)
        );
    }

    /**
     * Whether `<object>.patch` belongs to pytest-mock. HTTP clients have a `patch` method as well, so an
     * object of unknown type must have the name of a pytest-mock fixture.
     */
    private _isMockerFixture(node: ExpressionNode, objectType: Type): boolean {
        return this._someSubtype(objectType, (subtype) => {
            if (isAnyOrUnknown(subtype)) {
                return node.nodeType === ParseNodeType.Name && mockerFixtures.has(node.d.value);
            }
            return isClassInstance(subtype) && subtype.shared.fullName === 'pytest_mock.plugin.MockerFixture';
        });
    }

    /** Whether the expression is `patch` itself, so that its `object` and `multiple` replace attributes. */
    private _isPatcher(node: ExpressionNode, objectType: Type): boolean {
        if (this._someSubtype(objectType, (type) => isClass(type) && patcherClasses.has(type.shared.fullName))) {
            return true;
        }
        return (
            isAnyOrUnknown(objectType) &&
            node.nodeType === ParseNodeType.MemberAccess &&
            this._getAccessOfMember(node) === Access.Patch
        );
    }

    private _someSubtype(type: Type, predicate: (subtype: Type) => boolean): boolean {
        let isMatch = false;
        doForEachSubtype(this._evaluator.makeTopLevelTypeVarsConcrete(type), (subtype) => {
            isMatch ||= predicate(subtype);
        });
        return isMatch;
    }

    private _report(form: string, errorNode: NameNode, access: Access, declared: DeclaredAttribute | undefined) {
        let message: string;
        if (declared) {
            message = LocMessage.reportDynamicAttributeAccessDeclared().format({ form, ...declared });
        } else if (access === Access.Patch) {
            message = LocMessage.reportDynamicAttributeAccessPatch().format({ form });
        } else if (access === Access.Write) {
            message = LocMessage.reportDynamicAttributeAccessWrite().format({ form });
        } else {
            message = LocMessage.reportDynamicAttributeAccessRead().format({ form });
        }
        this._evaluator.addDiagnostic(DiagnosticRule.reportDynamicAttributeAccess, message, errorNode);
    }

    /** What to write instead of `getattr(obj, "name")`, when the type of `obj` declares `name`. */
    private _getDeclaredByCall(call: CallNode, access: Access): DeclaredAttribute | undefined {
        // `object.__setattr__` gets round a frozen or overridden field, so plain access isn't the same.
        if (
            access === Access.Patch ||
            (call.d.leftExpr.nodeType === ParseNodeType.MemberAccess &&
                objectMethods.has(call.d.leftExpr.d.member.d.value))
        ) {
            return undefined;
        }
        const [object, attribute] = call.d.args.map((arg) => arg.d.valueExpr);
        return this._getDeclared(object, attribute, access, /* isDelete */ call.d.args.length === 2);
    }

    private _getDeclared(
        object: ExpressionNode | undefined,
        attribute: ExpressionNode | undefined,
        access: Access,
        isDelete = false
    ): DeclaredAttribute | undefined {
        const name = attribute && getStringValue(attribute);
        const objectType = object && this._evaluator.getType(object);
        if (!object || !name || !objectType || !this._everySubtypeDeclares(objectType, name)) {
            return undefined;
        }
        const target = `${ParseTreeUtils.printExpression(object)}.${name}`;
        return {
            type: isModule(objectType) ? ParseTreeUtils.printExpression(object) : this._evaluator.printType(objectType),
            name,
            access: access === Access.Read ? target : isDelete ? `del ${target}` : `${target} = ...`,
        };
    }

    /** Whether some platform lacks the member, so that plain access needs a `sys.platform` check. */
    private _isPlatformSpecific(symbol: Symbol): boolean {
        const decls = symbol.getDeclarations();
        return this._platforms.some(
            (platform) => decls.length > 0 && decls.every((decl) => platform.isExcluded(decl.node))
        );
    }

    private _everySubtypeDeclares(type: Type, name: string): boolean {
        return !this._someSubtype(type, (subtype) => {
            let symbol: Symbol | undefined;
            if (isModule(subtype)) {
                symbol = ModuleType.getField(subtype, name);
            } else if (isClass(subtype)) {
                const flags = isInstantiableClass(subtype)
                    ? MemberAccessFlags.SkipInstanceMembers
                    : MemberAccessFlags.Default;
                symbol = lookUpClassMember(subtype, name, flags)?.symbol;
            }
            return !symbol || symbol.isExternallyHidden() || this._isPlatformSpecific(symbol);
        });
    }
}

/** What an entry of `namespace`, which is `obj.__dict__` or equal to it, is used for by its parent node. */
function getNamespaceUse(namespace: ExpressionNode): NamespaceUse | undefined {
    const node = namespace.parent;
    switch (node?.nodeType) {
        case ParseNodeType.Index: {
            if (node.d.leftExpr !== namespace) {
                return undefined;
            }
            const isDelete = node.parent?.nodeType === ParseNodeType.Del;
            const isAssigned =
                (node.parent?.nodeType === ParseNodeType.Assignment ||
                    node.parent?.nodeType === ParseNodeType.AugmentedAssignment) &&
                node.parent.d.leftExpr === node;
            const access = isDelete || isAssigned ? Access.Write : Access.Read;
            return { node, access, attribute: node.d.items[0]?.d.valueExpr, isDelete };
        }
        case ParseNodeType.BinaryOperation: {
            const isTest = node.d.operator === OperatorType.In || node.d.operator === OperatorType.NotIn;
            return isTest && node.d.rightExpr === namespace
                ? { node, access: Access.Read, attribute: node.d.leftExpr }
                : undefined;
        }
        case ParseNodeType.AugmentedAssignment:
            return node.d.leftExpr === namespace ? { node, access: Access.Write } : undefined;
        case ParseNodeType.MemberAccess: {
            const access = node.d.leftExpr === namespace ? namespaceMethods.get(node.d.member.d.value) : undefined;
            if (access === undefined) {
                return undefined;
            }
            const call = node.parent?.nodeType === ParseNodeType.Call ? node.parent : undefined;
            const attribute = access === Access.Read ? call?.d.args[0]?.d.valueExpr : undefined;
            return { node, access, attribute };
        }
        default:
            return undefined;
    }
}

function getAccessOfDeclaration(decl: Declaration): Access | undefined {
    if (decl.type === DeclarationType.Function && !decl.isMethod) {
        return functions.get(`${decl.moduleName}.${decl.node.d.name.d.value}`);
    }
    if (decl.type === DeclarationType.Class && decl.moduleName === 'operator') {
        return decl.node.d.name.d.value === 'attrgetter' ? Access.Read : undefined;
    }
    if (decl.type === DeclarationType.Variable && mockModules.has(decl.moduleName)) {
        return decl.node.nodeType === ParseNodeType.Name && decl.node.d.value === 'patch' ? Access.Patch : undefined;
    }
    return undefined;
}

/** Whether `node` is the `patch` of `patch.object`, which is one use, or of `patch.dict`, which is none. */
function isPatcherObject(node: NameNode | MemberAccessNode, access: Access): boolean {
    return (
        access === Access.Patch &&
        node.parent?.nodeType === ParseNodeType.MemberAccess &&
        node.parent.d.leftExpr === node
    );
}

function getStringValue(node: ExpressionNode): string | undefined {
    if (node.nodeType !== ParseNodeType.StringList || node.d.strings.length !== 1) {
        return undefined;
    }
    const string = node.d.strings[0];
    return string.nodeType === ParseNodeType.String ? string.d.value : undefined;
}
