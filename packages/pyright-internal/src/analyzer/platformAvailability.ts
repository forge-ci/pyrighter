/*
 * platformAvailability.ts
 *
 * pyrighter checks for every platform at once (`pythonPlatform` "All"), so both sides of a
 * `sys.platform` test are analyzed and every platform's members exist. These helpers answer a narrower
 * question: does this declaration or this code exist on one particular platform?
 */

import { ExecutionEnvironment, PythonPlatform } from '../common/configOptions';
import {
    ArgCategory,
    ExpressionNode,
    MemberAccessNode,
    ParseNode,
    ParseNodeType,
    StatementNode,
} from '../parser/parseNodes';
import { OperatorType } from '../parser/tokenizerTypes';
import { DeclarationType } from './declaration';
import * as ParseTreeUtils from './parseTreeUtils';
import { evaluateStaticBoolLikeExpression } from './staticExpressions';
import { TypeEvaluator } from './typeEvaluatorTypes';
import { isNever } from './types';

/** The platform that pyrighter runs on, or undefined when Python stubs don't distinguish it. */
export function getHostPlatform(platform: NodeJS.Platform = process.platform): PythonPlatform | undefined {
    switch (platform) {
        case 'darwin':
            return PythonPlatform.Darwin;
        case 'linux':
            return PythonPlatform.Linux;
        case 'win32':
            return PythonPlatform.Windows;
        default:
            return undefined;
    }
}

export class PlatformAvailability {
    private readonly _environments = new Map<ExecutionEnvironment, ExecutionEnvironment>();

    constructor(private readonly _evaluator: TypeEvaluator, readonly platform: PythonPlatform) {}

    /** Whether a platform test around `node`, or one that ends its block early, rules out the platform. */
    isExcluded(node: ParseNode): boolean {
        return this._someEnclosingTest(node, (test, isTrue) => this._evaluate(test) === !isTrue);
    }

    /** Whether an enclosing branch proves `hasattr(<base>, "<member>")` for the access. */
    isGuardedByHasAttr(node: MemberAccessNode): boolean {
        return this._someEnclosingTest(node, (test, isTrue) => impliesHasAttr(test, node, isTrue));
    }

    /**
     * Calls back with each condition that must hold (`isTrue`) or must not hold for `node` to run, until
     * the callback returns true.
     */
    private _someEnclosingTest(node: ParseNode, callback: (test: ExpressionNode, isTrue: boolean) => boolean): boolean {
        let child: ParseNode = node;
        for (let parent = node.parent; parent; child = parent, parent = parent.parent) {
            switch (parent.nodeType) {
                case ParseNodeType.If:
                    if (child !== parent.d.testExpr && callback(parent.d.testExpr, child === parent.d.ifSuite)) {
                        return true;
                    }
                    break;

                case ParseNodeType.Ternary:
                    if (child !== parent.d.testExpr && callback(parent.d.testExpr, child === parent.d.ifExpr)) {
                        return true;
                    }
                    break;

                case ParseNodeType.BinaryOperation:
                    if (
                        child === parent.d.rightExpr &&
                        (parent.d.operator === OperatorType.And || parent.d.operator === OperatorType.Or) &&
                        callback(parent.d.leftExpr, parent.d.operator === OperatorType.And)
                    ) {
                        return true;
                    }
                    break;

                case ParseNodeType.Suite:
                case ParseNodeType.Module:
                    if (this._someEarlierTest(parent.d.statements, child, callback)) {
                        return true;
                    }
                    break;
            }
        }
        return false;
    }

    /** Handles `if <test>: return` and `assert <test>` in front of a statement in the same block. */
    private _someEarlierTest(
        statements: StatementNode[],
        end: ParseNode,
        callback: (test: ExpressionNode, isTrue: boolean) => boolean
    ): boolean {
        for (const statement of statements) {
            if (statement === end) {
                return false;
            }
            if (statement.nodeType === ParseNodeType.If) {
                const { testExpr, ifSuite, elseSuite } = statement.d;
                if (this._neverCompletes(ifSuite) && callback(testExpr, /* isTrue */ false)) {
                    return true;
                }
                if (elseSuite && this._neverCompletes(elseSuite) && callback(testExpr, /* isTrue */ true)) {
                    return true;
                }
            } else if (statement.nodeType === ParseNodeType.StatementList) {
                for (const item of statement.d.statements) {
                    if (item.nodeType === ParseNodeType.Assert && callback(item.d.testExpr, /* isTrue */ true)) {
                        return true;
                    }
                }
            }
        }
        return false;
    }

    /** Whether a block always leaves by its last statement, such as `return` or `sys.exit()`. */
    private _neverCompletes(block: ParseNode): boolean {
        const last = block.nodeType === ParseNodeType.Suite ? lastOf(block.d.statements) : undefined;
        const item = last?.nodeType === ParseNodeType.StatementList ? lastOf(last.d.statements) : undefined;
        switch (item?.nodeType) {
            case ParseNodeType.Return:
            case ParseNodeType.Raise:
            case ParseNodeType.Continue:
            case ParseNodeType.Break:
                return true;
            case ParseNodeType.Call: {
                const type = this._evaluator.getType(item);
                return !!type && isNever(type);
            }
            default:
                return false;
        }
    }

    /**
     * Takes the environment of the file that contains a test. A file that several execution environments
     * import was bound for the Python version of one of them, and has no declarations for the others.
     */
    private _onPlatform(environment: ExecutionEnvironment): ExecutionEnvironment {
        let result = this._environments.get(environment);
        if (!result) {
            result = Object.assign(Object.create(ExecutionEnvironment.prototype), environment, {
                pythonPlatform: this.platform,
            }) as ExecutionEnvironment;
            this._environments.set(environment, result);
        }
        return result;
    }

    private _evaluate(test: ExpressionNode, depth = 0): boolean | undefined {
        if (test.nodeType === ParseNodeType.UnaryOperation && test.d.operator === OperatorType.Not) {
            const value = this._evaluate(test.d.expr, depth);
            return value === undefined ? undefined : !value;
        }
        if (
            test.nodeType === ParseNodeType.BinaryOperation &&
            (test.d.operator === OperatorType.And || test.d.operator === OperatorType.Or)
        ) {
            // One operand decides the result of `and` when it is false, and of `or` when it is true.
            const deciding = test.d.operator === OperatorType.Or;
            const left = this._evaluate(test.d.leftExpr, depth);
            const right = this._evaluate(test.d.rightExpr, depth);
            if (left === deciding || right === deciding) {
                return deciding;
            }
            return left === undefined || right === undefined ? undefined : !deciding;
        }
        if ((test.nodeType === ParseNodeType.Name || test.nodeType === ParseNodeType.MemberAccess) && depth < 4) {
            // Follow a constant such as `IS_WINDOWS = sys.platform == "win32"`, also through imports.
            const nameNode = test.nodeType === ParseNodeType.Name ? test : test.d.member;
            const decls = this._evaluator.getDeclInfoForNameNode(nameNode)?.decls;
            const decl =
                decls?.length === 1
                    ? this._evaluator.resolveAliasDeclaration(decls[0], /* resolveLocalNames */ true)
                    : undefined;
            const source =
                decl?.type === DeclarationType.Variable && decl.inferredTypeSource?.parent === decl.node.parent
                    ? decl.inferredTypeSource
                    : undefined;
            if (source && source !== test && isComparisonOrLogic(source)) {
                return this._evaluate(source, depth + 1);
            }
        }
        const fileInfo = this._evaluator.getAnalyzerNodeInfoReader().getFileInfo(test)!;
        return evaluateStaticBoolLikeExpression(
            test,
            this._onPlatform(fileInfo.executionEnvironment),
            fileInfo.definedConstants,
            /* typingImportAliases */ undefined,
            ['sys']
        );
    }
}

function lastOf<T>(items: T[]): T | undefined {
    return items.length > 0 ? items[items.length - 1] : undefined;
}

function isComparisonOrLogic(node: ParseNode): node is ExpressionNode {
    return node.nodeType === ParseNodeType.BinaryOperation || node.nodeType === ParseNodeType.UnaryOperation;
}

/** Whether `test` being `isTrue` proves that the accessed member exists. */
function impliesHasAttr(test: ExpressionNode, access: MemberAccessNode, isTrue: boolean): boolean {
    if (test.nodeType === ParseNodeType.UnaryOperation && test.d.operator === OperatorType.Not) {
        return impliesHasAttr(test.d.expr, access, !isTrue);
    }
    if (
        test.nodeType === ParseNodeType.BinaryOperation &&
        test.d.operator === (isTrue ? OperatorType.And : OperatorType.Or)
    ) {
        return impliesHasAttr(test.d.leftExpr, access, isTrue) || impliesHasAttr(test.d.rightExpr, access, isTrue);
    }
    if (!isTrue || test.nodeType !== ParseNodeType.Call || test.d.args.length !== 2) {
        return false;
    }
    const [object, attribute] = test.d.args;
    const attributeName = attribute.d.valueExpr;
    return (
        test.d.leftExpr.nodeType === ParseNodeType.Name &&
        test.d.leftExpr.d.value === 'hasattr' &&
        object.d.argCategory === ArgCategory.Simple &&
        ParseTreeUtils.printExpression(access.d.leftExpr) === ParseTreeUtils.printExpression(object.d.valueExpr) &&
        attributeName.nodeType === ParseNodeType.StringList &&
        attributeName.d.strings.length === 1 &&
        attributeName.d.strings[0].d.value === access.d.member.d.value
    );
}
