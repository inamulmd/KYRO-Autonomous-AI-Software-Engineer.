import {parse,type Program,type Expression} from "acorn";
import path from "node:path";
import {redact} from "../../ai/providers.js";
import {assertReviewable} from "../git/review.js";
import type {ToolExecutor} from "../agent/tool-executor.js";

function program(file:string,text:string):Program {
  const options={ecmaVersion:"latest",allowHashBang:true} as const;
  if(!file.endsWith(".mjs")){
    try{return parse(text,{...options,sourceType:"script",allowReturnOutsideFunction:true});}
    catch(error){if(file.endsWith(".cjs"))throw error;}
  }
  return parse(text,{...options,sourceType:"module"});
}

// Parse proposals as data. Do not import, evaluate or run generated code.
export function sourceIssue(file:string,text:string){
  if(!/\.(?:[cm]?js|json)$/i.test(file))return;
  if(!text.trim())return "Empty source in "+file+". Supply the complete implementation.";
  try{
    if(file.endsWith(".json"))JSON.parse(text);
    else program(file,text);
  }catch(error){
    const line=(error as {loc?:{line?:number}}).loc?.line;
    return "Syntax error in "+file+(line?" at line "+line:"")+". Check the file format and module syntax.";
  }
}

export function reviewedSources(executor:ToolExecutor,files:string[]){
  const sources=new Map<string,string>();
  for(const file of files){
    const text=executor.getEffectiveText(file);
    if(text===undefined)throw Error("Missing reviewed file "+file);
    assertReviewable(file,text);
    if(redact(text)!==text)throw Error("Sensitive file blocked.");
    sources.set(file,text);
  }
  return sources;
}

// Include both the declarations and exports when a file is larger than the prompt budget.
export function excerpts(sources:Map<string,string>,budget=7200){
  const entries=[];
  for(const [file,text] of sources){
    if(budget<300)break;
    const size=Math.min(budget,5000);
    const part=text.length<=size?text:text.slice(0,size*0.6)+"\n[Middle omitted. Use read_file for details.]\n"+text.slice(-size*0.4);
    entries.push({file,source:part});
    budget-=part.length;
  }
  return JSON.stringify(entries);
}

function localFile(file:string,ref:string,sources:Map<string,string>){
  if(!ref.startsWith("."))return;
  const rel=path.posix.join(path.posix.dirname(file),ref);
  return [rel,rel+".js",rel+"/index.js"].find(p=>sources.has(p));
}

// Only diagnose named/default imports when the source has a closed set of
// ESM exports. CommonJS, destructuring and wildcard re-exports need Node.
function esmExports(file:string,text:string){
  if(!/\.m?js$/.test(file))return;
  let tree:Program;
  try{tree=program(file,text);}catch{return;}
  const names=new Set<string>();
  for(const node of tree.body){
    if(node.type==="ExportAllDeclaration")return;
    if(node.type==="ExportDefaultDeclaration")names.add("default");
    if(node.type!=="ExportNamedDeclaration")continue;
    for(const spec of node.specifiers){
      const name=spec.exported;
      names.add(name.type==="Identifier"?name.name:String(name.value));
    }
    const declaration=node.declaration;
    if(declaration?.type==="VariableDeclaration"){
      for(const d of declaration.declarations){
        if(d.id.type!=="Identifier")return;
        names.add(d.id.name);
      }
    }else if(declaration?.id)names.add(declaration.id.name);
  }
  if(names.size || file.endsWith(".mjs"))return names;
}

export function importIssue(file:string,text:string,sources:ReadonlyMap<string,string>){
  if(!sources.size || !/\.m?js$/.test(file))return;
  let tree:Program;
  try{tree=program(file,text);}catch{return;}
  for(const statement of tree.body){
    if(statement.type!=="ImportDeclaration")continue;
    const ref=statement.source.value;
    if(typeof ref!=="string" || !ref.startsWith("."))continue;
    const target=path.posix.join(path.posix.dirname(file),ref);
    const source=sources.get(target);
    if(source===undefined)continue;
    const names=esmExports(target,source);
    if(!names)continue;
    for(const spec of statement.specifiers){
      if(spec.type==="ImportNamespaceSpecifier")continue;
      const name=spec.type==="ImportDefaultSpecifier"?"default":
        spec.imported.type==="Identifier"?spec.imported.name:undefined;
      if(name && !names.has(name)){
        return file+" imports "+name.slice(0,80)+" from "+target+
          " but the module does not export that name. Match the existing exports in "+target+".";
      }
    }
  }
}

function required(expr:Expression|null|undefined){
  if(expr?.type!=="CallExpression" || expr.callee.type!=="Identifier" || expr.callee.name!=="require")return;
  const first=expr.arguments[0];
  return first?.type==="Literal" && typeof first.value==="string"?first.value:undefined;
}

// Flag only clear incompatibilities. Dynamic exports and indirect imports
// are left for actual execution instead of guessing their shape.
export function contractIssue(file:string,text:string,sources:Map<string,string>){
  let tree:Program;
  try{tree=program(file,text);}catch{return sourceIssue(file,text);}
  const aliases=new Map<string,string>();
  const imports=new Map<string,Set<string>>();
  const members=new Map<string,Set<string>>();
  for(const statement of tree.body){
    if(statement.type==="ImportDeclaration" && typeof statement.source.value==="string"){
      const target=localFile(file,statement.source.value,sources);
      if(target && statement.specifiers.length){
        imports.set(target,new Set(statement.specifiers.map(s=>s.local.name)));
        for(const entry of statement.specifiers){
          if(entry.type==="ImportSpecifier" && entry.imported.type==="Identifier"){
            const names=members.get(target) ?? new Set<string>();
            names.add(entry.imported.name);
            members.set(target,names);
          }
        }
      }
    }
    if(statement.type!=="VariableDeclaration")continue;
    for(const {id,init} of statement.declarations){
      const ref=required(init);
      const target=ref?localFile(file,ref,sources):init?.type==="Identifier"?aliases.get(init.name):undefined;
      if(!target)continue;
      const names=imports.get(target) ?? new Set<string>();
      if(id.type==="Identifier"){aliases.set(id.name,target);names.add(id.name);}
      if(id.type==="ObjectPattern")for(const p of id.properties){
        if(p.type==="Property" && p.key.type==="Identifier" && !p.computed){
          names.add(p.key.name);
          const props=members.get(target) ?? new Set<string>();
          props.add(p.key.name);
          members.set(target,props);
        }
      }
      imports.set(target,names);
    }
  }
  for(const [target,names] of imports){
    if(!/\.[cm]?js$/.test(target))continue;
    const source=sources.get(target)!;
    const exported=/\b(?:exports|export|module\s*\[\s*['"]exports)/.test(source);
    const interactive=/\bcreateInterface\s*\(|\bprocess\.stdin\b/.test(source) &&
      !/require\.main\s*===?\s*module|module\s*===?\s*require\.main|import\.meta\.main|import\.meta\.url/.test(source);
    if(!exported){
      const symbols=Array.from(names).slice(0,6).join(", ").slice(0,140);
      return "Tests import "+symbols+" from "+target+" but it has no visible exports."+
        (interactive?" Importing this CLI may wait for input.":"")+
        " Test the actual CLI with bounded input and a timeout, or use an exported interface.";
    }
    let implementation:Program;
    try{implementation=program(target,source);}catch{continue;}
    if(interactive && implementation.body.some(statement=>statement.type==="VariableDeclaration" &&
        statement.declarations.some(d=>d.init?.type==="CallExpression" &&
          /\bcreateInterface\s*\(/.test(source.slice(d.init.start,d.init.end)))))
      return "Importing "+target+" opens interactive input. Test the CLI in a child process with a timeout, or import a separate logic module.";
    // A single literal module.exports assignment gives a closed list of names.
    // Computed properties, spread, additional assignments and re-exports are ambiguous.
    const uses=source.match(/\bexports\b/g);
    if(uses?.length!==1 || !members.has(target))continue;
    for(const node of implementation.body){
      if(node.type!=="ExpressionStatement" || node.expression.type!=="AssignmentExpression")continue;
      const {left,right}=node.expression;
      if(source.slice(left.start,left.end)!=="module.exports" || right.type!=="ObjectExpression")continue;
      const keys=right.properties.map(p=>p.type==="Property" && !p.computed && p.key.type==="Identifier"?p.key.name:null);
      if(keys.includes(null))continue;
      const missing=[...members.get(target)!].filter(name=>!keys.includes(name));
      if(missing.length)return "Tests import missing exports from "+target+": "+missing.slice(0,5).join(", ").slice(0,120)+". Check the implementation's public API.";
    }
  }
}

// Reject obvious false positives while leaving dynamic test registration to the TAP verifier.
export function testQualityIssue(file:string,text:string,requirements:readonly {id:string}[],sources:Map<string,string>){
  const issue=sourceIssue(file,text) ?? importIssue(file,text,sources) ?? contractIssue(file,text,sources);
  if(issue)return issue;
  if(!/['"]node:test['"]/.test(text))return;
  if(/\b(?:test|it)\s*\.\s*(?:skip|todo|only)\s*\(/.test(text))
    return "Do not skip, defer or limit acceptance tests.";
  if(/\b(?:test|it)\s*\(\s*['"][^'"\n]+['"]\s*,\s*(?:async\s*)?\(\s*\)\s*=>\s*\{?\s*assert(?:\.ok)?\(\s*true\s*\)\s*;?\s*\}?\s*\)/.test(text))
    return "A constant true assertion cannot verify behavior. Call the real implementation and assert the result.";
  const names=[...text.matchAll(/\b(?:test|it)\s*\(\s*['"]([^'"\n]+)['"]/g)].map(m=>m[1]!);
  if(names.length && !/\b(?:test|it)\s*\(\s*[^'"\s]/.test(text)){
    const missing=requirements.filter(r=>!names.some(n=>n.startsWith(r.id+" ")));
    if(missing.length)return "Missing labeled tests for "+missing.map(r=>r.id).join(", ")+".";
  }
  if(/\b(?:test|it)\s*\(\s*['"][^'"\n]+['"]\s*,\s*(?:async\s*)?\(\s*\)\s*=>\s*\{\s*\}/.test(text))
    return "An empty test cannot verify a requirement. Exercise the implementation and assert its result.";
}
