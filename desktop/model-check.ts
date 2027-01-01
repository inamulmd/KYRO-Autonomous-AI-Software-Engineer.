import {sourceIssue,contractIssue} from "../modes/spec/quality.js";
import {needsCompleteTools} from "../ai/compatibility.js";
import {generateText,generateObject,streamText,type ToolSet} from "ai";
import {z} from "zod";
import {resolveModel} from "../ai/client.js";
import {InvalidOutput} from "../ai/model-errors.js";
import type {RoutingSession} from "../ai/model-gateway.js";
import {compactPlan} from "../modes/spec/generate.js";
import {specificationSchema} from "../modes/spec/specification.js";

// This path cannot read project files, load chat context or execute tools.
// Only the selected model and key are bound to this temporary session.
export async function checkCompatibility(session:RoutingSession,signal:AbortSignal){
  const passed:string[]=[];
  let stage="Ask";
  try{
    await session.request({purpose:"inspect",plainText:true,signal},async attempt=>{
      const reply=await generateText({model:await resolveModel(attempt),maxRetries:0,
        prompt:"KYRO compatibility check. Reply with the word ready.",abortSignal:attempt.signal,
        maxOutputTokens:Math.min(attempt.model.maxOutput,1600)});
      attempt.usage(reply.usage);
      if(reply.finishReason==="length")throw new InvalidOutput("output-limit");
      if(reply.finishReason!=="stop" || !reply.text.trim())throw new InvalidOutput("incomplete");
    });
    passed.push(stage);
    stage="Plan";
    const fallback=await session.request({purpose:"plan",structured:true,repairPlan:true,signal},async attempt=>{
      const reply=await generateObject({model:await resolveModel(attempt),schema:compactPlan,maxRetries:0,
        system:"KYRO compatibility check. Produce a JSON plan with product, design, requirements, tasks and testFile."+
          (attempt.compactRetry?" The last reply was cut short. Return only the complete JSON in under 300 tokens.":""),
        prompt:"Plan a sum function with one requirement R1 and one task T1 in sum.cjs. Use dependencies [], requirements [\"R1\"] and sum.test.cjs as the test file.",
        abortSignal:attempt.signal,maxOutputTokens:attempt.model.maxOutput,
        experimental_repairText:async({text})=>/^\s*\x60{3}(?:json)?\s*(\{[\s\S]*\})\s*\x60{3}\s*$/i.exec(text)?.[1] ?? null});
      attempt.usage(reply.usage);
      if(!specificationSchema.safeParse({...reply.object,revision:1,parent:null,feedback:null,artifacts:false}).success)
        throw new InvalidOutput("plan-constraints");
      return attempt.promptSchema || attempt.model.provider==="ollama-cloud";
    });
    passed.push(fallback?"Plan (locally validated JSON)":"Plan");
    stage="Build proposal";
    await session.request({purpose:"code",signal},async attempt=>{
      // Same file shape and streaming mode as the agent, but no execute callback.
      const schema=z.strictObject({path:z.string().min(1),content:z.string()});
      const options={model:await resolveModel(attempt),maxRetries:0,
        prompt:"KYRO compatibility check. Call create_file once to propose sum.cjs. Export a named CommonJS function sum(a,b) that returns a+b. Supply the complete code. No prose.",
        tools:{create_file:{description:"Propose a new file for review",inputSchema:schema}} satisfies ToolSet,
        abortSignal:attempt.signal,maxOutputTokens:attempt.model.maxOutput};
      const reply=needsCompleteTools(attempt.model.provider,true) ? await generateText(options) :
        streamText({...options,onError:()=>{}});
      if("fullStream" in reply)for await(const part of reply.fullStream){
        if(part.type==="error")throw part.error;
        if(part.type==="abort")throw new InvalidOutput("incomplete");
      }
      attempt.usage(await reply.totalUsage);
      const reason=await reply.finishReason;
      if(reason!=="stop" && reason!=="tool-calls")throw new InvalidOutput("incomplete");
      const calls=await reply.toolCalls,call=calls[0];
      if(!call)throw new InvalidOutput("missing-tool");
      const proposal=schema.safeParse(call.input);
      if(calls.length!==1 || call.invalid || call.toolName!=="create_file" || !proposal.success ||
        proposal.data.path!=="sum.cjs")throw new InvalidOutput("invalid-tool");
      const {path,content}=proposal.data;
      if(sourceIssue(path,content) || contractIssue("sum.test.cjs",'const {sum}=require("./sum.cjs");',new Map([[path,content]])))
        throw new InvalidOutput("invalid-tool");
    });
    passed.push(stage);
    return {ok:true,message:passed.join(", ")+" passed. Sample code checked without writing or running it."};
  }catch{
    const failure=session.history.findLast(e=>e.event==="failure" || e.event==="selected" || e.event==="retry");
    const why=signal.aborted?"cancelled or timed out":failure?.event==="failure"?
      [failure.httpStatus && "HTTP "+failure.httpStatus,failure.providerCode && "provider "+failure.providerCode,
        failure.outputIssue || failure.requestIssue || failure.reason].filter(Boolean).join(" \u00b7 "):"unavailable or request limit reached";
    return {ok:false,message:(passed.length?passed.join(", ")+" passed. ":"")+stage+" failed ("+why+")."};
  }
}
