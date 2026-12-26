import fs from "node:fs";
import path from "node:path";
import {tmpdir} from "node:os";
import {ModelGateway,RoutingSession} from "../../ai/model-gateway.js";
import {defaultPool} from "../../ai/model-pool.js";
import {TaskStore} from "../task-store.js";
import {runTeam} from "./coordinator.js";
import {correct,drafts,prepare,replay} from "./fixtures.js";

const base=fs.mkdtempSync(path.join(tmpdir(),"kyro-team-benchmark-"));
const store=new TaskStore(path.join(base,"state"));
type Measurement=Omit<Awaited<ReturnType<typeof runTeam>>,"id"> & {scenario:string};
const results:Measurement[]=[];
try {
  let pair=0;
  for (const [scenario,first] of Object.entries(drafts)) {
    for (const solo of pair++%2===0 ? [true,false] : [false,true]) {
      const root=prepare(base);
      const file=path.join(root,"shipping.mjs");
      const original=fs.readFileSync(file,"utf8");
      const result=await runTeam(root,{
        store,owner:"benchmark",signal:AbortSignal.timeout(30000),solo,fixture:replay(first),
        routing:new RoutingSession(new ModelGateway(defaultPool)),
        approve:async()=>true,
      });
      const {id,...metrics}=result;
      if (store.inspect("benchmark",id).status!==(metrics.completed ? "completed" : "failed")) {
        throw new Error("Task record disagrees with measured outcome");
      }
      if (fs.readFileSync(file,"utf8")!==(metrics.completed ? correct : original)) {
        throw new Error("Unexpected file contents after "+scenario);
      }
      results.push({scenario,...metrics});
    }
  }
  const summary=["solo","team"].map(mode=>{
    const group=results.filter(r=>r.mode===mode);
    const sum=(select:(r:Measurement)=>number)=>group.reduce((total,r)=>total+select(r),0);
    return {mode,runs:group.length,passed:sum(r=>r.passed),total:sum(r=>r.total),
      completed:sum(r=>Number(r.completed)),failurePercent:100*sum(r=>Number(!r.completed))/group.length,
      meanMs:sum(r=>r.elapsedMs)/group.length,estimatedCostUsd:sum(r=>r.costMicros)/1e6,
      delegations:sum(r=>r.roles.coder.calls+r.roles.reviewer.calls),approvals:sum(r=>r.approvals),
      revisions:sum(r=>Number(r.roles.coder.calls===2))};
  });
  console.log(JSON.stringify({kind:"deterministic fixtures, real Node execution",node:process.version,platform:process.platform,summary,results},null,2));
} finally {
  store.close();
  fs.rmSync(base,{recursive:true,force:true});
}
