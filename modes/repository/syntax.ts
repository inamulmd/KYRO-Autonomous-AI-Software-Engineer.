import { createScanner, SyntaxKind as K } from "typescript/unstable/ast";
import path from "node:path";

export interface Declaration {
  name: string;
  kind: string;
  line: number;
}

export interface Syntax {
  declarations: Declaration[];
  references: Map<string,number[]>;
  imports: string[];
}

const regexPrefix = new Set([K.Unknown,K.OpenParenToken,K.OpenBraceToken,K.OpenBracketToken,
  K.EqualsToken,K.EqualsGreaterThanToken,K.ReturnKeyword,K.ColonToken,K.CommaToken,
  K.BarBarToken,K.AmpersandAmpersandToken,K.ExclamationToken,K.SemicolonToken]);

const declarations = new Map<K,string>([
  [K.ClassKeyword,"class"], [K.FunctionKeyword,"function"], [K.InterfaceKeyword,"interface"],
  [K.TypeKeyword,"type"], [K.EnumKeyword,"enum"], [K.ConstKeyword,"const"],
  [K.LetKeyword,"let"], [K.VarKeyword,"var"], [K.NamespaceKeyword,"namespace"],
]);

// Keep the TS 7 scanner behind one adapter. Positions are UTF-16 offsets into the input.
export function scan(text:string):Syntax {
  const lexer = createScanner(true,undefined,text);
  const result:Syntax = {declarations:[],references:new Map(),imports:[]};
  const templates:number[] = [];
  let position = 0, line = 1, depth = 0;
  let previous:K = K.Unknown, prior:K = K.Unknown, previousText = "";
  let offset=-1;
  for (;;) {
    let token = lexer.scan();
    if (token===K.EndOfFile) break;
    // The TS scanner can leave the position unchanged for a standalone '#'.
    // Skip the invalid character rather than looping on malformed input.
    if (lexer.getTokenEnd()<=offset) {
      if (offset>=text.length) break;
      lexer.resetTokenState(++offset);
      previous=K.Unknown;
      continue;
    }
    if (token===K.SlashToken && regexPrefix.has(previous)) token=lexer.reScanSlashToken();
    offset=lexer.getTokenEnd();
    if (token===K.TemplateHead) templates.push(depth);
    if (token===K.OpenBraceToken) depth++;
    if (token===K.CloseBraceToken) {
      if (templates.at(-1)===depth) {
        token=lexer.reScanTemplateToken(false);
        if (token===K.TemplateTail) templates.pop();
      } else depth--;
    }
    while (position<lexer.getTokenStart()) if (text.charCodeAt(position++)===10) line++;
    const word = lexer.getTokenText();
    if (token===K.StringLiteral && (previous===K.FromKeyword || previous===K.ImportKeyword ||
        (previous===K.OpenParenToken && (prior===K.ImportKeyword || previousText==="require(")))) {
      result.imports.push(lexer.getTokenValue());
    }
    if (lexer.isIdentifier() && word.length<=128) {
      const kind = declarations.get(previous) ?? (previous===K.AsteriskToken && prior===K.FunctionKeyword ? "function" : undefined);
      if (kind && !(previous===K.TypeKeyword && [K.ImportKeyword,K.OpenBraceToken,K.CommaToken].includes(prior))) {
        result.declarations.push({name:word,kind,line});
      } else {
        const lines=result.references.get(word) ?? [];
        if (lines.at(-1)!==line) lines.push(line);
        result.references.set(word,lines);
      }
    }
    previousText = word==="(" && previousText==="require" ? "require(" : word;
    prior=previous;
    previous=token;
  }
  return result;
}

export function resolveImport(file:string,specifier:string,known:ReadonlySet<string>) {
  if (!specifier.startsWith(".")) return;
  const base=path.posix.normalize(path.posix.join(path.posix.dirname(file),specifier));
  if (base===".." || base.startsWith("../")) return;
  const source = base.replace(/\.[cm]?jsx?$/i,"");
  for (const key of new Set([base,source,source.replace(/^dist\//,"src/")])) {
    if (known.has(key)) return key;
    for (const ext of ["ts","tsx","js","jsx","mts","cts","mjs","cjs","json"]) {
      for (const candidate of [key+"."+ext,key+"/index."+ext]) if (known.has(candidate)) return candidate;
    }
  }
}
