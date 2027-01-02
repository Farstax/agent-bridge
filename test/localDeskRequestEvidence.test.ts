import { describe, expect, it } from "vitest";
import { deskRequestEvidence } from "../src/desk/localRequestEvidence.js";
const session="workstream", operation="operation", target="1.2."+"a".repeat(64);
const result=(evidence:Record<string,unknown>,id=session)=>({workstream:{sessionId:id},requestEvidence:{requestId:operation,replyTargetId:target,...evidence}});
const project=(value:unknown)=>deskRequestEvidence(value,session,operation,target).admission;
describe("standalone exact Core admission evidence",()=>{
  it("accepts correlated queue or exact scoped Run, never a task outcome",()=>{
    expect(project(result({status:"queued",queueId:23}))).toBe("accepted");
    expect(project(result({status:"failed",runId:"run-1",runs:[{runId:"run-1",resultPreview:"private payload"}],objectiveDisposition:"unknown"}))).toBe("accepted");
    expect(deskRequestEvidence(result({status:"done",runId:"run-1",runs:[{runId:"run-1",error:"private payload"}]}),session,operation,target)).toEqual({operationId:operation,admission:"accepted"});
  });
  it.each([
    undefined, {}, result({status:"unavailable"}), result({status:"failed",reason:"run_authority_lost"}),
    result({status:"done"}), result({status:"running",runId:"run-1",runs:[{runId:"run-2"}]}),
    result({status:"failed",queueId:23}), result({status:"queued",queueId:0}), result({status:"queued",queueId:"23"}),
    result({status:"queued",queueId:23,requestId:"wrong"}), result({status:"queued",queueId:23},"wrong"),
    result({status:"queued",queueId:23,replyTargetId:undefined}), result({status:"queued",queueId:23,replyTargetId:"wrong"}),
    result({status:"steered",runId:"run-1",runs:[]}), result({status:"uncertain",queueId:23}),
  ])("keeps missing, malformed, mismatched or ambiguous readback unknown (%j)",value=>expect(project(value)).toBe("unknown"));
  it("requires exact absence for an unquoted Send",()=>{
    const unquoted=result({status:"queued",queueId:23,replyTargetId:undefined});
    expect(deskRequestEvidence(unquoted,session,operation).admission).toBe("accepted");
    expect(deskRequestEvidence(result({status:"queued",queueId:23}),session,operation).admission).toBe("unknown");
  });
});
