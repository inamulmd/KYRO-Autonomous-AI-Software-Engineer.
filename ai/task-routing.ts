import type {DatabaseSync} from "node:sqlite";
import type {Model, Profile} from "./model-pool.js";
import type {Request} from "./model-gateway.js";

export type Policy = {name:string; models:{id:string;provider:string}[]; paid:boolean};
export type Spending = {
  confirm:(description:string)=>Promise<boolean>;
  ledger:DailySpend;
};

export function usd(micros:number) { return "USD "+(micros/1_000_000).toFixed(6); }
export function limitMicros(usd:number) { return Math.floor(usd*1_000_000); }
export function estimate(m:Model,input:number,output:number) {
  return Math.ceil((input*m.inputCost! + output*m.outputCost!)*1_000_000);
}
export function reservation(m:Model) {
  // Upper bound over the declared context even when input costs more than output.
  return Math.max(estimate(m,m.context,0),estimate(m,m.context-m.maxOutput,m.maxOutput));
}

// One atomic debit across all CLI processes sharing this task database.
// Missing usage, interrupted processes and timed out attempts retain the reservation.
export class DailySpend {
  constructor(private readonly db:DatabaseSync) {
    db.exec("CREATE TABLE IF NOT EXISTS inference_spend(day TEXT PRIMARY KEY, micros INTEGER NOT NULL CHECK(micros>=0)) STRICT");
  }
  reserve(day:string,amount:number,limit:number) {
    if (!Number.isSafeInteger(amount) || amount<=0 || amount>limit ||
        !this.db.prepare(`INSERT INTO inference_spend(day,micros) VALUES(?,?)
          ON CONFLICT(day) DO UPDATE SET micros=micros+excluded.micros
          WHERE micros+excluded.micros<=?`).run(day,amount,limit).changes) {
      throw new Error("Daily model cost budget exhausted");
    }
  }
  adjust(day:string,delta:number) {
    if (!this.db.prepare("UPDATE inference_spend SET micros=micros+? WHERE day=?").run(delta,day).changes)
      throw new Error("Missing inference reservation");
  }
  total(day:string) {
    return Number(this.db.prepare("SELECT micros FROM inference_spend WHERE day=?").get(day)?.micros ?? 0);
  }
}

export function complexity(req:Request,profile?:Profile) {
  if (profile && profile.complexity!=="auto") return profile.complexity;
  const size=req.preferredContext ?? req.minimumContext ?? 0;
  if (size>=16384 || ["plan","debug","review"].includes(req.purpose)) return "complex";
  if (size<=8192 && ["chat","inspect","docs"].includes(req.purpose)) return "simple";
  return "standard";
}

export function adaptiveScore(m:Model,req:Request,profile:Profile|undefined,
  reliability:number,latency:number,costFraction:number) {
  const level=complexity(req,profile);
  const quality=m.quality+(m.reasoning && level==="complex" ? 0.5 : 0);
  const fit=(req.preferredContext ?? 0)<=m.context-m.maxOutput ? 0 : 3;
  const speed=Math.min(latency/10000,1);
  return fit + (level==="simple" ? 2 : 0.5)*speed + costFraction
    - reliability*2 - (level==="complex" ? 2 : 0.5)*quality - Number(m.tasks.includes(req.purpose));
}
