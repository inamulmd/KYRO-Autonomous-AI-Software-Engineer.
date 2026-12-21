import fs from "node:fs";
import path from "node:path";
import type {Browser,Page} from "playwright";
import {environment} from "../project/runtime.js";
import {cleanDisplay} from "../git/review.js";
import {preview,type Site} from "./site.js";

export const sizes=[
  {name:"desktop",width:1280,height:800},
  {name:"mobile",width:390,height:844},
] as const;

type Layout={width:number;overflow:number;target:string;fixedWidth:number;stylesheet:string};
export interface Observation {
  viewport:string;
  steps:number;
  issues:string[];
  elements:{selector:string;tag:string;width:number;height:number}[];
  layout:Layout|null;
  screenshots:string[];
}

// Identify a single element with a fixed rendered width extending beyond the viewport.
async function measure(page:Page):Promise<Layout> {
  return page.evaluate(()=>{
    const width=document.documentElement.clientWidth;
    const overflow=Math.max(0,document.documentElement.scrollWidth-width);
    let target="",fixedWidth=0,stylesheet="";
    if (overflow>1) {
      for (const node of document.querySelectorAll<HTMLElement>("[id]")) {
        const box=node.getBoundingClientRect();
        if (box.width>width && box.right+window.scrollX>width && /^[A-Za-z][\w-]*$/.test(node.id) &&
            getComputedStyle(node).boxSizing==="border-box") {
          target="#"+node.id;
          fixedWidth=box.width;
          const matching:string[]=[];
          for (const sheet of document.styleSheets) {
            if (!sheet.href || sheet.disabled || sheet.media.length && !matchMedia(sheet.media.mediaText).matches) continue;
            for (const rule of sheet.cssRules) {
              if (rule instanceof CSSStyleRule && rule.selectorText===target && rule.style.width===box.width+"px") {
                matching.push(new URL(sheet.href).pathname.slice(1));
              }
            }
          }
          if (matching.length===1 && !node.style.width) stylesheet=matching[0]!;
          break;
        }
      }
    }
    return {width,overflow,target,fixedWidth,stylesheet};
  });
}

async function runViewport(browser:Browser,server:Awaited<ReturnType<typeof preview>>,site:Site,
  size:typeof sizes[number],directory:string,signal:AbortSignal):Promise<Observation> {
  const report:Observation={viewport:size.name,steps:0,issues:[],elements:[],layout:null,screenshots:[]};
  const issue=(text:string)=>{
    const safe=cleanDisplay(text).replaceAll(server.origin,"<preview>").replaceAll(server.token,"[hidden]").slice(0,300);
    if (report.issues.length<20 && !report.issues.includes(safe)) report.issues.push(safe);
  };
  const context=await browser.newContext({viewport:{width:size.width,height:size.height},serviceWorkers:"block",
    acceptDownloads:false,permissions:[],reducedMotion:"reduce"});
  try {
    await context.route("**/*",async route=>{
      const request=route.request();
      if (new URL(request.url()).origin!==server.origin || request.method()!=="GET") {
        issue("Blocked external or non-GET request");
        return route.abort();
      }
      return route.continue({headers:{...request.headers(),"x-kyro-preview":server.token}});
    });
    await context.routeWebSocket("**/*",socket=>{issue("Blocked WebSocket");void socket.close();});
    const page=await context.newPage();
    context.on("page",p=>{issue("Unexpected popup");void p.close().catch(()=>{});});
    page.setDefaultTimeout(3000);
    page.setDefaultNavigationTimeout(8000);
    page.on("pageerror",e=>issue("Page error | "+e.message));
    page.on("console",message=>{if (message.type()==="error") issue("Console error | "+message.text());});
    page.on("requestfailed",req=>issue("Failed request | "+new URL(req.url()).pathname));
    page.on("response",response=>{
      if (response.status()>=400) issue("HTTP "+response.status()+" | "+new URL(response.url()).pathname);
    });
    const capture=async (stage:string)=>{
      const name=size.name+"-"+stage+".png";
      const png=await page.screenshot({animations:"disabled",timeout:5000,
        mask:[page.locator('input[type="password"],[data-kyro-private]')]});
      fs.writeFileSync(path.join(directory,name),png,{flag:"wx",mode:0o600});
      report.screenshots.push(name);
    };
    const layout=async()=>{
      const measured=await measure(page);
      if (!report.layout || measured.overflow>report.layout.overflow) report.layout=measured;
      if (measured.overflow>1) issue("Horizontal overflow | "+measured.overflow+"px");
    };
    try {
      for (const step of site.flow.steps) {
        signal.throwIfAborted();
        if (step.action==="goto") {
          await page.goto(server.origin+step.path,{waitUntil:"load"});
          await layout();
          if (!report.screenshots.length) await capture("start");
        } else {
          const handle=page.locator("css="+step.selector);
          await handle.waitFor({state:"visible"});
          if (step.action==="fill") {
            if (await handle.evaluate(node=>node.matches('input[type="password"],input[type="file"]'))) {
              throw new Error("Protected input");
            }
            await handle.fill(step.value);
          } else if (step.action==="click") await handle.click();
          else {
            if (step.action==="expect") {
              await handle.and(page.getByText(step.text,{exact:true})).waitFor({state:"visible"});
            }
            const tag=await handle.evaluate(node=>node.tagName.toLowerCase());
            const box=await handle.boundingBox();
            if (!box) throw new Error("Missing element geometry");
            report.elements.push({selector:step.selector,tag,width:Math.round(box.width),height:Math.round(box.height)});
          }
          await layout();
        }
        if (new URL(page.url()).origin!==server.origin) throw new Error("Unexpected navigation");
        report.steps++;
      }
      await page.waitForLoadState("networkidle",{timeout:4000});
    } catch {
      signal.throwIfAborted();
      const step=site.flow.steps[report.steps];
      issue(step ? "Step "+(report.steps+1)+" failed | "+step.action+" "+("selector" in step ? step.selector : step.path)
        : "Page did not settle");
    }
    await layout();
    await capture("end");
    return report;
  } finally { await context.close().catch(()=>{}); }
}

export async function inspectSite(site:Site,directory:string,signal:AbortSignal) {
  signal.throwIfAborted();
  const {chromium}=await import("playwright");
  const server=await preview(site);
  let browser:Browser|undefined;
  const close=()=>{void browser?.close().catch(()=>{});};
  signal.addEventListener("abort",close,{once:true});
  try {
    signal.throwIfAborted();
    browser=await chromium.launch({headless:true,chromiumSandbox:true,env:environment(),timeout:20_000});
    const reports:Observation[]=[];
    for (const size of sizes) {
      signal.throwIfAborted();
      reports.push(await runViewport(browser,server,site,size,directory,signal));
    }
    signal.throwIfAborted();
    fs.writeFileSync(path.join(directory,"report.json"),JSON.stringify(reports,null,2)+"\n",{flag:"wx",mode:0o600});
    return reports;
  } finally {
    signal.removeEventListener("abort",close);
    await browser?.close().catch(()=>{});
    await server.close();
  }
}

export function describe(reports:Observation[]) {
  return reports.map(r=>r.viewport+" | "+r.steps+" steps | "+(r.issues.join(", ") || "passed")).join("\n");
}
