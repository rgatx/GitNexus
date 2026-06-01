import Parser from 'tree-sitter';
import CSharp from 'tree-sitter-c-sharp';
import {
  compilePatterns,
  runCompiledPatterns,
  type LanguagePatterns,
} from '../tree-sitter-scanner.js';
import type { HttpDetection, HttpLanguagePlugin } from './types.js';

/**
 * C# (ASP.NET Core) HTTP plugin. Handles attribute routing on MVC / Web
 * API controllers:
 *   - Class-level `[Route("api/[controller]")]` prefixes (with `[controller]`
 *     / `[action]` token expansion)
 *   - Method-level verb attributes `[HttpGet]` / `[HttpPost]` / `[HttpPut]`
 *     / `[HttpDelete]` / `[HttpPatch]` / `[HttpHead]` / `[HttpOptions]`,
 *     each optionally carrying an inline route template `[HttpGet("x")]`
 *   - The split form where a bare verb attribute pairs with a sibling
 *     `[Route("x")]` on the same method (`[HttpPost]` + `[Route("submit")]`)
 *
 * Producers only. C# `HttpClient` *consumers* are a separate concern
 * (and the React `fetch()` consumer tier is already covered by the node
 * plugin), so they are intentionally out of scope here — the gap this
 * plugin closes is that ASP.NET controllers were previously invisible as
 * HTTP *providers*, leaving every C#-backed API↔frontend boundary with
 * zero cross-links.
 *
 * Unlike the Java/Spring plugin there is no `scanProject`: ASP.NET
 * attribute routing is self-contained within a single controller file
 * (class prefix + method attributes), so no cross-file inheritance pass
 * is required.
 */

const VERB_ATTRIBUTE_TO_HTTP: Record<string, string> = {
  HttpGet: 'GET',
  HttpPost: 'POST',
  HttpPut: 'PUT',
  HttpDelete: 'DELETE',
  HttpPatch: 'PATCH',
  HttpHead: 'HEAD',
  HttpOptions: 'OPTIONS',
};

// One query to enumerate every class declaration; attribute reading is
// then done structurally (C# attributes are regular direct children of
// the declaration, so a tree walk is clearer and more robust than a deep
// S-expression). Compiling the query at module load still gives the
// loud-fail-on-bad-grammar guarantee the other plugins rely on.
const CSHARP_CLASS_PATTERNS = compilePatterns({
  name: 'csharp-class-declaration',
  language: CSharp,
  patterns: [
    {
      meta: {},
      query: `(class_declaration) @class`,
    },
  ],
} satisfies LanguagePatterns<Record<string, never>>);

interface CSharpAttribute {
  /** Simple attribute name with any namespace qualifier and `Attribute` suffix stripped. */
  name: string;
  /** String-literal arguments in source order (the first is the route template). */
  stringArgs: string[];
}

/**
 * Resolve a C# attribute name to its canonical simple form. C# allows the
 * `Attribute` suffix to be omitted at use sites (`[HttpGet]` ==
 * `[HttpGetAttribute]`) and permits namespace qualification
 * (`[Microsoft.AspNetCore.Mvc.HttpGet]`); both are normalised here.
 */
function simpleAttributeName(raw: string): string {
  const last = raw.split('.').pop() ?? raw;
  return last.endsWith('Attribute') ? last.slice(0, -'Attribute'.length) : last;
}

/**
 * Read the literal value out of a C# string-literal node. Regular,
 * verbatim (`@"..."`) and raw (`"""..."""`) literals all expose an
 * unquoted `*_content` child; fall back to the raw node text (sans
 * quotes) for any shape that does not. Interpolated strings have no plain
 * content child and yield null so templated/dynamic routes are skipped.
 */
function literalValue(strNode: Parser.SyntaxNode): string | null {
  const content = strNode.namedChildren.find((c) => c.type.endsWith('_content'));
  if (content) return content.text;
  const raw = strNode.text;
  const first = raw[0];
  const last = raw[raw.length - 1];
  if ((first === '"' || first === '@') && last === '"' && raw.length >= 2) {
    return raw.replace(/^@/, '').replace(/^"/, '').replace(/"$/, '');
  }
  return null;
}

const STRING_LITERAL_TYPES = new Set([
  'string_literal',
  'verbatim_string_literal',
  'raw_string_literal',
]);

/** Read all `[...]` attributes declared directly on a class/method node. */
function readAttributes(declNode: Parser.SyntaxNode): CSharpAttribute[] {
  const out: CSharpAttribute[] = [];
  for (const child of declNode.namedChildren) {
    if (child.type !== 'attribute_list') continue;
    for (const attr of child.namedChildren) {
      if (attr.type !== 'attribute') continue;
      const nameNode = attr.childForFieldName('name') ?? attr.namedChildren[0];
      if (!nameNode) continue;
      const stringArgs: string[] = [];
      const argList = attr.namedChildren.find((c) => c.type === 'attribute_argument_list');
      if (argList) {
        for (const argument of argList.namedChildren) {
          if (argument.type !== 'attribute_argument') continue;
          const lit = argument.namedChildren.find((c) => STRING_LITERAL_TYPES.has(c.type));
          if (!lit) continue;
          const value = literalValue(lit);
          if (value !== null) stringArgs.push(value);
        }
      }
      out.push({ name: simpleAttributeName(nameNode.text), stringArgs });
    }
  }
  return out;
}

/**
 * Expand the ASP.NET routing tokens `[controller]` and `[action]` in a
 * route template. `[controller]` resolves to the class name minus its
 * trailing `Controller` suffix; `[action]` resolves to the method name.
 * Both are matched case-insensitively, as ASP.NET does.
 */
function expandRouteTokens(template: string, controllerName: string, actionName: string): string {
  return template.replace(/\[controller\]/gi, controllerName).replace(/\[action\]/gi, actionName);
}

/**
 * Join a class-level prefix and a method-level path into one URL path.
 * Matches the Java plugin's `joinPath`: strip surrounding slashes, then
 * ensure exactly one separating slash. An empty method path collapses to
 * just the prefix (a bare `[HttpGet]` on a routed controller).
 */
function joinPath(prefix: string, methodPath: string): string {
  const cleanPrefix = prefix.replace(/^\/+/, '').replace(/\/+$/, '');
  const cleanSub = methodPath.replace(/^\/+/, '').replace(/\/+$/, '');
  if (!cleanPrefix) return cleanSub ? `/${cleanSub}` : '/';
  return cleanSub ? `/${cleanPrefix}/${cleanSub}` : `/${cleanPrefix}`;
}

/** Class name without its conventional `Controller` suffix, for `[controller]`. */
function controllerToken(className: string): string {
  return className.endsWith('Controller') ? className.slice(0, -'Controller'.length) : className;
}

/**
 * Direct method declarations of a class, not descending into nested type
 * declarations (mirrors the Java plugin's `collectDirectMethods`).
 */
function collectDirectMethods(classNode: Parser.SyntaxNode): Parser.SyntaxNode[] {
  const out: Parser.SyntaxNode[] = [];
  const visit = (node: Parser.SyntaxNode): void => {
    for (const child of node.namedChildren) {
      if (child.type === 'method_declaration') {
        out.push(child);
        continue;
      }
      if (
        child !== classNode &&
        (child.type === 'class_declaration' ||
          child.type === 'struct_declaration' ||
          child.type === 'record_declaration')
      ) {
        continue;
      }
      visit(child);
    }
  };
  visit(classNode);
  return out;
}

/** The class-level route prefix from a `[Route("...")]` attribute, if any. */
function classRoutePrefix(attributes: CSharpAttribute[], controllerName: string): string {
  for (const attr of attributes) {
    const template = attr.stringArgs[0];
    if (attr.name === 'Route' && template !== undefined) {
      // `[action]` is meaningless at class scope; leave it for the method join.
      return expandRouteTokens(template, controllerName, '');
    }
  }
  return '';
}

function detectMethodRoutes(
  methodNode: Parser.SyntaxNode,
  classPrefix: string,
  controllerName: string,
): HttpDetection[] {
  const attributes = readAttributes(methodNode);
  const methodName = methodNode.childForFieldName('name')?.text ?? null;

  // A method-level `[Route("x")]` supplies the path for any bare verb
  // attribute on the same method. Inline verb templates take precedence.
  const sharedRouteTemplate = attributes.find((a) => a.name === 'Route' && a.stringArgs.length > 0)
    ?.stringArgs[0];

  const out: HttpDetection[] = [];
  for (const attr of attributes) {
    const httpMethod = VERB_ATTRIBUTE_TO_HTTP[attr.name];
    if (!httpMethod) continue;
    const rawTemplate = attr.stringArgs[0] ?? sharedRouteTemplate ?? '';
    const template = expandRouteTokens(rawTemplate, controllerName, methodName ?? '');
    out.push({
      role: 'provider',
      framework: 'aspnet',
      method: httpMethod,
      path: joinPath(classPrefix, template),
      name: methodName,
      confidence: 0.8,
    });
  }
  return out;
}

export const CSHARP_HTTP_PLUGIN: HttpLanguagePlugin = {
  name: 'csharp-http',
  language: CSharp,
  scan(tree) {
    const out: HttpDetection[] = [];
    for (const match of runCompiledPatterns(CSHARP_CLASS_PATTERNS, tree)) {
      const classNode = match.captures.class;
      if (!classNode) continue;
      const className = classNode.childForFieldName('name')?.text ?? '';
      const controllerName = controllerToken(className);
      const classPrefix = classRoutePrefix(readAttributes(classNode), controllerName);
      for (const methodNode of collectDirectMethods(classNode)) {
        out.push(...detectMethodRoutes(methodNode, classPrefix, controllerName));
      }
    }
    return out;
  },
};
