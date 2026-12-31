/*
 * tyParityChecker.ts
 *
 * Diagnostics that ty reports and pyright stays silent about. Each one is a place where pyright falls
 * back to Unknown, or accepts an assignment, although the program fails or misbehaves at runtime.
 *
 *   reportPlatformSpecificMember           members that don't exist on the current platform
 *   reportModuleAttributeReassignment      replacing a function or class of another module
 *   reportUninitializedAugmentedAttribute  `self.x += 1` without anything that initializes `x`
 *   reportReadOnlyOverride                 a method or frozen field overriding a writable attribute
 */

import { PythonPlatform } from '../common/configOptions';
import { DiagnosticRule } from '../common/diagnosticRules';
import { LocMessage } from '../localization/localize';
import {
    AssignmentNode,
    ClassNode,
    ExpressionNode,
    MemberAccessNode,
    ModuleNode,
    ParseNode,
    ParseNodeType,
} from '../parser/parseNodes';
import { AnalyzerFileInfo } from './analyzerFileInfo';
import { Declaration, DeclarationType } from './declaration';
import * as ParseTreeUtils from './parseTreeUtils';
import { ParseTreeWalker } from './parseTreeWalker';
import { getHostPlatform, PlatformAvailability } from './platformAvailability';
import { Symbol } from './symbol';
import { isPrivateName } from './symbolNameUtils';
import { getLastTypedDeclarationForSymbol } from './symbolUtils';
import { TypeEvaluator } from './typeEvaluatorTypes';
import {
    ClassType,
    isAnyOrUnknown,
    isClass,
    isFunction,
    isFunctionOrOverloaded,
    isInstantiableClass,
    isModule,
    isTypeSame,
    ModuleType,
    Type,
} from './types';
import { doForEachSubtype, lookUpClassMember } from './typeUtils';

export class TyParityChecker extends ParseTreeWalker {
    // Undefined when the configuration names a platform: pyright then reports missing members itself.
    private readonly _platform: PlatformAvailability | undefined;

    private constructor(
        private readonly _evaluator: TypeEvaluator,
        private readonly _fileInfo: AnalyzerFileInfo,
        hostPlatform: PythonPlatform | undefined
    ) {
        super();
        const environment = _fileInfo.executionEnvironment;
        const isAllPlatforms = !environment.pythonPlatform || environment.pythonPlatform === 'All';
        if (isAllPlatforms && hostPlatform && this._rules.reportPlatformSpecificMember !== 'none') {
            this._platform = new PlatformAvailability(
                _evaluator,
                environment,
                hostPlatform,
                _fileInfo.definedConstants
            );
        }
    }

    static check(
        evaluator: TypeEvaluator,
        fileInfo: AnalyzerFileInfo,
        moduleNode: ModuleNode,
        hostPlatform = getHostPlatform()
    ) {
        const rules = fileInfo.diagnosticRuleSet;
        if (
            rules.reportPlatformSpecificMember !== 'none' ||
            rules.reportModuleAttributeReassignment !== 'none' ||
            rules.reportUninitializedAugmentedAttribute !== 'none' ||
            rules.reportReadOnlyOverride !== 'none'
        ) {
            new TyParityChecker(evaluator, fileInfo, hostPlatform).walk(moduleNode);
        }
    }

    override visitMemberAccess(node: MemberAccessNode): boolean {
        const checkAugmented = this._rules.reportUninitializedAugmentedAttribute !== 'none';
        if ((!this._platform && !checkAugmented) || !this._evaluator.isNodeReachable(node)) {
            return true;
        }

        const baseType = this._evaluator.getType(node.d.leftExpr);
        if (!baseType) {
            return true;
        }

        if (this._platform) {
            this._checkPlatformMember(node, baseType, this._platform);
        }
        if (checkAugmented) {
            this._checkAugmentedAttribute(node, baseType);
        }
        return true;
    }

    override visitAssignment(node: AssignmentNode): boolean {
        if (
            this._rules.reportModuleAttributeReassignment !== 'none' &&
            node.d.leftExpr.nodeType === ParseNodeType.MemberAccess &&
            this._evaluator.isNodeReachable(node)
        ) {
            this._checkModuleReassignment(node.d.leftExpr, node.d.rightExpr);
        }
        return true;
    }

    override visitClass(node: ClassNode): boolean {
        if (this._rules.reportReadOnlyOverride !== 'none') {
            const classType = this._evaluator.getTypeOfClass(node)?.classType;
            if (classType) {
                this._checkReadOnlyOverrides(classType);
            }
        }
        return true;
    }

    private get _rules() {
        return this._fileInfo.diagnosticRuleSet;
    }

    private _checkPlatformMember(node: MemberAccessNode, baseType: Type, platform: PlatformAvailability) {
        const name = node.d.member.d.value;
        let symbol: Symbol | undefined;
        if (isModule(baseType) && this._isImportedName(node.d.leftExpr)) {
            symbol = ModuleType.getField(baseType, name);
        } else if (isClass(baseType)) {
            // An object of a class that is itself missing here only exists on the other platform.
            const classDecl = baseType.shared.declaration;
            const member =
                classDecl && platform.isExcluded(classDecl.node) ? undefined : lookUpClassMember(baseType, name);
            symbol = member?.symbol;
        }
        const decls = symbol?.getDeclarations() ?? [];
        if (
            decls.length === 0 ||
            decls.some((decl) => !platform.isExcluded(decl.node)) ||
            platform.isExcluded(node) ||
            platform.isGuardedByHasAttr(node)
        ) {
            return;
        }

        this._evaluator.addDiagnostic(
            DiagnosticRule.reportPlatformSpecificMember,
            LocMessage.reportPlatformSpecificMember().format({
                name: `${ParseTreeUtils.printExpression(node.d.leftExpr)}.${name}`,
                platform: platform.platform,
            }),
            node.d.member
        );
    }

    /** Whether the expression names an import, as opposed to a module that a guarded function returned. */
    private _isImportedName(node: ExpressionNode): boolean {
        const nameNode = node.nodeType === ParseNodeType.MemberAccess ? node.d.member : node;
        if (nameNode.nodeType !== ParseNodeType.Name) {
            return false;
        }
        const decls = this._evaluator.getDeclInfoForNameNode(nameNode)?.decls ?? [];
        return decls.some((decl) => decl.type === DeclarationType.Alias);
    }

    private _checkAugmentedAttribute(node: MemberAccessNode, baseType: Type) {
        const objectType = this._evaluator.makeTopLevelTypeVarsConcrete(baseType);
        if (!isClass(objectType)) {
            return;
        }

        const name = node.d.member.d.value;
        let isAugmentedOnly = false;
        for (const mroClass of objectType.shared.mro) {
            if (!isClass(mroClass)) {
                return;
            }
            const symbols = ClassType.getSymbolTable(mroClass);
            const hasDynamicAttributes =
                symbols.has('__getattr__') ||
                (symbols.has('__getattribute__') && !ClassType.isBuiltIn(mroClass, 'object'));
            const decls = symbols.get(name)?.getDeclarations() ?? [];
            if (hasDynamicAttributes || decls.some((decl) => !isAugmentedAssignmentDeclaration(decl))) {
                return;
            }
            isAugmentedOnly ||= decls.length > 0;
        }

        if (isAugmentedOnly) {
            this._evaluator.addDiagnostic(
                DiagnosticRule.reportUninitializedAugmentedAttribute,
                LocMessage.reportUninitializedAugmentedAttribute().format({ name, type: objectType.shared.name }),
                node.d.member
            );
        }
    }

    private _checkModuleReassignment(target: MemberAccessNode, source: ExpressionNode) {
        const moduleType = this._evaluator.getType(target.d.leftExpr);
        if (!moduleType || !isModule(moduleType)) {
            return;
        }

        const name = target.d.member.d.value;
        const symbol = ModuleType.getField(moduleType, name);
        // The module may define the member itself or import it from the module that does.
        const lastDecl = symbol?.getDeclarations().slice(-1)[0];
        const decl = lastDecl && this._evaluator.resolveAliasDeclaration(lastDecl, /* resolveLocalNames */ true);
        if (!symbol || (decl?.type !== DeclarationType.Function && decl?.type !== DeclarationType.Class)) {
            return;
        }

        // In `a = b = value`, the source of one assignment is the other assignment.
        while (source.nodeType === ParseNodeType.Assignment) {
            source = source.d.rightExpr;
        }
        const declaredType = this._evaluator.getEffectiveTypeOfSymbol(symbol);
        const sourceType = this._evaluator.getType(source);
        if (
            !sourceType ||
            isAnyOrUnknown(sourceType) ||
            isAnyOrUnknown(declaredType) ||
            isSameDeclaration(declaredType, sourceType)
        ) {
            return;
        }

        this._evaluator.addDiagnostic(
            DiagnosticRule.reportModuleAttributeReassignment,
            LocMessage.reportModuleAttributeReassignment().format({
                module: ParseTreeUtils.printExpression(target.d.leftExpr),
                name,
                kind: decl.type === DeclarationType.Class ? 'class' : 'function',
            }),
            target.d.member
        );
    }

    private _checkReadOnlyOverrides(classType: ClassType) {
        ClassType.getSymbolTable(classType).forEach((symbol, name) => {
            const decl = getLastTypedDeclarationForSymbol(symbol);
            if (!decl || isPrivateName(name)) {
                return;
            }

            const isMethod =
                decl.type === DeclarationType.Function &&
                isFunctionOrOverloaded(this._evaluator.getEffectiveTypeOfSymbol(symbol));
            const isFrozenField =
                decl.type === DeclarationType.Variable &&
                ClassType.isDataClassFrozen(classType) &&
                !!classType.shared.dataClassEntries?.some((entry) => entry.name === name && !entry.isClassVar);
            const base = isMethod || isFrozenField ? this._findWritableBase(classType, name) : undefined;
            if (base) {
                this._evaluator.addDiagnostic(
                    DiagnosticRule.reportReadOnlyOverride,
                    LocMessage.reportReadOnlyOverride().format({ name, base: base.shared.name }),
                    decl.type === DeclarationType.Function ? decl.node.d.name : decl.node
                );
            }
        });
    }

    /** The nearest base class that declares `name`, when it declares it as a writable attribute. */
    private _findWritableBase(classType: ClassType, name: string): ClassType | undefined {
        for (const mroClass of classType.shared.mro.slice(1)) {
            if (!isClass(mroClass)) {
                return undefined;
            }
            const symbol = ClassType.getSymbolTable(mroClass).get(name);
            const decl = symbol && getLastTypedDeclarationForSymbol(symbol);
            if (decl) {
                const isWritable =
                    decl.type === DeclarationType.Variable &&
                    !decl.isFinal &&
                    !isAnyOrUnknown(this._evaluator.getEffectiveTypeOfSymbol(symbol)) &&
                    !ClassType.isDataClassFrozen(mroClass) &&
                    !ClassType.isNamedTupleClass(mroClass);
                return isWritable ? mroClass : undefined;
            }
        }
        return undefined;
    }
}

function isAugmentedAssignmentDeclaration(decl: Declaration): boolean {
    if (decl.type !== DeclarationType.Variable || decl.typeAnnotationNode) {
        return false;
    }
    let node: ParseNode | undefined = decl.node;
    while (node?.nodeType === ParseNodeType.Name || node?.nodeType === ParseNodeType.MemberAccess) {
        node = node.parent;
    }
    return node?.nodeType === ParseNodeType.AugmentedAssignment;
}

function isSameDeclaration(declared: Type, source: Type): boolean {
    let isSame = true;
    doForEachSubtype(source, (subtype) => {
        if (isFunction(declared) && isFunction(subtype)) {
            isSame &&= declared.shared === subtype.shared;
        } else if (isInstantiableClass(declared) && isInstantiableClass(subtype)) {
            isSame &&= ClassType.isSameGenericClass(declared, subtype);
        } else {
            isSame &&= isTypeSame(declared, subtype);
        }
    });
    return isSame;
}
