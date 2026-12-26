import fs from "node:fs";
import path from "node:path";
import {fileURLToPath} from "node:url";
import type {Fixture} from "./delegate.js";

export function prepare(parent:string) {
  const root=fs.mkdtempSync(path.join(parent,"shipping-"));
  for (const file of ["shipping.mjs","kyro.team.json"]) {
    fs.copyFileSync(fileURLToPath(new URL("../../examples/team-shipping/"+file,import.meta.url)),path.join(root,file));
  }
  return root;
}

export const correct=`export function shipping(subtotal, express) {
  if (subtotal < 0) return null;
  return (subtotal >= 5000 ? 0 : 500) + (express ? 250 : 0);
}
`;
export const drafts={
  clean:correct,
  threshold:correct.replace(">=",">"),
  surcharge:correct.replace("(subtotal >= 5000 ? 0 : 500)","subtotal >= 5000 ? 0 : 500"),
  visible:correct.replace("250","200"),
  invalid:correct.replace("if (subtotal < 0) return null;","if (subtotal < -1) return null;"),
};
export const boundary={
  summary:"Check the exact threshold with express delivery",
  probes:[{name:"express boundary",args:[5000,true],expected:250}],
};

// Deliberately deterministic. Neither the coder nor its revision knows the mode.
// The reviewer always contributes the same probe, including when it misses a bug.
export function replay(first:string):Fixture {
  return assignment=>assignment.role==="reviewer" ? boundary :
    {file:"shipping.mjs",source:assignment.revision ? correct : first};
}
