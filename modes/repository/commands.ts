import path from "node:path";
import { redact } from "../../ai/providers.js";
import { RepositoryIndex } from "./index.js";
import { architecture, retrieve } from "./retrieve.js";

export class RepositorySession {
  private index?: RepositoryIndex;

  inspect(root:string,request:string) {
    if (!path.isAbsolute(root) || path.parse(root).root===path.resolve(root)) throw new Error("Choose an absolute project directory");
    const query=request.trim();
    if (query.length>2000 || redact(query)!==query) throw new Error("Use a short request without credentials");
    if (this.index?.root!==path.resolve(root)) this.index=new RepositoryIndex(root);
    const index=this.index;
    const stats=index.refresh();
    const header=index.size+" indexed | "+stats.reused+" reused | "+stats.removed+" removed"+
      (stats.truncated ? " | partial index" : "");
    let body:string;
    if (!query || query==="map") body=architecture(index);
    else if (query.startsWith("search ")) {
      body=index.search(query.slice(7)).map(hit=>hit.file+":"+hit.line+" "+hit.text).join("\n");
    } else if (query.startsWith("refs ")) {
      body=index.references(query.slice(5).trim()).map(hit=>hit.file+":"+hit.line+" "+hit.kind).join("\n");
    } else {
      const result=retrieve(index,query);
      body=result.bytes+" / "+result.budget+" context bytes\n"+
        result.sections.map(s=>s.kind+" "+s.path+":"+s.line+"\n"+s.text).join("\n\n");
      if (!result.sections.length) body="No matching files.";
    }
    return redact(header+"\n"+(body || "No matches.")).replace(/[\x00-\x08\x0b-\x1f\x7f]/g," ").slice(0,10000);
  }
}
