import fs from "node:fs";
import path from "node:path";
import {tmpdir} from "node:os";
import {fileURLToPath} from "node:url";

// Seed a new, disposable workspace. The example in the repository stays responsive.
export function createBrowserDemo(parent=tmpdir()) {
  const source=fileURLToPath(new URL("../../examples/bouquet/",import.meta.url));
  const root=fs.mkdtempSync(path.join(parent,"kyro-bouquet-"));
  for (const name of ["index.html","style.css","order.js","kyro.browser.json"]) {
    const text=fs.readFileSync(path.join(source,name),"utf8");
    const copy=name==="style.css" ? text.replace("width: min(100%, 640px);","width: 640px;") : text;
    fs.writeFileSync(path.join(root,name),copy,{flag:"wx"});
  }
  return root;
}
