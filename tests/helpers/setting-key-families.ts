import ts from 'typescript';

/** A settings store method and the argument that names what it writes: a key, or a patch whose `set` entries do. */
const STORE_WRITES: Readonly<Record<string, 'key' | 'patch'>> = {
  setSetting: 'key',
  mergeSettingStringSet: 'key',
  applySettingsPatch: 'patch',
  applyCredentialSettingsPatch: 'patch',
};

const SQL_WRITE = /\b(?:INTO|UPDATE)\s+app_settings\b/;
/** The placeholder a SQL write binds its key to: after `key =`, or first in an insert whose first column is `key`. */
const SQL_KEY = [/\bkey\s*=\s*\?/, /\bINTO\s+app_settings\s*\(\s*key\s*,[^)]*\)\s*VALUES\s*\(\s*\?/];
const ROOT = '/repo/';
/** Bounds on the calls a trace follows and on the nodes it resolves along one path. A key past either is untraced. */
const MAX_DEPTH = 12;
const MAX_PATH = 80;

/** A write whose key could not be traced to text: its file, and its site, which is the enclosing function and the expression. */
export interface UntracedKey {
  file: string;
  site: string;
}

export interface SettingKeyWrites {
  /** By file, each whole key and key prefix that the file gives a write to `app_settings`. */
  given: ReadonlyMap<string, ReadonlySet<string>>;
  untraced: readonly UntracedKey[];
}

interface Frame {
  owner: string;
  bindings: ReadonlyMap<ts.ParameterDeclaration, () => Origin[]>;
  depth: number;
}

type Gap = { gap: ts.Node };
type Located = { node: ts.Expression; frame: Frame };
/** Where an expression's value comes from. `given` is a store method's own parameter, traced at each call. */
type Origin = Located | Gap | 'given';
type Text = { text: string; whole: boolean; owner: string };

const isLocated = (origin: Origin): origin is Located => typeof origin === 'object' && 'node' in origin;
const isText = (value: Text | Gap | 'given'): value is Text => typeof value === 'object' && 'text' in value;

function unwrap(node: ts.Expression): ts.Expression {
  while (ts.isParenthesizedExpression(node) || ts.isAsExpression(node) || ts.isSatisfiesExpression(node) ||
    ts.isNonNullExpression(node) || ts.isTypeAssertionExpression(node) || ts.isAwaitExpression(node)) node = node.expression;
  return node;
}

function calleeName(call: ts.CallExpression): string {
  const callee = call.expression;
  return ts.isIdentifier(callee) ? callee.text : ts.isPropertyAccessExpression(callee) ? callee.name.text : '';
}

function nameNode(fn: ts.SignatureDeclaration): ts.Node | undefined {
  if (ts.isConstructorDeclaration(fn)) return fn.parent.name;
  if (fn.name) return fn.name;
  const parent = fn.parent;
  return ts.isVariableDeclaration(parent) || ts.isPropertyAssignment(parent) || ts.isPropertyDeclaration(parent)
    ? parent.name
    : undefined;
}

function functionName(fn: ts.SignatureDeclaration): string | undefined {
  const name = nameNode(fn);
  return name && ts.isIdentifier(name) ? name.text : undefined;
}

function enclosingFunction(node: ts.Node): string {
  for (let at = node.parent; at; at = at.parent) {
    const name = ts.isFunctionLike(at) ? functionName(at) : undefined;
    if (name) return name;
  }
  return 'top level';
}

function propertyName(name: ts.PropertyName | undefined): string | undefined {
  return name && (ts.isIdentifier(name) || ts.isStringLiteral(name) || ts.isNumericLiteral(name)) ? name.text : undefined;
}

function returnedExpressions(fn: ts.FunctionLikeDeclaration): ts.Expression[] {
  if (!fn.body) return [];
  if (!ts.isBlock(fn.body)) return [fn.body];
  const found: ts.Expression[] = [];
  const visit = (node: ts.Node) => {
    if (ts.isReturnStatement(node) && node.expression) found.push(node.expression);
    else if (!ts.isFunctionLike(node)) ts.forEachChild(node, visit);
  };
  ts.forEachChild(fn.body, visit);
  return found;
}

function functionOf(declaration: ts.Declaration | undefined): ts.FunctionLikeDeclaration | undefined {
  if (!declaration) return undefined;
  if (ts.isFunctionDeclaration(declaration) || ts.isMethodDeclaration(declaration)) return declaration;
  const value = ts.isVariableDeclaration(declaration) || ts.isPropertyAssignment(declaration) ? declaration.initializer : undefined;
  return value && (ts.isArrowFunction(value) || ts.isFunctionExpression(value)) ? value : undefined;
}

/** A store write method named where it is not called and its name does not carry over, so calls through it go unseen. */
function storeWriteTakenAsValue(node: ts.Identifier): boolean {
  if (!Object.hasOwn(STORE_WRITES, node.text)) return false;
  const parent = node.parent;
  const access = ts.isPropertyAccessExpression(parent) && parent.name === node ? parent : node;
  const user = access.parent;
  if (ts.isCallExpression(user) && user.expression === access) return false;
  if (access === node && 'name' in parent && parent.name === node) return false;
  return !ts.isShorthandPropertyAssignment(user) && !ts.isTypeNode(user) && !ts.isImportSpecifier(user) &&
    !ts.isExportSpecifier(user) && !ts.isQualifiedName(user);
}

function once<T>(compute: () => T): () => T {
  let value: { result: T } | undefined;
  return () => (value ??= { result: compute() }).result;
}

/**
 * Traces the key of every write to `app_settings` in a source set to the text
 * it starts with, and to the file that gives it. A write is a call of a store
 * write method by its name, or SQL that inserts or updates `app_settings`. A
 * key a function takes as a parameter is traced through every call of that
 * function, so the callers of a helper give its keys. A store method's own
 * parameter is the key its caller gives, traced at that call. Untraced are a
 * key with no text before its first part that cannot be traced, a parameter
 * of a function that may be called where its arguments cannot be traced, and
 * a store write method taken as a value under another name.
 */
export function settingKeyWrites(files: ReadonlyMap<string, string>): SettingKeyWrites {
  const options: ts.CompilerOptions = {
    allowJs: true, noLib: true, noResolve: true, types: [], noEmit: true, allowImportingTsExtensions: true,
    module: ts.ModuleKind.ESNext, moduleResolution: ts.ModuleResolutionKind.Bundler, target: ts.ScriptTarget.ESNext,
  };
  const pathOf = (fileName: string) => fileName.startsWith(ROOT) ? fileName.slice(ROOT.length) : fileName;
  const host = ts.createCompilerHost(options, true);
  host.getCurrentDirectory = () => ROOT;
  host.fileExists = (fileName) => files.has(pathOf(fileName));
  host.readFile = (fileName) => files.get(pathOf(fileName));
  host.directoryExists = () => true;
  host.getSourceFile = (fileName, language) => {
    const text = files.get(pathOf(fileName));
    return text === undefined ? undefined : ts.createSourceFile(fileName, text, language, true);
  };
  const program = ts.createProgram([...files.keys()].map((path) => ROOT + path), options, host);
  const checker = program.getTypeChecker();

  const storeWrites: ts.CallExpression[] = [];
  const sqlWrites: (ts.StringLiteralLike | ts.TemplateHead)[] = [];
  const takenAsValue: ts.Identifier[] = [];
  const renames = new Map<string, string[]>();
  for (const file of program.getSourceFiles()) {
    const visit = (node: ts.Node) => {
      if (ts.isCallExpression(node) && Object.hasOwn(STORE_WRITES, calleeName(node))) storeWrites.push(node);
      if ((ts.isStringLiteralLike(node) || ts.isTemplateHead(node)) && SQL_WRITE.test(node.text)) sqlWrites.push(node);
      if (ts.isIdentifier(node) && storeWriteTakenAsValue(node)) takenAsValue.push(node);
      if ((ts.isImportSpecifier(node) || ts.isExportSpecifier(node)) && node.propertyName) {
        const name = node.propertyName.text;
        renames.set(name, [...renames.get(name) ?? [], node.name.text]);
      }
      ts.forEachChild(node, visit);
    };
    visit(file);
  }

  const frameAt = (node: ts.Node, depth: number): Frame =>
    ({ owner: pathOf(node.getSourceFile().fileName), bindings: new Map(), depth });
  const resolved = (symbol: ts.Symbol | undefined) =>
    symbol && symbol.flags & ts.SymbolFlags.Alias ? checker.getAliasedSymbol(symbol) : symbol;
  const symbolOf = (node: ts.Node) => resolved(checker.getSymbolAtLocation(node));
  const followed = new Map<ts.ParameterDeclaration, Origin[] | 'tracing'>();
  const calls = new Map<ts.SignatureDeclaration, (ts.CallExpression | ts.NewExpression)[] | undefined>();
  const mutated = new Map<ts.Symbol, ts.Expression[]>();
  const resolvingValues = new Set<ts.Node>();
  const resolvingElements = new Set<ts.Node>();
  const resolvingMembers = new Set<ts.Node>();

  /**
   * The member a property access names on `this`, a namespace import, an enum
   * or a class, from its symbol table: `null` when it has none, and undefined
   * for any other receiver, which is resolved by structure. Asking the checker
   * for the member would infer the receiver's type, which recurses deeply.
   */
  function memberOf(access: ts.PropertyAccessExpression): ts.Symbol | null | undefined {
    const name = ts.escapeLeadingUnderscores(access.name.text);
    if (access.expression.kind === ts.SyntaxKind.ThisKeyword) {
      const owner = ts.findAncestor(access, ts.isClassLike);
      const symbol = owner?.name && symbolOf(owner.name);
      return symbol?.members?.get(name) ?? null;
    }
    const symbol = ts.isIdentifier(access.expression) ? symbolOf(access.expression) : undefined;
    return symbol && symbol.flags & (ts.SymbolFlags.Module | ts.SymbolFlags.Enum | ts.SymbolFlags.Class)
      ? resolved(symbol.exports?.get(name)) ?? null
      : undefined;
  }

  /** Resolves a node once along any one path. A path that returns to a node it is resolving is a cycle, and a gap. */
  function acyclic(active: Set<ts.Node>, node: ts.Node, frame: Frame, resolve: () => Origin[]): Origin[] {
    const path = resolvingValues.size + resolvingElements.size + resolvingMembers.size;
    if (frame.depth > MAX_DEPTH || path > MAX_PATH || active.has(node)) return [{ gap: node }];
    active.add(node);
    try {
      return resolve();
    } finally {
      active.delete(node);
    }
  }

  function origins(expression: ts.Expression, frame: Frame): Origin[] {
    const node = unwrap(expression);
    return acyclic(resolvingValues, node, frame, () => originsOf(node, frame));
  }

  function originsOf(node: ts.Expression, frame: Frame): Origin[] {
    if (ts.isConditionalExpression(node)) return [...origins(node.whenTrue, frame), ...origins(node.whenFalse, frame)];
    if (ts.isBinaryExpression(node) && (node.operatorToken.kind === ts.SyntaxKind.QuestionQuestionToken ||
      node.operatorToken.kind === ts.SyntaxKind.BarBarToken)) return [...origins(node.left, frame), ...origins(node.right, frame)];
    if (node.kind === ts.SyntaxKind.NullKeyword || (ts.isIdentifier(node) && node.text === 'undefined')) return [];
    if (ts.isIdentifier(node)) return declared(symbolOf(node), node, frame);
    if (ts.isPropertyAccessExpression(node)) {
      const member = memberOf(node);
      return member === undefined ? members(origins(node.expression, frame), node.name.text) : declared(member, node, frame);
    }
    if (ts.isElementAccessExpression(node)) {
      const index = unwrap(node.argumentExpression);
      const name = ts.isStringLiteralLike(index) || ts.isNumericLiteral(index) ? index.text : undefined;
      return members(origins(node.expression, frame), name);
    }
    if (ts.isCallExpression(node)) {
      const callee = ts.isPropertyAccessExpression(node.expression) ? memberOf(node.expression) : symbolOf(node.expression);
      const fn = functionOf(callee?.valueDeclaration);
      if (!fn) {
        return ts.isPropertyAccessExpression(node.expression) && ['find', 'findLast', 'at'].includes(node.expression.name.text)
          ? elements(node.expression.expression, frame)
          : [{ node, frame }];
      }
      const bindings = new Map(frame.bindings);
      fn.parameters.forEach((parameter, index) => {
        const argument = node.arguments[index] ?? parameter.initializer;
        if (argument && !parameter.dotDotDotToken) bindings.set(parameter, once(() => origins(argument, frame)));
      });
      const inner = { ...frame, bindings, depth: frame.depth + 1 };
      return returnedExpressions(fn).flatMap((returned) => origins(returned, inner));
    }
    return [{ node, frame }];
  }

  function declared(symbol: ts.Symbol | null | undefined, at: ts.Node, frame: Frame): Origin[] {
    const declaration = symbol?.valueDeclaration;
    if (!symbol || !declaration) return [{ gap: at }];
    if (ts.isParameter(declaration)) return parameter(declaration, at, frame);
    if (ts.isBindingElement(declaration)) return destructured(declaration, at, frame);
    if (ts.isVariableDeclaration(declaration) && ts.isForOfStatement(declaration.parent.parent)) {
      return elements(declaration.parent.parent.expression, frame);
    }
    if (ts.isVariableDeclaration(declaration) || ts.isPropertyDeclaration(declaration)) {
      const values = [...declaration.initializer ? [declaration.initializer] : [], ...mutations(symbol, declaration)];
      return values.length ? values.flatMap((value) => origins(value, frame)) : [{ gap: at }];
    }
    if ((ts.isPropertyAssignment(declaration) || ts.isEnumMember(declaration)) && declaration.initializer) {
      return origins(declaration.initializer, frame);
    }
    if (ts.isShorthandPropertyAssignment(declaration)) {
      return declared(checker.getShorthandAssignmentValueSymbol(declaration), at, frame);
    }
    return [{ gap: at }];
  }

  /** What is assigned to a variable or class field after its declaration, and each call that pushes to it. */
  function mutations(symbol: ts.Symbol, declaration: ts.VariableDeclaration | ts.PropertyDeclaration): ts.Expression[] {
    const known = mutated.get(symbol);
    if (known) return known;
    const found: ts.Expression[] = [];
    mutated.set(symbol, found);
    const refersTo = (node: ts.Expression) => {
      const target = ts.isPropertyAccessExpression(node) ? node.name : node;
      return ts.isIdentifier(target) && target.text === symbol.name &&
        (ts.isPropertyAccessExpression(node) ? memberOf(node) : symbolOf(target)) === symbol;
    };
    const visit = (node: ts.Node) => {
      if (ts.isBinaryExpression(node) && node.operatorToken.kind === ts.SyntaxKind.EqualsToken && refersTo(node.left)) {
        found.push(node.right);
      }
      if (ts.isCallExpression(node) && ts.isPropertyAccessExpression(node.expression) &&
        ['push', 'unshift'].includes(node.expression.name.text) && refersTo(node.expression.expression)) found.push(node);
      ts.forEachChild(node, visit);
    };
    visit(ts.isPropertyDeclaration(declaration) ? declaration.parent : declaration.getSourceFile());
    return found;
  }

  function destructured(element: ts.BindingElement, at: ts.Node, frame: Frame): Origin[] {
    const pattern = element.parent;
    const holder = pattern.parent;
    const whole: Origin[] = ts.isBindingElement(holder) ? destructured(holder, at, frame)
      : ts.isParameter(holder) ? parameter(holder, at, frame)
      : ts.isVariableDeclaration(holder) && ts.isForOfStatement(holder.parent.parent)
        ? elements(holder.parent.parent.expression, frame)
        : ts.isVariableDeclaration(holder) && holder.initializer ? origins(holder.initializer, frame) : [{ gap: at }];
    const name = element.dotDotDotToken ? undefined : ts.isArrayBindingPattern(pattern)
      ? String(pattern.elements.indexOf(element))
      : propertyName(element.propertyName ?? (ts.isIdentifier(element.name) ? element.name : undefined));
    return [...members(whole, name), ...element.initializer ? origins(element.initializer, frame) : []];
  }

  /** The names a function is called by: its own, and each one an import or export renames it to. */
  function namesOf(name: string): Set<string> {
    const names = new Set([name]);
    for (const known of names) for (const alias of renames.get(known) ?? []) names.add(alias);
    return names;
  }

  /**
   * Every call of a function, or undefined when it may be called where its
   * arguments cannot be traced: through a callee that cannot be resolved, or
   * through a reference to it held as a value.
   */
  function callsOf(fn: ts.SignatureDeclaration): (ts.CallExpression | ts.NewExpression)[] | undefined {
    if (!calls.has(fn)) calls.set(fn, findCalls(fn));
    return calls.get(fn);
  }

  function findCalls(fn: ts.SignatureDeclaration): (ts.CallExpression | ts.NewExpression)[] | undefined {
    const named = nameNode(fn);
    const target = named && symbolOf(named);
    if (!named || !ts.isIdentifier(named) || !target) return undefined;
    const names = namesOf(named.text);
    const sites: (ts.CallExpression | ts.NewExpression)[] = [];
    let untraceable = false;
    const visit = (node: ts.Node) => {
      if (ts.isIdentifier(node) && names.has(node.text) && node !== named) {
        const parent = node.parent;
        const access = ts.isPropertyAccessExpression(parent) && parent.name === node ? parent : node;
        const user = access.parent;
        const declares = access === node && 'name' in parent && parent.name === node;
        if (!declares && !ts.isTypeNode(user) && !ts.isQualifiedName(user) && !ts.isImportSpecifier(user) &&
          !ts.isExportSpecifier(user)) {
          const symbol = ts.isPropertyAccessExpression(access) ? memberOf(access) : symbolOf(node);
          const call = (ts.isCallExpression(user) || ts.isNewExpression(user)) && user.expression === access ? user : undefined;
          const declaration = symbol?.valueDeclaration;
          if (!call) untraceable ||= !symbol || symbol === target;
          else if (symbol === target) sites.push(call);
          else untraceable ||= !declaration || !(functionOf(declaration) || ts.isClassDeclaration(declaration));
        }
      }
      if (!untraceable) ts.forEachChild(node, visit);
    };
    for (const file of program.getSourceFiles()) {
      if ([...names].some((name) => file.text.includes(name))) visit(file);
    }
    return untraceable ? undefined : sites;
  }

  function parameter(declaration: ts.ParameterDeclaration, at: ts.Node, frame: Frame): Origin[] {
    const bound = frame.bindings.get(declaration);
    if (bound) return bound();
    const fn = declaration.parent;
    const name = functionName(fn);
    if (name && Object.hasOwn(STORE_WRITES, name)) return ['given'];
    const index = fn.parameters.indexOf(declaration);
    const call = fn.parent;
    if (index === 0 && ts.isCallExpression(call) && ts.isPropertyAccessExpression(call.expression) &&
      call.arguments[0] === fn && ['map', 'flatMap', 'forEach'].includes(call.expression.name.text)) {
      return elements(call.expression.expression, frame);
    }
    const sites = callsOf(fn);
    const known = followed.get(declaration);
    if (!sites?.length || known === 'tracing') return [{ gap: at }];
    if (known) return known;
    followed.set(declaration, 'tracing');
    const traced = sites.flatMap((site) => {
      const argument = site.arguments?.[index] ?? declaration.initializer;
      return argument ? origins(argument, frameAt(site, frame.depth + 1)) : [];
    });
    followed.set(declaration, traced);
    return traced;
  }

  /** The value of a named member, or of every member when the name is not known, of each object or array origin. */
  function members(objects: readonly Origin[], name: string | undefined): Origin[] {
    return objects.flatMap((object): Origin[] => {
      if (!isLocated(object)) return [object];
      const { node, frame } = object;
      if (ts.isArrayLiteralExpression(node)) {
        const element = node.elements.some(ts.isSpreadElement) || name === undefined ? undefined : node.elements[Number(name)];
        return element ? origins(element, frame) : elements(node, frame);
      }
      if (!ts.isObjectLiteralExpression(node)) return [{ gap: node }];
      return acyclic(resolvingMembers, node, frame, () => node.properties.flatMap((property): Origin[] => {
        if (ts.isSpreadAssignment(property)) return members(origins(property.expression, frame), name);
        if (name !== undefined && propertyName(property.name) !== name) return [];
        if (ts.isPropertyAssignment(property)) return origins(property.initializer, frame);
        if (ts.isShorthandPropertyAssignment(property)) {
          return declared(checker.getShorthandAssignmentValueSymbol(property), property.name, frame);
        }
        return [];
      }));
    });
  }

  function elements(expression: ts.Expression, frame: Frame): Origin[] {
    return acyclic(resolvingElements, expression, frame, () => elementsOf(expression, frame));
  }

  function elementsOf(expression: ts.Expression, frame: Frame): Origin[] {
    return origins(expression, frame).flatMap((origin): Origin[] => {
      if (!isLocated(origin)) return [origin];
      const { node } = origin;
      if (ts.isArrayLiteralExpression(node)) {
        return node.elements.flatMap((element) => ts.isSpreadElement(element)
          ? elements(element.expression, origin.frame)
          : ts.isOmittedExpression(element) ? [] : origins(element, origin.frame));
      }
      if (ts.isCallExpression(node) && ts.isPropertyAccessExpression(node.expression)) {
        const method = node.expression.name.text;
        const callback = node.arguments[0] && unwrap(node.arguments[0]);
        if ((method === 'map' || method === 'flatMap') && callback &&
          (ts.isArrowFunction(callback) || ts.isFunctionExpression(callback))) {
          return returnedExpressions(callback).flatMap((returned) =>
            method === 'map' ? origins(returned, origin.frame) : elements(returned, origin.frame));
        }
        if (['filter', 'slice', 'sort', 'toSorted'].includes(method)) return elements(node.expression.expression, origin.frame);
        if (method === 'push' || method === 'unshift') {
          return node.arguments.flatMap((argument) => ts.isSpreadElement(argument)
            ? elements(argument.expression, origin.frame)
            : origins(argument, origin.frame));
        }
      }
      return [{ gap: node }];
    });
  }

  /** The text each origin starts with. A part that cannot be traced ends a prefix, or is a gap when no text precedes it. */
  function texts(located: readonly Origin[]): (Text | Gap | 'given')[] {
    return located.flatMap((origin): (Text | Gap | 'given')[] => {
      if (!isLocated(origin)) return [origin];
      const { node, frame } = origin;
      if (ts.isStringLiteralLike(node)) return [{ text: node.text, whole: true, owner: frame.owner }];
      let head: string;
      let parts: (ts.Expression | string)[];
      if (ts.isTemplateExpression(node)) {
        head = node.head.text;
        parts = node.templateSpans.flatMap((span) => [span.expression, span.literal.text]);
      } else if (ts.isBinaryExpression(node) && node.operatorToken.kind === ts.SyntaxKind.PlusToken) {
        head = '';
        parts = [node.left, node.right];
      } else {
        return [{ gap: node }];
      }
      let partial: (Text | Gap | 'given')[] = [{ text: head, whole: true, owner: frame.owner }];
      for (const part of parts) {
        partial = partial.flatMap((before) => {
          if (!isText(before) || !before.whole) return [before];
          const after = typeof part === 'string' ? [{ text: part, whole: true, owner: frame.owner }] : texts(origins(part, frame));
          return after.map((next) => isText(next)
            ? { text: before.text + next.text, whole: next.whole, owner: before.text ? before.owner : next.owner }
            : before.text ? { ...before, whole: false } : next);
        });
      }
      return partial;
    });
  }

  function storeWrittenKeys(call: ts.CallExpression): Origin[] {
    const argument = call.arguments[0];
    if (!argument) return [];
    const written = origins(argument, frameAt(call, 0));
    if (STORE_WRITES[calleeName(call)] === 'key') return written;
    return members(members(written, 'set').flatMap((set) => isLocated(set) ? elements(set.node, set.frame) : [set]), 'key');
  }

  function sqlWrittenKeys(literal: ts.StringLiteralLike | ts.TemplateHead): Origin[] {
    const call = literal.parent;
    const match = SQL_KEY.map((pattern) => pattern.exec(literal.text)).find(Boolean);
    if (!match || !ts.isStringLiteralLike(literal) || !ts.isCallExpression(call) || call.arguments[0] !== literal) {
      return [{ gap: literal }];
    }
    const placeholder = literal.text.slice(0, match.index + match[0].length).split('?').length - 2;
    const argument = call.arguments[placeholder + 1];
    return argument ? origins(argument, frameAt(call, 0)) : [{ gap: literal }];
  }

  const given = new Map<string, Set<string>>();
  const untraced = new Map<ts.Node, UntracedKey>();
  const gap = (node: ts.Node) => untraced.set(node, {
    file: pathOf(node.getSourceFile().fileName),
    site: `${enclosingFunction(node)}: ${node.getText().replace(/\s+/g, ' ')}`,
  });
  const record = (site: ts.Node, keys: readonly Origin[]) => {
    for (const key of texts(keys)) {
      if (key === 'given') continue;
      if (!isText(key)) gap(key.gap);
      else if (key.text) given.set(key.owner, given.get(key.owner) ?? new Set()).get(key.owner)!.add(key.text);
      else gap(site);
    }
  };
  for (const call of storeWrites) record(call, storeWrittenKeys(call));
  for (const literal of sqlWrites) record(literal, sqlWrittenKeys(literal));
  for (const reference of takenAsValue) gap(reference);
  return { given, untraced: [...untraced.values()] };
}
