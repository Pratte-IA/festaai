import { describe, expect, it } from "vitest";

import { didCustomerReplyAfterFollowup0 } from "./contato-inicial-followup.ts";

describe("didCustomerReplyAfterFollowup0", () => {
  const fu0At = "2026-11-27T11:20:01.797Z";

  it("cancela quando followup_status é pausado_resposta", () => {
    expect(
      didCustomerReplyAfterFollowup0({
        followup0EnviadoEm: fu0At,
        followupStatus: "pausado_resposta",
        followupRespostaClienteEm: null,
      }),
    ).toBe(true);
  });

  it("cancela quando followup_resposta_cliente_em é posterior ao FU0", () => {
    expect(
      didCustomerReplyAfterFollowup0({
        followup0EnviadoEm: fu0At,
        followupStatus: null,
        followupRespostaClienteEm: "2026-11-27T11:31:00.000Z",
      }),
    ).toBe(true);
  });

  it("cancela quando há human em agent_conversation após o FU0", () => {
    expect(
      didCustomerReplyAfterFollowup0({
        followup0EnviadoEm: fu0At,
        followupStatus: null,
        followupRespostaClienteEm: null,
        agentHumanCreatedAts: ["2026-11-27T11:31:00.000Z"],
      }),
    ).toBe(true);
  });

  it("cancela quando há human no n8n após o FU0 mesmo com AI depois (caso Gabi)", () => {
    expect(
      didCustomerReplyAfterFollowup0({
        followup0EnviadoEm: "2026-11-27T14:20:01.658Z",
        followupStatus: null,
        followupRespostaClienteEm: null,
        n8nHumanCreatedAts: ["2026-11-27T15:02:14.998Z"],
      }),
    ).toBe(true);
  });

  it("não cancela quando só há AI após o FU0 (sem resposta humana)", () => {
    expect(
      didCustomerReplyAfterFollowup0({
        followup0EnviadoEm: fu0At,
        followupStatus: "ativo",
        followupRespostaClienteEm: null,
        agentHumanCreatedAts: [],
        n8nHumanCreatedAts: [],
      }),
    ).toBe(false);
  });

  it("não cancela quando a resposta humana é anterior ao FU0", () => {
    expect(
      didCustomerReplyAfterFollowup0({
        followup0EnviadoEm: fu0At,
        followupStatus: null,
        followupRespostaClienteEm: "2026-11-27T01:40:56.000Z",
        agentHumanCreatedAts: ["2026-11-27T01:40:56.000Z"],
        n8nHumanCreatedAts: ["2026-11-26T10:41:55.000Z"],
      }),
    ).toBe(false);
  });
});
