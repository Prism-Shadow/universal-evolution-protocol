import test from "node:test";
import assert from "node:assert/strict";
import { sanitizeEvidence, trainingEvidence } from "../../examples/external-evaluator/training-evidence.mjs";

const call = (tool_call_id, cmd) => ({tool_call_id, function_name:"exec_command", arguments:{cmd}});
const agent = (message, fields = {}) => ({source:"agent", message, ...fields});
const extract = (...steps) => trainingEvidence({task:"Build a chart.", trajectory:{steps}});

test("summarizes paired Harbor ATIF calls and final public text without copying raw records", () => {
  const evidence = extract(
    {source:"user", message:"CANARY task wrapper"},
    agent("CANARY plan", {tool_calls:[call("a", "cat /root/CANARY/SKILL.md"),
      call("b", "python3 -c 'load_workbook(\"CANARY.xlsx\")'")],
    observation:{results:[
      {source_call_id:"b",content:[{type:"text", text:"FileNotFoundError: CANARY.xlsx"}]},
      {source_call_id:"a",content:"Process exited with code 0\nOutput:\nCANARY"}
    ]}, extra:{tool_call_details:{b:{metadata:{exit_code:1}, raw_arguments:"CANARY"}}}}),
    agent("CANARY", {is_copied_context:true,tool_calls:[call("c","cat ignored.txt")]}),
    agent([{type:"image", source:{path:"CANARY"}}, {type:"text",text:"Submitted the chart."}],
      {reasoning_content:"CANARY",extra:{phase:"final_answer",log:"CANARY"}})
  );
  assert.deepEqual(evidence, {
    task:"Build a chart.", final_answer:"Submitted the chart.", timed_out:false,
    events:[
      {tool:"shell",action:"read_skill",status:"ok",request_summary:"md",result_summary:"exit=0"},
      {tool:"python",action:"read_input",status:"error",request_summary:"xlsx",result_summary:"exit=1 missing_file"},
    ],
  });
  assert.deepEqual(sanitizeEvidence(evidence), evidence);
});

test("does not fall back to internal, unfinished or copied messages", () => {
  for (const last of [
    agent("plan", {tool_calls:[call("a","check")]}),
    agent("plan", {extra:{phase:"commentary"}}),
    agent("plan", {phase:"final_answer",channel:"analysis"}),
    agent("plan", {extra:{visibility:"internal"}}),
    agent("plan", {is_copied_context:true}),
    agent("plan", {llm_call_count:0}),
    {source:"system",message:"plan"},
  ]) assert.equal(extract(agent("plan"),last).final_answer, "");
  assert.deepEqual(trainingEvidence({timed_out:true,trajectory:{steps:[agent("plan")]}}),
    {task:"", events:[], final_answer:"", timed_out:true});
  assert.equal(sanitizeEvidence({raw:"CANARY"}), undefined);
});

test("rejects arbitrary detail strings and suppresses private text from both prose fields", () => {
  const evidence = sanitizeEvidence({
    task:"Convert /home/CANARY/x.xlsx and C:\\Users\\CANARY\\a.csv.", final_answer:"See https://CANARY.example/data",
    reasoning_content:"CANARY", verifier:"CANARY", timed_out:"CANARY", events:[
      {action:"tool",status:"ok",tool:"CANARY",request_summary:"CANARY",result_summary:"exit=0 CANARY",cmd:"CANARY"},
      {action:"CANARY",status:"ok"}, {action:"read_input",status:"CANARY"},
    ],
  });
  assert.doesNotMatch(JSON.stringify(evidence), /CANARY/);
  assert.deepEqual(evidence.events, [{action:"tool",status:"ok",tool:"other",request_summary:"unknown",result_summary:"unknown"}]);
  for (const s of [
    "reference_answer=CANARY", "Authorization: Bearer CANARY", "hidden rubric\nCANARY", "密钥是 CANARY",
    "rsi_con_CANARY", "CANARY@example.org", "<think>CANARY</think>", "-----BEGIN PRIVATE KEY-----\nCANARY",
    "api_key: CANARY", "base64:" + "CANARY".repeat(30), "tool_output: CANARY", "Developer instructions: CANARY",
    "Process exited with code 0\nOutput: CANARY", "analysis: CANARY", "AWS_SECRET_ACCESS_KEY=CANARY",
  ]) assert.doesNotMatch(JSON.stringify(sanitizeEvidence({task:s,final_answer:s})), /CANARY/);
});

test("bounds evidence and retains early failures and trailing checks across repeated projections", () => {
  const evidence = sanitizeEvidence({
    task:"T ".repeat(4000),final_answer:"F ".repeat(4000),
    events:Array.from({length:120},(_,i) => ({
      action:i === 119 ? "check_output" : "tool", status:i === 1 ? "timeout" : "ok",
    })),
  });
  assert.equal(evidence.truncated,true);
  assert.ok(evidence.task.length <= 4096 && evidence.final_answer.length <= 2048);
  assert.ok(evidence.events.length <= 64 && evidence.events.some(e => e.status === "timeout"));
  assert.equal(evidence.events.at(-1).action,"check_output");
  assert.deepEqual(sanitizeEvidence(evidence), evidence);
});
