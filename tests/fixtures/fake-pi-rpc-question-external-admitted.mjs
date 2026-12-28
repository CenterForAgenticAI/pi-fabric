#!/usr/bin/env node
// RPC fake pi for external-record child questions behind Fabric's model
// admission (a resident host always resolves a model). After the prompt it
// opens a structured external-record ask (FAKE_PI_EXTERNAL_ID, default
// "dec_ext_001") on the Fabric child-question status key. A steer message
// WITHDRAW withdraws it, FINISH ends the run with a final answer. It never
// sees an extension_ui_response for the external ask.
import readline from "node:readline";

const send = (event) => process.stdout.write(JSON.stringify(event) + "\n");
const externalId = process.env.FAKE_PI_EXTERNAL_ID ?? "dec_ext_001";
const STATUS_KEY = "__pi_fabric_child_question__";
const status = (id, payload) => send({
  type: "extension_ui_request",
  id,
  method: "setStatus",
  statusKey: STATUS_KEY,
  statusText: JSON.stringify(payload),
});

let model;
let thinkingLevel = "medium";
let prompted = false;
const input = readline.createInterface({ input: process.stdin, crlfDelay: Infinity });
input.on("line", (line) => {
  if (!line.trim()) return;
  let command;
  try {
    command = JSON.parse(line);
  } catch {
    return;
  }
  const reply = (data) => send({ type: "response", id: command.id, command: command.type, success: true, data });
  if (command.type === "get_state") {
    reply({ ...(model ? { model } : {}), thinkingLevel, isStreaming: false });
  } else if (command.type === "set_model") {
    model = { provider: command.provider, id: command.modelId };
    reply(model);
  } else if (command.type === "set_thinking_level") {
    thinkingLevel = command.level;
    reply();
  } else if (command.type === "prompt" && !prompted) {
    prompted = true;
    send({ type: "response", command: "prompt", success: true });
    send({ type: "agent_start" });
    status("status-open-1", {
      v: 1,
      action: "open",
      requestId: "ext-1",
      title: "Pick\u001b[31m DB\nnow",
      externalRecord: { system: "pi-decision", id: externalId },
      hold: true,
    });
  } else if (command.type === "steer" && command.message === "WITHDRAW") {
    status("status-withdraw-1", { v: 1, action: "withdraw", requestId: "ext-1" });
  } else if (command.type === "steer" && command.message === "FINISH") {
    send({
      type: "message_end",
      message: {
        role: "assistant",
        provider: model?.provider,
        model: model?.id,
        content: [{ type: "text", text: "finished" }],
      },
    });
    setTimeout(() => send({ type: "agent_settled" }), 50);
  }
});
process.stdin.on("end", () => setTimeout(() => process.exit(0), 5));
process.stdin.resume();
