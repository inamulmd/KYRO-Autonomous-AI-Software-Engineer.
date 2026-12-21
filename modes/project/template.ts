import fs from "node:fs";
import path from "node:path";
import { fileURLToPath } from "node:url";
import { redact } from "../../ai/providers.js";

export const repository = fileURLToPath(new URL("../../", import.meta.url));
export const stack = "node-ts";
export const nativeCompiler = "@typescript/typescript-" + process.platform + "-" + process.arch;

export interface ProjectRequest {
  stack: string;
  name: string;
  destination: string;
}

export function parseProject(input: string): ProjectRequest {
  const match = /^\/new(?:@\w+)?\s+(\S+)\s+(\S+)\s+([^\r\n]+)$/.exec(input.trim());
  if (!match) throw new Error("Usage: /new node-ts my-api ABSOLUTE_PATH");
  return {stack:match[1]!,name:match[2]!,destination:match[3]!};
}

const json = (value:unknown) => JSON.stringify(value,null,2)+"\n";

interface LockedPackage {
  version: string;
  resolved: string;
  integrity: string;
  optionalDependencies?: Record<string,string>;
}

// Reuse the integrity-pinned compiler and types already present in KYRO's lockfile.
// Keep all platform variants so the generated project remains portable.
function dependencies() {
  const lock = JSON.parse(fs.readFileSync(path.join(repository,"package-lock.json"),"utf8"));
  const packages: Record<string,LockedPackage> = {};
  function add(name:string) {
    const key = "node_modules/"+name;
    const entry: LockedPackage = lock.packages[key];
    if (!entry?.integrity?.startsWith("sha512-") ||
        !entry.resolved.startsWith("https://registry.npmjs.org/"+name+"/-/")) {
      throw new Error("Missing trusted lock entry for "+name);
    }
    packages[key] = entry;
    return entry;
  }
  const ts = add("typescript");
  const node = add("@types/node");
  add("undici-types");
  for (const name of Object.keys(ts.optionalDependencies ?? {})) {
    if (!name.startsWith("@typescript/typescript-")) throw new Error("Unexpected compiler dependency");
    add(name);
  }
  if (!packages["node_modules/"+nativeCompiler]) throw new Error("Unsupported TypeScript platform");
  return {packages,devDependencies:{"@types/node":node.version,typescript:ts.version}};
}

export function scaffold(request: ProjectRequest): Readonly<Record<string,string>> {
  if (request.stack !== stack) throw new Error("Supported stack: node-ts (Node.js + TypeScript)");
  const name = request.name;
  if (!/^[a-z][a-z0-9-]{0,62}$/.test(name) || redact(name)!==name) {
    throw new Error("Use a lowercase project name starting with a letter, with digits or hyphens.");
  }
  const {packages,devDependencies} = dependencies();
  const metadata = {name, version:"1.0.0", devDependencies, engines:{node:">=22.14.0"}};
  const source = `import { createServer } from "node:http";

const name = ${JSON.stringify(name)};
const server = createServer((request, response) => {
  const route = request.url?.split("?")[0];
  let status = 200;
  let body: object;
  if (request.method !== "GET") {
    status = 405;
    response.setHeader("Allow", "GET");
    body = { error: "Method not allowed" };
  } else if (route === "/health") {
    body = { name, status: "ok" };
  } else if (route === "/") {
    body = { name, message: "Hello from " + name };
  } else {
    status = 404;
    body = { error: "Not found" };
  }
  response.writeHead(status, { "Content-Type": "application/json; charset=utf-8" });
  response.end(JSON.stringify(body));
});

const port = Number(process.env.PORT ?? 3000);
if (!Number.isInteger(port) || port < 0 || port > 65535) throw new Error("Invalid PORT");
server.listen(port, "127.0.0.1", () => {
  const address = server.address();
  if (!address || typeof address === "string") throw new Error("Expected an HTTP port");
  console.log("Listening on http://127.0.0.1:" + address.port);
  process.send?.({ port: address.port });
});

function stop() {
  server.close();
  server.closeAllConnections();
}
process.once("SIGINT", stop);
process.once("SIGTERM", stop);
if (process.send) process.once("disconnect", stop);
`;
  return Object.freeze({
    "package.json":json({...metadata, private:true, type:"module", scripts:{
      build:"tsc -p tsconfig.json", start:"node dist/server.js",
      dev:"node --watch --experimental-strip-types src/server.ts",
    }}),
    "package-lock.json":json({name,version:metadata.version,lockfileVersion:3,requires:true,
      packages:{"":metadata,...packages}}),
    "tsconfig.json":json({compilerOptions:{
      target:"ES2022", module:"NodeNext", rootDir:"src", outDir:"dist", types:["node"],
      strict:true, noEmitOnError:true, skipLibCheck:true,
    }, include:["src/**/*.ts"]}),
    "src/server.ts":source,
    ".gitignore":"node_modules/\ndist/\n.env*\n",
    "README.md":"# "+name+"\n\nA local Node.js and TypeScript JSON API. Requires Node 22.14 or later.\n\n"+
      "Run `npm ci --ignore-scripts`, then `npm run build` and `npm start`. For development, use `npm run dev`.\n\n"+
      "Open http://127.0.0.1:3000/health to check the service. Set PORT to change the port. Press Ctrl+C to stop.\n",
  });
}
