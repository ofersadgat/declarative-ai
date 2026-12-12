/**
 * Write tracking in compiled code (SPEC §4.8, SCRIPTS.md §8) — the compiler's half.
 *
 * Every piece of code the script compiler emits — a segment's body, a helper, a closure, a fan-out's
 * element, a `.tsx` handler or element — passes through {@link instrumentWrites} as it is printed. It
 * tells the heap which OBJECT a write wrote (`writeTracking.ts`), never a path:
 *
 *  - `a.p = v`, `a[k] = v`, `a.p += v` (every compound and logical assignment), `a.p++`, `delete a.p`,
 *    and a destructuring or `for…of` target that is a member: `a` is evaluated once, into a
 *    temporary, and touched AFTER the write — `$rt.__wrote(($w1 = a).p = v, $w1)` — so the value,
 *    the order and the exceptions are JavaScript's own.
 *  - A method that writes its receiver, by name (`push`, `splice`, `sort`, `set`, `add`, `delete`,
 *    `clear`, a `Date`'s setters, …): the receiver is touched after the call.
 *  - A builtin that writes its first argument (`Object.assign`, `Object.defineProperty`, `Reflect.set`,
 *    …): that argument is touched after the call.
 *  - Code the compiler does not compile — an imported package's function, a `with { as: "operation" }`
 *    import, a function value it cannot see the body of: every argument (and the receiver of a
 *    method) is HANDED — everything reachable from it is walked at the next record, and again when
 *    the segment ends.
 *  - A method on a receiver the checker cannot type (`any`, plain JavaScript): checked at run time —
 *    a heap kind's methods are the builtins', anything else is code nobody compiled.
 *
 * A call to a function the script itself declares needs nothing: its body is instrumented too. A
 * registered function (`$REGISTRY`) needs nothing here: the engine walks what such a function is
 * handed while it runs, wherever it is called from.
 *
 * What the rewrite cannot express exactly — a write through a member of an optional chain
 * (`a?.b.push(x)`), a write in a class field's initializer, `eval`, `with` — leaves the module
 * UNTRACKED: it says so (`$tracksWrites = false`), and the engine walks what its code read instead.
 */
import type * as TS from "typescript";

/** What a call is, as far as writes go. */
export type CallClass =
  /** Code the compiler compiles, a hook, or a builtin that writes nothing it is handed. */
  | { kind: "none" }
  /** A builtin's method called on a value: it writes its receiver when its name says so. */
  | { kind: "method"; name?: string }
  /** A builtin that writes its first argument — `Object.assign`, `Reflect.set`, … */
  | { kind: "target" }
  /** Code nobody compiles: every argument handed, and the receiver of a method when `receiver`. */
  | { kind: "uncompiled"; receiver: boolean }
  /** The checker cannot tell: a method's receiver is checked at run time, a function's arguments handed. */
  | { kind: "unknown"; name?: string };

/** What the instrumentation asks of the compiler — the checker's answers, read off the source a printed node came from. */
export interface WriteTrackingHost {
  classifyCall(node: TS.CallExpression | TS.NewExpression | TS.TaggedTemplateExpression): CallClass;
  /** Whether an argument names a function of code nobody compiles — a callback a builtin would run. */
  isUncompiledFunction(arg: TS.Expression): boolean;
}

/** Methods that write their receiver, by name — an over-approximation costs one record serialized again. */
export const RECEIVER_WRITERS: ReadonlySet<string> = new Set([
  // Array
  "push",
  "pop",
  "shift",
  "unshift",
  "splice",
  "sort",
  "reverse",
  "fill",
  "copyWithin",
  // Map and Set
  "set",
  "add",
  "delete",
  "clear",
  // Date
  "setDate",
  "setFullYear",
  "setHours",
  "setMilliseconds",
  "setMinutes",
  "setMonth",
  "setSeconds",
  "setTime",
  "setUTCDate",
  "setUTCFullYear",
  "setUTCHours",
  "setUTCMilliseconds",
  "setUTCMinutes",
  "setUTCMonth",
  "setUTCSeconds",
  "setYear",
]);

/** The temporaries one function's writes are evaluated into — declared `var` in that function. */
export class TempPool {
  readonly names: string[] = [];
  constructor(private readonly counter: { next: number }) {}
  take(): string {
    const name = `$w${this.counter.next++}`;
    this.names.push(name);
    return name;
  }
}

/** The names the compiler's own code is written with — never a heap object's holder. */
const INTERNAL = new Set(["$v", "$scope", "$c", "$rt", "$pc", "$carry"]);

/**
 * `node` with every write it makes touched — temporaries taken from `pool` (the function it is printed
 * into), and a function inside it declaring its own. `untracked` says why the module cannot be
 * tracked, when something in it cannot.
 */
export function instrumentWrites<T extends TS.Node>(ts: typeof TS, node: T, host: WriteTrackingHost, pool: TempPool, counter: { next: number }): { node: T; untracked?: string } {
  let untracked: string | undefined;
  const refuse = (why: string): void => {
    untracked ??= why;
  };
  const f = ts.factory;
  const rt = (name: string, args: TS.Expression[]): TS.Expression => f.createCallExpression(f.createPropertyAccessExpression(f.createIdentifier("$rt"), name), undefined, args);
  const paren = (e: TS.Expression): TS.Expression => f.createParenthesizedExpression(e);
  const K = ts.SyntaxKind;

  const transformer: TS.TransformerFactory<TS.Node> = (context) => (root) => {
    /** The pools of the functions being visited, innermost last; `undefined` where no temporary may be declared. */
    const pools: Array<TempPool | undefined> = [pool];
    const temp = (): TS.Identifier | undefined => {
      const at = pools[pools.length - 1];
      return at === undefined ? undefined : f.createIdentifier(at.take());
    };
    const isInternal = (e: TS.Expression): boolean => ts.isIdentifier(e) && INTERNAL.has(e.text);
    const isMember = (e: TS.Node): e is TS.PropertyAccessExpression | TS.ElementAccessExpression =>
      (ts.isPropertyAccessExpression(e) && !ts.isPrivateIdentifier(e.name)) || ts.isElementAccessExpression(e);
    const isChain = (e: TS.Node): boolean => (e.flags & ts.NodeFlags.OptionalChain) !== 0;
    /** Whether `n`'s parent goes on with the optional chain `n` is part of — so `n` cannot be wrapped. */
    const continuesChain = (n: TS.Node, parent: TS.Node | undefined): boolean =>
      parent !== undefined && isChain(parent) && (ts.isPropertyAccessExpression(parent) || ts.isElementAccessExpression(parent) || ts.isCallExpression(parent)) && parent.expression === n;

    const visitChild = (parent: TS.Node) => (child: TS.Node): TS.Node => visit(child, parent);
    const children = <N extends TS.Node>(n: N): N => ts.visitEachChild(n, visitChild(n), context);
    const expr = (e: TS.Expression, parent: TS.Node): TS.Expression => visit(e, parent) as TS.Expression;

    /** A member being written, its object evaluated into a temporary: `(T = a).p`. */
    const heldMember = (m: TS.PropertyAccessExpression | TS.ElementAccessExpression, t: TS.Identifier): TS.Expression => {
      const object = paren(f.createAssignment(t, expr(m.expression, m)));
      return ts.isPropertyAccessExpression(m)
        ? f.updatePropertyAccessExpression(m, object, m.name)
        : f.updateElementAccessExpression(m, object, expr(m.argumentExpression, m));
    };

    /**
     * A destructuring TARGET with every member in it held: `[a.x, b[k]] = …` — each object into a
     * temporary, touched as it is evaluated and again after the whole assignment (a pattern can throw
     * part way, and a default can await between a target and its write).
     */
    const pattern = (target: TS.Expression, temps: TS.Identifier[]): TS.Expression | undefined => {
      if (isMember(target)) {
        if (target.expression.kind === K.SuperKeyword || isInternal(target.expression)) return expr(target, target.parent);
        const t = temp();
        if (t === undefined) return undefined;
        temps.push(t);
        const object = rt("__wrote", [f.createAssignment(t, expr(target.expression, target)), t]);
        return ts.isPropertyAccessExpression(target)
          ? f.updatePropertyAccessExpression(target, object, target.name)
          : f.updateElementAccessExpression(target, object, expr(target.argumentExpression, target));
      }
      if (ts.isParenthesizedExpression(target)) {
        const inner = pattern(target.expression, temps);
        return inner === undefined ? undefined : f.updateParenthesizedExpression(target, inner);
      }
      if (ts.isArrayLiteralExpression(target)) {
        const elements: TS.Expression[] = [];
        for (const e of target.elements) {
          if (ts.isOmittedExpression(e)) elements.push(e);
          else if (ts.isSpreadElement(e)) {
            const inner = pattern(e.expression, temps);
            if (inner === undefined) return undefined;
            elements.push(f.updateSpreadElement(e, inner));
          } else if (ts.isBinaryExpression(e) && e.operatorToken.kind === K.EqualsToken) {
            const inner = pattern(e.left, temps);
            if (inner === undefined) return undefined;
            elements.push(f.updateBinaryExpression(e, inner, e.operatorToken, expr(e.right, e)));
          } else {
            const inner = pattern(e, temps);
            if (inner === undefined) return undefined;
            elements.push(inner);
          }
        }
        return f.updateArrayLiteralExpression(target, elements);
      }
      if (ts.isObjectLiteralExpression(target)) {
        const properties: TS.ObjectLiteralElementLike[] = [];
        for (const p of target.properties) {
          if (ts.isPropertyAssignment(p)) {
            const name = ts.isComputedPropertyName(p.name) ? f.updateComputedPropertyName(p.name, expr(p.name.expression, p.name)) : p.name;
            const init = p.initializer;
            let value: TS.Expression | undefined;
            if (ts.isBinaryExpression(init) && init.operatorToken.kind === K.EqualsToken) {
              const inner = pattern(init.left, temps);
              value = inner === undefined ? undefined : f.updateBinaryExpression(init, inner, init.operatorToken, expr(init.right, init));
            } else value = pattern(init, temps);
            if (value === undefined) return undefined;
            properties.push(f.updatePropertyAssignment(p, name, value));
          } else if (ts.isSpreadAssignment(p)) {
            const inner = pattern(p.expression, temps);
            if (inner === undefined) return undefined;
            properties.push(f.updateSpreadAssignment(p, inner));
          } else properties.push(visit(p, target) as TS.ObjectLiteralElementLike);
        }
        return f.updateObjectLiteralExpression(target, properties);
      }
      return expr(target, target.parent);
    };

    const handArgs = (args: readonly TS.Expression[], parent: TS.Node, wrap: (e: TS.Expression, spread: boolean) => TS.Expression): TS.Expression[] =>
      args.map((a) => (ts.isSpreadElement(a) ? f.createSpreadElement(wrap(expr(a.expression, a), true)) : wrap(expr(a, parent), false)));
    const handed = (e: TS.Expression, spread: boolean): TS.Expression => rt(spread ? "__handedAll" : "__handed", [e]);

    const visitCall = (n: TS.CallExpression, parent: TS.Node | undefined): TS.Node => {
      const callee = n.expression;
      if (ts.isIdentifier(callee) && callee.text === "eval") refuse("it calls eval");
      let cls = host.classifyCall(n);
      if (cls.kind !== "uncompiled" && n.arguments.some((a) => host.isUncompiledFunction(ts.isSpreadElement(a) ? a.expression : a))) {
        // A builtin running a callback nobody compiled: the callback may write anything it is handed.
        cls = { kind: "uncompiled", receiver: true };
      }
      const member = isMember(callee) && callee.expression.kind !== K.SuperKeyword ? callee : undefined;
      const nameOf = (m: TS.PropertyAccessExpression | TS.ElementAccessExpression): string | undefined =>
        ts.isPropertyAccessExpression(m) ? m.name.text : ts.isStringLiteralLike(m.argumentExpression) ? m.argumentExpression.text : undefined;
      switch (cls.kind) {
        case "none":
          return children(n);
        case "method":
        case "unknown": {
          if (member === undefined) {
            if (cls.kind === "method") return children(n);
            // A function the checker cannot see the body of: what it is handed is walked.
            return f.updateCallExpression(n, expr(callee, n), n.typeArguments, handArgs(n.arguments, n, handed));
          }
          const name = nameOf(member);
          const writes = name === undefined || RECEIVER_WRITERS.has(name);
          if (cls.kind === "method" && !writes) return children(n);
          if (isChain(member.expression) || (writes && continuesChain(n, parent))) {
            refuse("a method that may write its receiver is called through an optional chain");
            return children(n);
          }
          const t = temp();
          if (t === undefined) {
            refuse("a write is made where no temporary can be declared");
            return children(n);
          }
          // The method's name, for the run-time check — a computed one is not evaluated twice, but unknown.
          const key = (): TS.Expression => (name !== undefined ? f.createStringLiteral(name) : f.createVoidZero());
          const held: TS.Expression = cls.kind === "unknown" ? rt("__recv", [f.createAssignment(t, expr(member.expression, member)), key()]) : paren(f.createAssignment(t, expr(member.expression, member)));
          const updatedCallee = ts.isPropertyAccessExpression(member)
            ? ts.isPropertyAccessChain(member)
              ? f.updatePropertyAccessChain(member, held, member.questionDotToken, member.name)
              : f.updatePropertyAccessExpression(member, held, member.name)
            : ts.isElementAccessChain(member)
              ? f.updateElementAccessChain(member, held, member.questionDotToken, expr(member.argumentExpression, member))
              : f.updateElementAccessExpression(member, held, expr(member.argumentExpression, member));
          const args = cls.kind === "unknown" ? handArgs(n.arguments, n, (e, spread) => rt(spread ? "__argsOf" : "__argOf", [t, key(), e])) : n.arguments.map((a) => expr(a, n));
          const call = ts.isCallChain(n) ? f.updateCallChain(n, updatedCallee, n.questionDotToken, n.typeArguments, args) : f.updateCallExpression(n, updatedCallee, n.typeArguments, args);
          return writes ? rt("__wrote", [call, t]) : call;
        }
        case "target": {
          const first = n.arguments[0];
          if (first === undefined || ts.isSpreadElement(first)) return f.updateCallExpression(n, expr(callee, n), n.typeArguments, handArgs(n.arguments, n, handed));
          if (continuesChain(n, parent)) {
            refuse("a builtin that writes its argument is called inside an optional chain");
            return children(n);
          }
          const t = temp();
          if (t === undefined) {
            refuse("a write is made where no temporary can be declared");
            return children(n);
          }
          const args = n.arguments.map((a, i) => (i === 0 ? paren(f.createAssignment(t, expr(a, n))) : expr(a, n)));
          return rt("__wrote", [f.updateCallExpression(n, expr(callee, n), n.typeArguments, args), t]);
        }
        case "uncompiled": {
          let updatedCallee = expr(callee, n);
          if (cls.receiver && member !== undefined) {
            if (isChain(member.expression)) refuse("code nobody compiles is called through an optional chain");
            else {
              const object = handed(expr(member.expression, member), false);
              updatedCallee = ts.isPropertyAccessExpression(member)
                ? ts.isPropertyAccessChain(member)
                  ? f.updatePropertyAccessChain(member, object, member.questionDotToken, member.name)
                  : f.updatePropertyAccessExpression(member, object, member.name)
                : ts.isElementAccessChain(member)
                  ? f.updateElementAccessChain(member, object, member.questionDotToken, expr(member.argumentExpression, member))
                  : f.updateElementAccessExpression(member, object, expr(member.argumentExpression, member));
            }
          }
          const args = handArgs(n.arguments, n, handed);
          return ts.isCallChain(n) ? f.updateCallChain(n, updatedCallee, n.questionDotToken, n.typeArguments, args) : f.updateCallExpression(n, updatedCallee, n.typeArguments, args);
        }
      }
    };

    /** A write to the member `target`, made by `make` from the target with its object held; touched after. */
    const memberWrite = (target: TS.PropertyAccessExpression | TS.ElementAccessExpression, n: TS.Node, make: (held: TS.Expression) => TS.Expression): TS.Node => {
      if (isInternal(target.expression)) return children(n);
      if (target.expression.kind === K.SuperKeyword) return rt("__wrote", [children(n) as TS.Expression, f.createThis()]);
      if (isChain(target.expression)) {
        refuse("a member of an optional chain is written");
        return children(n);
      }
      const t = temp();
      if (t === undefined) {
        refuse("a write is made where no temporary can be declared");
        return children(n);
      }
      return rt("__wrote", [make(heldMember(target, t)), t]);
    };

    const visit = (n: TS.Node, parent: TS.Node | undefined): TS.Node => {
      if (ts.isTypeNode(n) && !ts.isExpressionWithTypeArguments(n)) return n;
      if (ts.isWithStatement(n)) refuse("it uses with");

      // A function declares its own temporaries — and a parameter's default, which cannot see them, none.
      if (ts.isFunctionLike(n) && (n as TS.FunctionLikeDeclaration).body !== undefined) {
        const own = new TempPool(counter);
        pools.push(own);
        let out: TS.Node;
        try {
          out = ts.visitEachChild(n, (child) => {
            if (ts.isParameter(child)) {
              pools.push(undefined);
              try {
                return visit(child, n);
              } finally {
                pools.pop();
              }
            }
            return visit(child, n);
          }, context);
        } finally {
          pools.pop();
        }
        return own.names.length > 0 ? withTemps(ts, out as TS.FunctionLikeDeclaration, own.names) : out;
      }
      if (ts.isClassStaticBlockDeclaration(n) || (ts.isPropertyDeclaration(n) && n.initializer !== undefined)) {
        pools.push(undefined);
        try {
          return children(n);
        } finally {
          pools.pop();
        }
      }

      if (ts.isBinaryExpression(n)) {
        const op = n.operatorToken.kind;
        const assigns = op === K.EqualsToken || (op >= K.FirstCompoundAssignment && op <= K.LastCompoundAssignment);
        if (assigns && isMember(n.left)) {
          return memberWrite(n.left, n, (held) => f.updateBinaryExpression(n, held, n.operatorToken, expr(n.right, n)));
        }
        if (op === K.EqualsToken && (ts.isArrayLiteralExpression(n.left) || ts.isObjectLiteralExpression(n.left))) {
          const temps: TS.Identifier[] = [];
          const left = pattern(n.left, temps);
          if (left === undefined) {
            refuse("a destructuring assignment writes a member where no temporary can be declared");
            return children(n);
          }
          const assignment = f.updateBinaryExpression(n, left, n.operatorToken, expr(n.right, n));
          return temps.length > 0 ? rt("__wrote", [assignment, ...temps]) : assignment;
        }
        return children(n);
      }
      if ((ts.isPrefixUnaryExpression(n) || ts.isPostfixUnaryExpression(n)) && (n.operator === K.PlusPlusToken || n.operator === K.MinusMinusToken) && isMember(n.operand)) {
        return memberWrite(n.operand, n, (held) =>
          ts.isPrefixUnaryExpression(n) ? f.updatePrefixUnaryExpression(n, held as TS.UnaryExpression) : f.updatePostfixUnaryExpression(n, held as TS.LeftHandSideExpression),
        );
      }
      if (ts.isDeleteExpression(n)) {
        const operand = unwrapParens(ts, n.expression);
        if (isMember(operand)) {
          if (isChain(operand) && !isChain(operand.expression)) {
            // `delete a?.b`: the chain is the member itself, whose object can be held.
            return memberWrite(operand, n, (held) => f.updateDeleteExpression(n, held));
          }
          if (isChain(operand)) {
            refuse("a member of an optional chain is deleted");
            return children(n);
          }
          return memberWrite(operand, n, (held) => f.updateDeleteExpression(n, held));
        }
        return children(n);
      }
      if ((ts.isForOfStatement(n) || ts.isForInStatement(n)) && !ts.isVariableDeclarationList(n.initializer)) {
        const temps: TS.Identifier[] = [];
        const target = pattern(n.initializer as TS.Expression, temps);
        if (target === undefined) {
          refuse("a loop's target is a member where no temporary can be declared");
          return children(n);
        }
        if (temps.length === 0) return children(n);
        const body = visit(n.statement, n) as TS.Statement;
        const touch = f.createExpressionStatement(rt("__wrote", [f.createVoidZero(), ...temps]));
        const statement = f.createBlock([touch, ...(ts.isBlock(body) ? body.statements : [body])], true);
        return ts.isForOfStatement(n)
          ? f.updateForOfStatement(n, n.awaitModifier, target, expr(n.expression, n), statement)
          : f.updateForInStatement(n, target, expr(n.expression, n), statement);
      }
      if (ts.isCallExpression(n)) return visitCall(n, parent);
      if (ts.isNewExpression(n)) {
        const cls = host.classifyCall(n);
        if ((cls.kind === "uncompiled" || cls.kind === "unknown") && n.arguments !== undefined && n.arguments.length > 0) {
          return f.updateNewExpression(n, expr(n.expression, n), n.typeArguments, handArgs(n.arguments, n, handed));
        }
        return children(n);
      }
      if (ts.isTaggedTemplateExpression(n) && ts.isTemplateExpression(n.template)) {
        const cls = host.classifyCall(n);
        if (cls.kind === "uncompiled" || cls.kind === "unknown") {
          const template = n.template;
          const spans = template.templateSpans.map((s) => f.updateTemplateSpan(s, handed(expr(s.expression, s), false), s.literal));
          return f.updateTaggedTemplateExpression(n, expr(n.tag, n), n.typeArguments, f.updateTemplateExpression(template, template.head, spans));
        }
        return children(n);
      }
      return children(n);
    };
    return visit(root, undefined);
  };

  const result = ts.transform(node as TS.Node, [transformer]);
  const out = result.transformed[0] as T;
  result.dispose();
  return untracked !== undefined ? { node: out, untracked } : { node: out };
}

function unwrapParens(ts: typeof TS, e: TS.Expression): TS.Expression {
  while (ts.isParenthesizedExpression(e)) e = e.expression;
  return e;
}

/** A function with `var <names>: any;` first in its body — an arrow's expression body made a block that returns it. */
function withTemps(ts: typeof TS, fn: TS.FunctionLikeDeclaration, names: readonly string[]): TS.Node {
  const f = ts.factory;
  const declaration = f.createVariableStatement(undefined, f.createVariableDeclarationList(names.map((name) => f.createVariableDeclaration(name, undefined, f.createKeywordTypeNode(ts.SyntaxKind.AnyKeyword)))));
  const body = fn.body!;
  let block: TS.Block;
  if (ts.isBlock(body)) {
    // After any directive prologue (`"use strict"`), which must stay first to be one.
    let at = 0;
    while (at < body.statements.length && ts.isExpressionStatement(body.statements[at]!) && ts.isStringLiteral((body.statements[at] as TS.ExpressionStatement).expression)) at++;
    block = f.updateBlock(body, [...body.statements.slice(0, at), declaration, ...body.statements.slice(at)]);
  } else block = f.createBlock([declaration, f.createReturnStatement(body as TS.Expression)], true);
  if (ts.isFunctionDeclaration(fn)) return f.updateFunctionDeclaration(fn, fn.modifiers, fn.asteriskToken, fn.name, fn.typeParameters, fn.parameters, fn.type, block);
  if (ts.isFunctionExpression(fn)) return f.updateFunctionExpression(fn, fn.modifiers, fn.asteriskToken, fn.name, fn.typeParameters, fn.parameters, fn.type, block);
  if (ts.isArrowFunction(fn)) return f.updateArrowFunction(fn, fn.modifiers, fn.typeParameters, fn.parameters, fn.type, fn.equalsGreaterThanToken, block);
  if (ts.isMethodDeclaration(fn)) return f.updateMethodDeclaration(fn, fn.modifiers, fn.asteriskToken, fn.name, fn.questionToken, fn.typeParameters, fn.parameters, fn.type, block);
  if (ts.isGetAccessorDeclaration(fn)) return f.updateGetAccessorDeclaration(fn, fn.modifiers, fn.name, fn.parameters, fn.type, block);
  if (ts.isSetAccessorDeclaration(fn)) return f.updateSetAccessorDeclaration(fn, fn.modifiers, fn.name, fn.parameters, block);
  if (ts.isConstructorDeclaration(fn)) return f.updateConstructorDeclaration(fn, fn.modifiers, fn.parameters, block);
  return fn;
}
