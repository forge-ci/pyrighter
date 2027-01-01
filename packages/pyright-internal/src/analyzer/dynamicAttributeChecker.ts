/*
 * dynamicAttributeChecker.ts
 *
 * reportDynamicAttributeAccess: attributes that are read, written or replaced through a string, which
 * no type checker can follow. Covers `getattr` and its siblings, `operator.attrgetter`, the same methods
 * of `object`, pytest's `MonkeyPatch.setattr` and `unittest.mock.patch`.
 *
 * A use is a reference, called or not, that resolves to one of those functions. `read = getattr` is
 * therefore reported once, where the alias is made. Functions are recognized by declaration and methods
 * by the type of their object. Only an object of unknown type falls back to a name, see `_isPatchMethod`
 * and `_isMockerFixture`.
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
    ParseNodeType,
} from '../parser/parseNodes';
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
}

const builtinFunctions = new Map([
    ['getattr', Access.Read],
    ['hasattr', Access.Read],
    ['setattr', Access.Write],
    ['delattr', Access.Write],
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

export class DynamicAttributeChecker extends ParseTreeWalker {
    // Only these names are resolved. `from m import getattr as read` adds `read`.
    private readonly _names = new Set([...builtinFunctions.keys(), 'attrgetter', 'patch']);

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
            if (access !== undefined && !isPatcherObject(node, access)) {
                this._report(node, node, access);
            }
        }
        return true;
    }

    override visitMemberAccess(node: MemberAccessNode): boolean {
        // The member is a name too, but what it refers to depends on the object.
        this.walk(node.d.leftExpr);
        const access = this._evaluator.isNodeReachable(node) ? this._getAccessOfMember(node) : undefined;
        if (access !== undefined && !isPatcherObject(node, access)) {
            this._report(node, node.d.member, access);
        }
        return false;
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
        if (isModule(objectType)) {
            return this._getAccessOfDeclarations(ModuleType.getField(objectType, name)?.getDeclarations());
        }
        if (isInstantiableClass(objectType) && ClassType.isBuiltIn(objectType, 'object')) {
            return objectMethods.get(name);
        }
        const isPatch =
            (monkeyPatchMethods.has(name) && this._isPatchMethod(objectType)) ||
            (name === 'patch' && this._isMockerFixture(node.d.leftExpr, objectType)) ||
            (patcherMethods.has(name) && this._isPatcher(node.d.leftExpr, objectType));
        return isPatch ? Access.Patch : undefined;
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

    private _report(node: NameNode | MemberAccessNode, errorNode: NameNode, access: Access) {
        const form = ParseTreeUtils.printExpression(node);
        const call = node.parent?.nodeType === ParseNodeType.Call ? node.parent : undefined;
        const declared =
            access !== Access.Patch && call?.d.leftExpr === node ? this._getDeclared(call, access) : undefined;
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
    private _getDeclared(call: CallNode, access: Access) {
        // `object.__setattr__` gets round a frozen or overridden field, so plain access isn't the same.
        if (
            call.d.leftExpr.nodeType === ParseNodeType.MemberAccess &&
            call.d.leftExpr.d.member.d.value.startsWith('__')
        ) {
            return undefined;
        }
        const [object, attribute] = call.d.args.map((arg) => arg.d.valueExpr);
        const name = attribute && getStringValue(attribute);
        const objectType = object && this._evaluator.getType(object);
        if (!name || !objectType || !this._everySubtypeDeclares(objectType, name)) {
            return undefined;
        }
        const target = `${ParseTreeUtils.printExpression(object)}.${name}`;
        const isDelete = access === Access.Write && call.d.args.length === 2;
        return {
            type: isModule(objectType) ? ParseTreeUtils.printExpression(object) : this._evaluator.printType(objectType),
            name,
            access: isDelete ? `del ${target}` : access === Access.Write ? `${target} = ...` : target,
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

function getAccessOfDeclaration(decl: Declaration): Access | undefined {
    if (decl.type === DeclarationType.Function && decl.moduleName === 'builtins' && !decl.isMethod) {
        return builtinFunctions.get(decl.node.d.name.d.value);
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
