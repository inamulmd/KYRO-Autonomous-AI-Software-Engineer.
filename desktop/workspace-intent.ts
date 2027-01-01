// Shared by the VS Code sidebar and the engine. This can offer a picker,
// never a path, shell command, approval or file operation.
type Removal = "all" | "files" | "folders" | "tree";
export type Cleanup = {kind:Removal; build?:string};

export function requestText(text:string){
  return text.trim().replace(/^(?:(?:please|pls|plz|hey|hi|hello|bro|kyro|now|first)[\s,!:.]+|(?:can|could|would|will) you\s+|(?:i want you to|i need you to|help me|i want to|i need to)\s+)+/i,"");
}

// One omitted, inserted, swapped or mistyped letter in a command word.
// Only used with an explicit file, directory or project target.
function close(word:string,expected:string){
  if(word===expected)return true;
  if(Math.abs(word.length-expected.length)>1)return false;
  let i=0;
  while(i<word.length && word[i]===expected[i])i++;
  if(word.length!==expected.length)
    return word.length<expected.length ? word.slice(i)===expected.slice(i+1) : word.slice(i+1)===expected.slice(i);
  return word.slice(i+1)===expected.slice(i+1) ||
    word[i]===expected[i+1] && word[i+1]===expected[i] && word.slice(i+2)===expected.slice(i+2);
}

function targetOf(input:string):Removal|undefined{
  const text=requestText(input).toLowerCase().replace(/\s+/g," ").replace(/[.!? ]+$/,"");
  const match=/^([a-z]+)\s+(.+)$/.exec(text);
  if(!match)return;
  const verb=match[1]!;
  if(!/^(?:del|dlelte|deellte|deleate|delelte|clear|wipe|erase|trash|clean|empty|purge)$/.test(verb) &&
    !close(verb,"delete") && !close(verb,"remove"))return;
  const target=match[2]!.replace(/^out /,"").replace(/\bevery thing\b/g,"everything")
    .replace(/\bsub[ -]?(files?|folders?|director(?:y|ies)|dirs?)\b/g,"$1")
    .replace(/\b[a-z]{5,11}\b/g,w=>close(w,"project")?"project":close(w,"structure")?"structure":w)
    .replace(/\b(?:struct|strucutre|struture|structuer|strcuture)\b/g,"structure")
    .replace(/\b(?:fiels|flie|flies|fils)\b/g,"files").replace(/\b(?:fodler|foldre)s?\b/g,"folder");
  const object=target.replace(/^(?:(?:all|the|my|this|that|your|our|an?|existing|current|old|new|identified|remaining|whole|entire|full|selected|these|those|of|only|given|unused|generated|both|just|every|complete|present) )+/,"");
  if(/^(?:["'\x60]?[\w./\\-]+\.[\w-]+["'\x60]?)(?:\s|$)/.test(object))return "files";
  // UI and application behavior remain normal feature requests.
  if(/^(?:(?:delete|remove|files?|folders?|project|game|user|todo|task|account|login|data|test) )*(?:buttons?|features?|handlers?|callbacks?|functions?|endpoints?|methods?|options?|records?|todos?|items?|entries|entry|logic|lines?|links?|routes?|imports?|references?|actions?|icons?|commands?|menu|comments?|fields?|components?|styles?|support|validation|dependencies|tests?|users?)\b/.test(object) &&
    !/^(?:test (?:files?|suites?|folders?)|(?:files?|folders?) (?:and|with) )/.test(object))return;
  if(/^(?:project|workspace|repo|repository|codebase|structure|everything|all|contents?)\b/.test(object) ||
     /^(?:file|folder|directory) structure\b/.test(object) ||
     /\bfiles? and (?:the )?folders?\b/.test(object))return "all";
  if(/^(?:files?|(?:[\w.-]+ ){1,6}files?|test suites?)\b/.test(object) &&
    !/^(?:folders?|directories|directory|dirs?)\b/.test(object))return "files";
  if(/\b(?:folders?|director(?:y|ies)|dirs?)\b/.test(object)){
    if(/\b(?:with|including|and|containing)\b.*\b(?:files?|contents?|everything|data|inside)\b/.test(object) ||
      /^(?:folders?|director(?:y|ies)|dirs?)\b.*\b(?:contents?|inside it)\b/.test(object))return "tree";
    if(/\bfiles?\b/.test(object))return "files";
    return "folders";
  }
  if(/^(?:src|public|dist|build|node_modules|[\w.-]+[\\/][\w./\\-]*)(?:\s|$)/.test(object))return "tree";
}

const buildStart=/^(?:add|build|make|create|implement|change|replace|update|generate|write|develop|fix|rebuild|start)\b/i;
export function cleanupRequest(input:string):Cleanup|undefined{
  const text=requestText(input).replace(/\s+/g," ");
  if(/^(?:how|what|why|when|where|who|which|explain|describe|tell|show|check|review|discuss|should|do not|don't|never)\b/i.test(text))return;
  // Keep a build clause available for explicit review, without sending
  // the removal request to a provider or running either action automatically.
  for(const separator of text.matchAll(/(?:\s+(?:and(?: then)?|then|after that|&)\s+|(?:[,;]\s*|[.!]\s+)(?:and |then )?)/gi)){
    const left=text.slice(0,separator.index).trim();
    const right=requestText(text.slice(separator.index+separator[0].length));
    if(buildStart.test(right)){
      const kind=targetOf(left);
      if(kind)return {kind,build:right};
    }else if(buildStart.test(left)){
      const kind=targetOf(right);
      if(kind)return {kind,build:left};
    }
  }
  const kind=targetOf(text);
  return kind?{kind}:undefined;
}
