import {existsSync} from "node:fs";
import {createRequire, isBuiltin} from "node:module";
import path from "node:path";
import {redact} from "../../ai/providers.js";
import type {ShellResult} from "../agent/types.js";

// Check simple, literal imports without loading project code or installing packages.
export function testSetupIssue(root:string,file:string,source:string) {
  const issues=new Set<string>();
  const resolve=createRequire(path.resolve(root,file)).resolve;
  const imports=/^[ \t]*(?:import[ \t]+(?:[^'"\n;]+?\s+from\s*)?|(?:const|let|var)\s+[^=;\n]+\s*=\s*require\s*\(\s*|require\s*\(\s*)['"]((?:@[\w.-]+\/)?[\w-][\w.-]*)['"]/gm;
  for (const match of source.matchAll(imports)) {
    const name=match[1]!;
    if(isBuiltin(name))continue;
    if(name==="." || name==="..")continue;
    const message="Missing test dependency "+redact(name).slice(0,100)+". Use built-in Node modules or installed dependencies.";
    try {
      // Node may cache a successful resolution even after the package is removed.
      if(!existsSync(resolve(name)))issues.add(message);
    }
    catch (error) {
      // A package with only an import export may be unavailable to require.
      if((error as NodeJS.ErrnoException).code==="MODULE_NOT_FOUND")
        issues.add(message);
    }
  }
  if(/['"]node:test['"]/.test(source)){
    if(/^describe\s*\(/m.test(source) && /^\s+(?:it|test)\s*\(\s*["'`]R\d+ /m.test(source) &&
       !/^(?:it|test)\s*\(/m.test(source))
      issues.add("Use top-level requirement tests instead of nesting them inside describe().");
    for (const hook of ["beforeEach","afterEach","before","after"]) {
      if(new RegExp("^\\s*"+hook+"\\s*\\(","m").test(source) &&
        !new RegExp("\\b(?:function|const|let|var)\\s+"+hook+"\\b|(?:import|const|let|var)\\s*\\{[^}]*\\b"+hook+"\\b").test(source))
        issues.add("Import "+hook+" from node:test before using it.");
    }
  }
  return Array.from(issues).slice(0,4).join(" ") || undefined;
}

// Keep arbitrary stacks, paths, actual strings and command output out of prompts and history.
export function checkFailure(shell:ShellResult){
  const output=shell.stdout+"\n"+shell.stderr;
  const labels=shell.stdout.split(/\r?\n/).filter(s=>/^not ok \d+ - R\d+ /.test(s))
    .slice(0,8).map(s=>s.replace(/[^\w .,:'()-]/g," ").slice(0,110)).join(" | ");
  const missing=output.match(/Cannot find (?:module|package) ['"]((?:@[\w.-]+\/)?[\w-][\w.-]*)['"]/);
  const hook=output.match(/(?:ReferenceError: |error: ['"]?)(beforeEach|afterEach|before|after|describe|it|test) is not defined/);
  const property=output.match(/Cannot read properties of (undefined|null) \(reading ['"]([\w$]{1,40})['"]\)/);
  const method=output.match(/(?:error: ['"]?|TypeError: )([\w$.]{1,60}) is not a function/);
  const position=output.match(/^\s*location: .*?([\w.-]+\.test\.[cm]?js):(\d+):\d+/m);
  const line=position?" First failing test at "+position[1]+":"+position[2]+".":"";
  const timeout=shell.error?.includes("timed out")?"Node timed out. Check for open input, servers or timers.":"";
  let detail="";
  if(missing)detail="Missing dependency "+redact(missing[1]!).slice(0,100)+". Node could not load the test or its imports.";
  else if(hook)detail="Missing "+hook[1]+" import from node:test.";
  else if(/(?:document|window) is not defined/.test(output))detail="Browser globals are unavailable in Node. Set up a DOM or test exported logic.";
  else if(/ERR_MODULE_NOT_FOUND|MODULE_NOT_FOUND/.test(output))detail="Node could not resolve an import. Check relative paths and dependencies.";
  else if(/SyntaxError:|name: ['"]SyntaxError/.test(output))detail="Node reported a syntax error. Check the file and module type.";
  else if(property)detail="TypeError. Cannot read "+property[2]+" from "+property[1]+". Check exports and initialization.";
  else if(method)detail="TypeError. "+method[1]+" is not a function. Check its export and the call site.";
  else if(/ERR_ASSERTION/.test(output)){
    const scalar=(name:string)=>new RegExp("^\\s*"+name+": (-?\\d{1,12}(?:\\.\\d{1,8})?|true|false|null|undefined)\\s*$","m").exec(output)?.[1];
    const expected=scalar("expected"),actual=scalar("actual");
    detail="An assertion failed."+(expected && actual?" Expected "+expected+", received "+actual+".":"");
  }else if(/name: ['"](?:ReferenceError|TypeError)/.test(output))detail="A runtime error occurred. Check imported names and initialized values.";
  if(!detail && !labels && !timeout)return;
  return redact(["Acceptance failed.",detail+line,timeout,labels].filter(Boolean).join(" ")).slice(0,700);
}
