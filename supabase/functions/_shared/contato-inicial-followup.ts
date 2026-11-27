import { buildAgentSessionId } from "./agent-memory.ts";
import { phonesMatch, toWhatsAppPhoneKey } from "./phone.ts";

type ServiceClient = {
  from: (table: string) => Record<string, unknown>;
};

const INACTIVE_STATUSES = new Set(["perdido", "cancelado"]);

interface ContatoInicialLeadRow {
  id: number;
  cliente_telefone: string | null;
  contato_inicial_ultima_mensagem_em: string | null;
  followup_0_enviado_em: string | null;
  followup_0b_enviado_em: string | null;
  followup_resposta_cliente_em: string | null;
  followup_status: string | null;
  status_interno: string | null;
}

const pickMatchingContatoInicialLead = (
  candidates: ContatoInicialLeadRow[] | null | undefined,
  customerPhone: string,
): ContatoInicialLeadRow | null => {
  const match = (candidates ?? []).find(
    (evento) =>
      !INACTIVE_STATUSES.has(evento.status_interno ?? "") &&
      phonesMatch(evento.cliente_telefone, customerPhone),
  );
  return match ?? null;
};

/** Lead em contato inicial ainda elegível ao FU0 (sem FU0 enviado). */
const findActiveContatoInicialLead = async (
  admin: ServiceClient,
  tenantId: number,
  customerPhone: string,
): Promise<ContatoInicialLeadRow | null> => {
  const { data: candidates, error } = await admin
    .from("eventos")
    .select(
      "id, cliente_telefone, contato_inicial_ultima_mensagem_em, followup_0_enviado_em, followup_0b_enviado_em, followup_resposta_cliente_em, followup_status, status_interno",
    )
    .eq("tenant_id", tenantId)
    .eq("funil", "vendas")
    .eq("etapa", "contato_inicial")
    .is("followup_0_enviado_em", null)
    .order("updated_at", { ascending: false });

  if (error) throw error;
  return pickMatchingContatoInicialLead(candidates as ContatoInicialLeadRow[], customerPhone);
};

/** Lead que já recebeu FU0 e ainda pode receber FU0b. */
const findPostFu0ContatoInicialLead = async (
  admin: ServiceClient,
  tenantId: number,
  customerPhone: string,
): Promise<ContatoInicialLeadRow | null> => {
  const { data: candidates, error } = await admin
    .from("eventos")
    .select(
      "id, cliente_telefone, contato_inicial_ultima_mensagem_em, followup_0_enviado_em, followup_0b_enviado_em, followup_resposta_cliente_em, followup_status, status_interno",
    )
    .eq("tenant_id", tenantId)
    .eq("funil", "vendas")
    .eq("etapa", "contato_inicial")
    .not("followup_0_enviado_em", "is", null)
    .is("followup_0b_enviado_em", null)
    .order("updated_at", { ascending: false });

  if (error) throw error;
  return pickMatchingContatoInicialLead(candidates as ContatoInicialLeadRow[], customerPhone);
};
const extractChatMessageType = (message: unknown): "ai" | "human" | null => {
  if (!message || typeof message !== "object") return null;
  const record = message as Record<string, unknown>;
  const direct = typeof record.type === "string" ? record.type : null;
  if (direct === "ai" || direct === "human") return direct;

  const nested = record.data;
  if (nested && typeof nested === "object") {
    const nestedType = (nested as Record<string, unknown>).type;
    if (nestedType === "ai" || nestedType === "human") return nestedType;
  }

  return null;
};

const isTimestampAfter = (candidate: string | null | undefined, since: string): boolean => {
  if (typeof candidate !== "string" || !candidate) return false;
  const candidateMs = new Date(candidate).getTime();
  const sinceMs = new Date(since).getTime();
  return Number.isFinite(candidateMs) && Number.isFinite(sinceMs) && candidateMs > sinceMs;
};

/**
 * Pure: decide se o cliente respondeu após o FU0.
 * Usado pelo FU0b — qualquer human após o FU0 cancela a 2ª tentativa,
 * mesmo que o agente (AI) tenha falado depois.
 */
export const didCustomerReplyAfterFollowup0 = (input: {
  followup0EnviadoEm: string;
  followupStatus: string | null | undefined;
  followupRespostaClienteEm: string | null | undefined;
  agentHumanCreatedAts?: string[];
  n8nHumanCreatedAts?: string[];
}): boolean => {
  if (input.followupStatus === "pausado_resposta") return true;

  // Resposta no mesmo instante do FU0 (clock skew) também conta.
  if (typeof input.followupRespostaClienteEm === "string") {
    const respostaMs = new Date(input.followupRespostaClienteEm).getTime();
    const fu0Ms = new Date(input.followup0EnviadoEm).getTime();
    if (Number.isFinite(respostaMs) && Number.isFinite(fu0Ms) && respostaMs >= fu0Ms) {
      return true;
    }
  }

  for (const at of input.agentHumanCreatedAts ?? []) {
    if (isTimestampAfter(at, input.followup0EnviadoEm)) return true;
  }

  for (const at of input.n8nHumanCreatedAts ?? []) {
    if (isTimestampAfter(at, input.followup0EnviadoEm)) return true;
  }

  return false;
};

/**
 * Resolve desde quando estamos aguardando o retorno do cliente no contato
 * inicial. Fonte da verdade: histórico do agente (n8n) — a última mensagem
 * relevante precisa ser nossa (AI). Respostas da IA via n8n não ecoam no
 * webhook Evolution como fromMe, então o marco na coluna sozinho não basta.
 *
 * Usado só pelo timer do FU0 (pré-envio). O FU0b usa
 * `customerRepliedAfterFollowup0`.
 */
export const resolveContatoInicialAwaitingReplySince = async (
  admin: ServiceClient,
  input: { customerPhone: string | null; tenantId: number },
): Promise<string | null> => {
  const phoneKey = toWhatsAppPhoneKey(input.customerPhone);
  if (!phoneKey) return null;

  const sessionId = buildAgentSessionId(input.tenantId, phoneKey);

  const { data, error } = await admin
    .from("n8n_chat_histories")
    .select("id, created_at, message")
    .eq("session_id", sessionId)
    .order("id", { ascending: false })
    .limit(30);

  if (error) throw error;

  for (const row of (data ?? []) as Array<{
    created_at: string;
    message: unknown;
  }>) {
    const type = extractChatMessageType(row.message);
    if (type === "ai") return row.created_at;
    if (type === "human") return null;
  }

  return null;
};

/**
 * Cancela FU0b se o cliente já respondeu após o FU0.
 * Combina flag explícita (pause no webhook) + histórico agent/n8n
 * (rede de segurança quando o agente AI falou depois da resposta humana).
 */
export const customerRepliedAfterFollowup0 = async (
  admin: ServiceClient,
  input: {
    customerPhone: string | null;
    followup0EnviadoEm: string;
    followupRespostaClienteEm?: string | null;
    followupStatus?: string | null;
    tenantId: number;
  },
): Promise<boolean> => {
  if (
    didCustomerReplyAfterFollowup0({
      followup0EnviadoEm: input.followup0EnviadoEm,
      followupStatus: input.followupStatus,
      followupRespostaClienteEm: input.followupRespostaClienteEm,
    })
  ) {
    return true;
  }

  const phoneKey = toWhatsAppPhoneKey(input.customerPhone);
  if (!phoneKey) return false;

  const sessionId = buildAgentSessionId(input.tenantId, phoneKey);

  const { data: agentRows, error: agentError } = await admin
    .from("agent_conversation_messages")
    .select("created_at")
    .eq("tenant_id", input.tenantId)
    .eq("session_id", sessionId)
    .eq("role", "human")
    .gt("created_at", input.followup0EnviadoEm)
    .limit(1);

  if (agentError) throw agentError;
  if ((agentRows ?? []).length > 0) return true;

  const { data: n8nRows, error: n8nError } = await admin
    .from("n8n_chat_histories")
    .select("id, created_at, message")
    .eq("session_id", sessionId)
    .gt("created_at", input.followup0EnviadoEm)
    .order("id", { ascending: false })
    .limit(40);

  if (n8nError) throw n8nError;

  const n8nHumanCreatedAts = ((n8nRows ?? []) as Array<{ created_at: string; message: unknown }>)
    .filter((row) => extractChatMessageType(row.message) === "human")
    .map((row) => row.created_at);

  return didCustomerReplyAfterFollowup0({
    followup0EnviadoEm: input.followup0EnviadoEm,
    followupStatus: input.followupStatus,
    followupRespostaClienteEm: input.followupRespostaClienteEm,
    n8nHumanCreatedAts,
  });
};

/**
 * Sincroniza o marco em eventos com o histórico do agente (para badge/Kanban).
 * Só grava quando ainda estamos aguardando retorno após a nossa última mensagem.
 */
export const syncContatoInicialUltimaMensagemMarco = async (
  admin: ServiceClient,
  input: {
    awaitingSince: string | null;
    eventoId: number;
    tenantId: number;
  },
): Promise<void> => {
  const { error } = await admin
    .from("eventos")
    .update({ contato_inicial_ultima_mensagem_em: input.awaitingSince })
    .eq("tenant_id", input.tenantId)
    .eq("id", input.eventoId)
    .eq("etapa", "contato_inicial")
    .is("followup_0_enviado_em", null);

  if (error) throw error;
};

export interface MarkContatoInicialOutboundInput {
  customerPhone: string;
  sentAt: string;
  tenantId: number;
}

export interface MarkContatoInicialOutboundResult {
  eventoId: number | null;
  updated: boolean;
}

/**
 * Registra a nossa última mensagem enviada a um lead em contato inicial
 * (ex.: mensagem manual fromMe no WhatsApp de Atendimento).
 */
export const markContatoInicialFollowupOutbound = async (
  admin: ServiceClient,
  input: MarkContatoInicialOutboundInput,
): Promise<MarkContatoInicialOutboundResult> => {
  const match = await findActiveContatoInicialLead(admin, input.tenantId, input.customerPhone);
  if (!match) {
    return { eventoId: null, updated: false };
  }

  const { error: updateError } = await admin
    .from("eventos")
    .update({ contato_inicial_ultima_mensagem_em: input.sentAt })
    .eq("tenant_id", input.tenantId)
    .eq("id", match.id)
    .eq("etapa", "contato_inicial")
    .is("followup_0_enviado_em", null);

  if (updateError) throw updateError;

  return { eventoId: match.id, updated: true };
};

export interface PauseContatoInicialFollowupInput {
  customerPhone: string;
  respondedAt?: string;
  tenantId: number;
}

export interface PauseContatoInicialFollowupResult {
  eventoId: number | null;
  paused: boolean;
  pausedFu0b: boolean;
}

/**
 * Cliente respondeu:
 * - Antes do FU0: zera o marco do timer de 12h.
 * - Depois do FU0 (ainda sem FU0b): marca pausado_resposta para cancelar a 2ª tentativa.
 */
export const pauseContatoInicialFollowupOnCustomerReply = async (
  admin: ServiceClient,
  input: PauseContatoInicialFollowupInput,
): Promise<PauseContatoInicialFollowupResult> => {
  const respondedAt = input.respondedAt ?? new Date().toISOString();

  const preFu0 = await findActiveContatoInicialLead(admin, input.tenantId, input.customerPhone);
  if (preFu0) {
    if (!preFu0.contato_inicial_ultima_mensagem_em) {
      return { eventoId: preFu0.id, paused: false, pausedFu0b: false };
    }

    const { error: updateError } = await admin
      .from("eventos")
      .update({ contato_inicial_ultima_mensagem_em: null })
      .eq("tenant_id", input.tenantId)
      .eq("id", preFu0.id)
      .eq("etapa", "contato_inicial")
      .is("followup_0_enviado_em", null);

    if (updateError) throw updateError;

    return { eventoId: preFu0.id, paused: true, pausedFu0b: false };
  }

  const postFu0 = await findPostFu0ContatoInicialLead(admin, input.tenantId, input.customerPhone);
  if (!postFu0) {
    return { eventoId: null, paused: false, pausedFu0b: false };
  }

  if (postFu0.followup_status === "pausado_resposta") {
    const currentMs =
      typeof postFu0.followup_resposta_cliente_em === "string"
        ? new Date(postFu0.followup_resposta_cliente_em).getTime()
        : null;
    const nextMs = new Date(respondedAt).getTime();
    if (
      !Number.isFinite(nextMs) ||
      (currentMs !== null && Number.isFinite(currentMs) && nextMs <= currentMs)
    ) {
      return { eventoId: postFu0.id, paused: false, pausedFu0b: false };
    }

    const { error: refreshError } = await admin
      .from("eventos")
      .update({ followup_resposta_cliente_em: respondedAt })
      .eq("tenant_id", input.tenantId)
      .eq("id", postFu0.id)
      .eq("followup_status", "pausado_resposta")
      .is("followup_0b_enviado_em", null);

    if (refreshError) throw refreshError;

    return { eventoId: postFu0.id, paused: false, pausedFu0b: true };
  }

  const { error: pauseError } = await admin
    .from("eventos")
    .update({
      followup_resposta_cliente_em: respondedAt,
      followup_status: "pausado_resposta",
    })
    .eq("tenant_id", input.tenantId)
    .eq("id", postFu0.id)
    .eq("etapa", "contato_inicial")
    .not("followup_0_enviado_em", "is", null)
    .is("followup_0b_enviado_em", null);

  if (pauseError) throw pauseError;

  const notaTexto =
    `[Automação] Cliente respondeu no WhatsApp após o follow-up de contato inicial — 2ª tentativa (FU0b) cancelada.\n` +
    `Resposta registrada em ${new Date(respondedAt).toLocaleString("pt-BR", { timeZone: "America/Sao_Paulo" })}.`;

  await admin.from("evento_notas").insert({
    evento_id: postFu0.id,
    tenant_id: input.tenantId,
    texto: notaTexto,
  });

  return { eventoId: postFu0.id, paused: true, pausedFu0b: true };
};
