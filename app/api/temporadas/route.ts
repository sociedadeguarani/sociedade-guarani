/* app/api/temporadas/route.ts */
import { NextRequest, NextResponse } from "next/server";
import { createClient, type SupabaseClient } from "@supabase/supabase-js";

export const dynamic = "force-dynamic";

type ParcelaEntrada = {
  descricao?: string;
  valor: number;
  data_vencimento: string;
  forma_pagamento: string;
  confirmar?: boolean;
  conta_bancaria_id?: string | null;
  data_pagamento?: string | null;
};

type TemporadaRegistro = {
  id: string;
  codigo?: string | null;
  matricula?: string | null;
  socio_id?: string | null;
  responsavel_nome?: string | null;
  responsavel_cpf?: string | null;
  responsavel_telefone?: string | null;
};

type ParcelaRegistro = {
  numero?: number | string | null;
  descricao?: string | null;
  valor?: number | string | null;
  situacao?: string | null;
  forma_pagamento?: string | null;
  data_pagamento?: string | null;
  conta_bancaria_id?: string | null;
};

type TemporadaListRow = Record<string, unknown> & { id: string };
type RelacaoTemporadaRow = Record<string, unknown> & { temporada_id: string };
type ParcelaCriadaRow = {
  id: string;
  numero: number | string | null;
  valor: number | string;
  situacao: string;
  forma_pagamento: string;
  data_pagamento: string | null;
  conta_bancaria_id: string | null;
};
type TemporadaRequestBody = Record<string, unknown>;

// O cliente é criado sem um Database gerado; manter o tipo genérico alinhado ao createClient.
// eslint-disable-next-line @typescript-eslint/no-explicit-any
type AdminDb = SupabaseClient<any>;

function jsonError(message: string, status = 400) {
  return NextResponse.json({ error: message }, { status });
}

async function autenticar(request: NextRequest) {
  const authorization = request.headers.get("authorization");
  const token = authorization?.replace(/^Bearer\s+/i, "").trim();
  if (!token) return { error: jsonError("Sessão não encontrada.", 401) };

  const url = process.env.NEXT_PUBLIC_SUPABASE_URL;
  const anonKey = process.env.NEXT_PUBLIC_SUPABASE_ANON_KEY;
  const serviceRoleKey = process.env.SUPABASE_SERVICE_ROLE_KEY;

  if (!url || !anonKey || !serviceRoleKey) {
    return { error: jsonError("Configuração do servidor incompleta.", 500) };
  }

  const authClient = createClient(url, anonKey, {
    auth: { autoRefreshToken: false, persistSession: false },
  });

  const { data: { user }, error: authError } = await authClient.auth.getUser(token);
  if (authError || !user) return { error: jsonError("Sessão inválida ou expirada.", 401) };

  const db = createClient(url, serviceRoleKey, {
    auth: { autoRefreshToken: false, persistSession: false },
  });

  const { data: usuario, error: usuarioError } = await db
    .from("usuarios_sistema")
    .select("id,perfil_id,ativo")
    .eq("id", user.id)
    .maybeSingle();

  if (usuarioError || !usuario || usuario.ativo !== true) {
    return { error: jsonError("Usuário sem acesso ao módulo.", 403) };
  }

  const { data: perfil, error: perfilError } = await db
    .from("perfis")
    .select("codigo,nome")
    .eq("id", usuario.perfil_id)
    .maybeSingle();

  if (perfilError || !perfil) return { error: jsonError("Perfil não configurado.", 403) };

  const perfilTexto = `${perfil.codigo || ""} ${perfil.nome || ""}`.toLowerCase();
  const permitido =
    perfilTexto.includes("administrador") ||
    perfilTexto.includes("master") ||
    perfilTexto.includes("admin");

  if (!permitido) return { error: jsonError("Acesso restrito aos administradores.", 403) };

  return { db, user };
}

async function proximoCodigo(db: AdminDb) {
  // A sequência no PostgreSQL reserva números atomicamente e evita códigos
  // repetidos mesmo quando duas temporadas são criadas ao mesmo tempo.
  const { data, error } = await db.rpc("proximo_codigo_temporada");
  if (error) throw new Error(`Não foi possível gerar um código exclusivo para a temporada: ${error.message}`);
  if (typeof data !== "string" || !/^TE\d{4,}A$/i.test(data)) {
    throw new Error("O banco retornou um código de temporada inválido.");
  }
  return data;
}
async function garantirTitularParticipante(db: AdminDb, temporada: TemporadaRegistro) {
  const nome = String(temporada.responsavel_nome || "").trim();
  if (!nome) return null;

  const dados = {
    temporada_id: temporada.id,
    socio_id: null,
    nome,
    cpf: temporada.responsavel_cpf || null,
    telefone: temporada.responsavel_telefone || null,
    parentesco: null,
    papel: "titular",
    matricula: temporada.matricula || null,
  };

  const { data: existente, error: erroBusca } = await db
    .from("temporadas_participantes")
    .select("*")
    .eq("temporada_id", temporada.id)
    .eq("papel", "titular")
    .limit(1)
    .maybeSingle();

  if (erroBusca) throw erroBusca;

  if (existente?.id) {
    const { data, error } = await db
      .from("temporadas_participantes")
      .update(dados)
      .eq("id", existente.id)
      .select("*")
      .single();
    if (error) throw error;
    return data;
  }

  const { data, error } = await db
    .from("temporadas_participantes")
    .insert(dados)
    .select("*")
    .single();

  if (error) throw error;
  return data;
}

async function proximaMatriculaParticipante(db: AdminDb, temporadaId: string, codigo: string) {
  const { data, error } = await db
    .from("temporadas_participantes")
    .select("matricula")
    .eq("temporada_id", temporadaId);

  if (error) throw error;

  const usadas = new Set(
    (data || []).map((row: { matricula: string | null }) => String(row.matricula || "").trim().toUpperCase())
  );

  // O código da temporada já termina em A (ex.: TE0001A).
  // Os familiares recebem B, C, D... sem repetir o A:
  // titular = TE0001A
  // companheira = TE0001B
  // filho = TE0001C
  // segundo filho = TE0001D
  const base = String(codigo || "").trim().toUpperCase().replace(/A$/, "");

  for (let codigoLetra = 66; codigoLetra <= 90; codigoLetra++) {
    const candidata = `${base}${String.fromCharCode(codigoLetra)}`;
    if (!usadas.has(candidata)) return candidata;
  }

  throw new Error("Limite de participantes da temporada atingido.");
}

async function registrarAvisoPagamentoTemporada(db: AdminDb, temporada: TemporadaRegistro, parcela: ParcelaRegistro, usuarioId: string | null) {
  try {
    const codigo = String(temporada?.codigo || temporada?.matricula || temporada?.id || "Temporada").trim();
    const numero = parcela?.numero ? `parcela ${parcela.numero}` : String(parcela?.descricao || "parcela");
    const valor = Number(parcela?.valor || 0).toFixed(2).replace(".", ",");
    const titulo = "Pagamento de temporada confirmado";
    const mensagem = `${String(temporada?.responsavel_nome || "Responsável não identificado").trim()} — temporada ${codigo}, ${numero}: R$ ${valor}. Pagamento lançado no Financeiro.`;

    // Idempotência: uma repetição da mesma resposta não deve criar avisos duplicados.
    const { data: existente, error: erroBusca } = await db
      .from("avisos")
      .select("id")
      .eq("titulo", titulo)
      .eq("mensagem", mensagem)
      .eq("publico", "administradores")
      .limit(1)
      .maybeSingle();
    if (erroBusca) throw erroBusca;
    if (existente?.id) return;

    const { error } = await db.from("avisos").insert({
      titulo,
      mensagem,
      tipo: "sistema",
      prioridade: "normal",
      fixado: false,
      ativo: true,
      publico: "administradores",
      criado_por: usuarioId,
    });
    if (error) throw error;
  } catch (error) {
    // A falha de um aviso não pode desfazer um pagamento já lançado no Financeiro.
    console.error("Não foi possível criar aviso do pagamento de temporada:", error);
  }
}

const BUCKET_COMPROVANTES = "comprovantes-financeiro";
const TIPOS_COMPROVANTE = new Set(["image/jpeg", "image/png", "image/webp", "application/pdf"]);

async function garantirBucketComprovantes(db: AdminDb) {
  const atual = await db.storage.getBucket(BUCKET_COMPROVANTES);
  if (!atual.error) return;
  const criado = await db.storage.createBucket(BUCKET_COMPROVANTES, {
    public: true,
    fileSizeLimit: "8MB",
    allowedMimeTypes: [...TIPOS_COMPROVANTE],
  });
  if (criado.error && !/already exists/i.test(criado.error.message)) {
    throw new Error(criado.error.message);
  }
}

async function salvarComprovante(db: AdminDb, arquivo: File): Promise<string> {
  if (!TIPOS_COMPROVANTE.has(arquivo.type) || arquivo.size > 8 * 1024 * 1024) {
    throw new Error("Comprovante inválido. Use JPG, PNG, WEBP ou PDF até 8 MB.");
  }
  await garantirBucketComprovantes(db);
  const extensaoPorTipo: Record<string, string> = {
    "image/jpeg": "jpg",
    "image/png": "png",
    "image/webp": "webp",
    "application/pdf": "pdf",
  };
  const caminho = `temporadas/${crypto.randomUUID()}.${extensaoPorTipo[arquivo.type]}`;
  const upload = await db.storage.from(BUCKET_COMPROVANTES).upload(
    caminho,
    new Uint8Array(await arquivo.arrayBuffer()),
    { contentType: arquivo.type, upsert: false }
  );
  if (upload.error) throw new Error(upload.error.message);
  return caminho;
}

async function criarMovimentacao(
  db: AdminDb,
  temporadaId: string,
  parcelaId: string,
  socioId: string | null,
  valor: number,
  formaPagamento: string,
  contaId: string,
  dataPagamento: string,
  usuarioId: string,
  responsavelNome: string,
  numeroParcela: number | string,
  comprovantePath: string | null = null
) {
  const { data: existente, error: erroBusca } = await db
    .from("movimentacoes_financeiras")
    .select("id,comprovante_url")
    .eq("origem_tipo", "temporada_parcela")
    .eq("origem_id", parcelaId)
    .limit(1)
    .maybeSingle();

  if (erroBusca) throw erroBusca;
  if (existente?.id) {
    if (comprovantePath && !existente.comprovante_url) {
      const { error: erroComprovante } = await db
        .from("movimentacoes_financeiras")
        .update({ comprovante_url: comprovantePath })
        .eq("id", existente.id)
        .is("comprovante_url", null);
      if (erroComprovante) throw erroComprovante;
    }
    return String(existente.id);
  }

  const { data, error } = await db
    .from("movimentacoes_financeiras")
    .insert({
      conta_bancaria_id: contaId,
      conta_destino_id: null,
      grupo_transferencia: null,
      tipo: "entrada",
      categoria: "Temporada",
      descricao: `Temporada — ${String(responsavelNome || "Responsável não identificado").trim()} — Parcela ${numeroParcela || "—"}`,
      valor,
      data_movimentacao: dataPagamento,
      forma_pagamento: formaPagamento,
      origem_tipo: "temporada_parcela",
      origem_id: parcelaId,
      socio_id: socioId || null,
      dependente_id: null,
      created_by: usuarioId,
      comprovante_url: comprovantePath,
      conciliado: false,
      data_conciliacao: null,
      observacoes: `Entrada financeira referente à parcela da temporada ${temporadaId}.`,
    })
    .select("id")
    .single();

  if (error) {
    // Se duas confirmações da mesma parcela ocorrerem juntas e a proteção
    // única já estiver instalada no banco, reutilize a movimentação vencedora.
    if (String((error as { code?: string }).code || "") === "23505") {
      const { data: existenteDepois, error: erroBuscaDepois } = await db
        .from("movimentacoes_financeiras")
        .select("id")
        .eq("origem_tipo", "temporada_parcela")
        .eq("origem_id", parcelaId)
        .maybeSingle();
      if (erroBuscaDepois) throw erroBuscaDepois;
      if (existenteDepois?.id) return String(existenteDepois.id);
    }
    throw error;
  }
  return String(data.id);
}

export async function GET(request: NextRequest) {
  const auth = await autenticar(request);
  if ("error" in auth) return auth.error;

  try {
    // O painel precisa apenas do total. Não carregue parcelas, participantes
    // e dados completos das temporadas para atualizar um único indicador.
    if (new URL(request.url).searchParams.get("resumo") === "1") {
      const { count, error } = await auth.db
        .from("temporadas")
        .select("id", { count: "exact", head: true });
      if (error) throw error;
      return NextResponse.json({ total: count || 0 });
    }

    const { data: temporadas, error } = await auth.db
      .from("temporadas")
      .select("*")
      .order("created_at", { ascending: false });

    if (error) throw error;

    const temporadasRows = (temporadas || []) as TemporadaListRow[];
    const ids = temporadasRows.map((temporada) => String(temporada.id));
    const [{ data: parcelas, error: erroParcelas }, { data: participantes, error: erroParticipantes }] =
      await Promise.all([
        ids.length
          ? auth.db.from("temporadas_parcelas").select("*").in("temporada_id", ids).order("numero", { ascending: true })
          : Promise.resolve({ data: [], error: null }),
        ids.length
          ? auth.db.from("temporadas_participantes").select("*").in("temporada_id", ids)
          : Promise.resolve({ data: [], error: null }),
      ]);

    if (erroParcelas) throw erroParcelas;
    if (erroParticipantes) throw erroParticipantes;

    const parcelasRows = (parcelas || []) as RelacaoTemporadaRow[];
    const participantesRows = (participantes || []) as RelacaoTemporadaRow[];
    const mapaParcelas = new Map<string, RelacaoTemporadaRow[]>();
    const mapaParticipantes = new Map<string, RelacaoTemporadaRow[]>();

    for (const parcela of parcelasRows) {
      const chave = String(parcela.temporada_id);
      if (!mapaParcelas.has(chave)) mapaParcelas.set(chave, []);
      mapaParcelas.get(chave)!.push(parcela);
    }

    for (const participante of participantesRows) {
      const chave = String(participante.temporada_id);
      if (!mapaParticipantes.has(chave)) mapaParticipantes.set(chave, []);
      mapaParticipantes.get(chave)!.push(participante);
    }

    return NextResponse.json({
      temporadas: temporadasRows.map((temporada) => ({
        ...temporada,
        parcelas: mapaParcelas.get(String(temporada.id)) || [],
        participantes: mapaParticipantes.get(String(temporada.id)) || [],
      })),
    });
  } catch (error) {
    return jsonError(error instanceof Error ? error.message : "Erro ao carregar temporadas.", 500);
  }
}

export async function POST(request: NextRequest) {
  const auth = await autenticar(request);
  if ("error" in auth) return auth.error;

  try {
    const contentType = request.headers.get("content-type") || "";
    let body: TemporadaRequestBody;
    if (contentType.includes("multipart/form-data")) {
      const form = await request.formData();
      body = Object.fromEntries(form.entries());
    } else {
      const payload: unknown = await request.json();
      body = payload && typeof payload === "object" && !Array.isArray(payload)
        ? payload as TemporadaRequestBody
        : {};
    }
    const acao = String(body?.acao || "criar");

    if (acao === "criar") {
      const responsavelNome = String(body.responsavel_nome || "").trim();
      const responsavelCpf = body.responsavel_cpf ? String(body.responsavel_cpf).replace(/\D/g, "").slice(0, 11) : null;
      const responsavelTelefone = body.responsavel_telefone ? String(body.responsavel_telefone).trim() : null;
      const responsavelEmail = body.responsavel_email ? String(body.responsavel_email).trim() : null;
      const tipo = String(body.tipo || "");
      const inicio = String(body.inicio || "");
      const fim = String(body.fim || "");
      const valorTotal = Number(body.valor_total || 0);
      const parcelas = Array.isArray(body.parcelas) ? body.parcelas as ParcelaEntrada[] : [];

      if (!responsavelNome || !inicio || !fim) return jsonError("Responsável e período são obrigatórios.");
      if (!["temporada_individual", "temporada_familiar"].includes(tipo)) return jsonError("Tipo de temporada inválido.");
      if (fim < inicio) return jsonError("A data final não pode ser anterior à inicial.");
      if (valorTotal <= 0) return jsonError("O valor total deve ser maior que zero.");
      if (!parcelas.length) return jsonError("Informe pelo menos uma parcela.");

      const somaParcelas = parcelas.reduce((s, p) => s + Number(p.valor || 0), 0);
      if (Math.abs(somaParcelas - valorTotal) > 0.02) {
        return jsonError(`A soma das parcelas (${somaParcelas.toFixed(2)}) não confere com o total (${valorTotal.toFixed(2)}).`);
      }

      // O código só é reservado depois que os pagamentos e demais registros
      // foram criados com sucesso. Temporadas sem pagamento confirmado não
      // recebem matrícula e não devem consumir números da sequência.
      const formas = [...new Set(parcelas.map((p) => String(p.forma_pagamento || "").trim()).filter(Boolean))];

      const { data: temporada, error: erroTemporada } = await auth.db
        .from("temporadas")
        .insert({
          socio_id: null,
          responsavel_nome: responsavelNome,
          responsavel_cpf: responsavelCpf,
          responsavel_telefone: responsavelTelefone,
          responsavel_email: responsavelEmail,
          tipo,
          modalidade: tipo === "temporada_familiar" ? "familiar" : "individual",
          codigo: null,
          matricula: null,
          inicio,
          fim,
          valor_total: valorTotal,
          situacao: parcelas[0]?.confirmar ? "ativa" : "pendente",
          forma_pagamento: formas.length === 1 ? formas[0] : "misto",
          conta_bancaria_id: body.conta_bancaria_id ? String(body.conta_bancaria_id) : null,
          data_contratacao: new Date().toISOString().slice(0, 10),
          data_pagamento: parcelas[0]?.confirmar ? new Date().toISOString().slice(0, 10) : null,
          observacoes: body.observacoes ? String(body.observacoes) : null,
          created_by: auth.user.id,
        })
        .select("*")
        .single();

      if (erroTemporada || !temporada) throw erroTemporada || new Error("Não foi possível criar a temporada.");

      try {
        // A temporada é independente de Sócios. O responsável fica como titular.
        const titularCriado = await garantirTitularParticipante(auth.db, temporada);
        const validadeExame = body.exame_medico_validade
          ? String(body.exame_medico_validade).slice(0, 10)
          : null;
        if (validadeExame && !/^\d{4}-\d{2}-\d{2}$/.test(validadeExame)) {
          throw new Error("Data de validade do exame médico inválida.");
        }
        if (titularCriado?.id) {
          const { error: erroExame } = await auth.db
            .from("temporadas_participantes")
            .update({ exame_medico_validade: validadeExame })
            .eq("id", titularCriado.id)
            .eq("temporada_id", temporada.id);
          if (erroExame) throw erroExame;
        }

        const { data: parcelasCriadas, error: erroParcelas } = await auth.db
          .from("temporadas_parcelas")
          .insert(
            parcelas.map((p, index) => ({
              temporada_id: temporada.id,
              numero: index + 1,
              descricao: p.descricao || (index === 0 ? "Entrada" : `Parcela ${index}`),
              valor: Number(p.valor || 0),
              data_vencimento: p.data_vencimento,
              forma_pagamento: p.forma_pagamento,
              situacao:
                p.confirmar && String(p.forma_pagamento).toLowerCase() === "cheque"
                  ? "em_compensacao"
                  : p.confirmar
                    ? "pago"
                    : "pendente",
              data_pagamento: p.confirmar ? String(p.data_pagamento || new Date().toISOString().slice(0, 10)) : null,
              conta_bancaria_id: p.confirmar ? p.conta_bancaria_id || null : null,
              cheque_numero: null,
              boleto_status:
                p.forma_pagamento === "boleto" && !p.confirmar
                  ? "aguardando_integracao"
                  : null,
            }))
          )
          .select("*");

        if (erroParcelas) throw erroParcelas;

        const confirmadas = ((parcelasCriadas || []) as ParcelaCriadaRow[])
          .filter((parcela) => parcela.situacao === "pago");
        for (const parcelaConfirmada of confirmadas) {
          if (!parcelaConfirmada.conta_bancaria_id) {
            throw new Error(`Selecione a conta de recebimento da ${parcelaConfirmada.numero}ª parcela confirmada.`);
          }
          const movimentacaoId = await criarMovimentacao(
            auth.db,
            temporada.id,
            String(parcelaConfirmada.id),
            null,
            Number(parcelaConfirmada.valor),
            String(parcelaConfirmada.forma_pagamento),
            String(parcelaConfirmada.conta_bancaria_id),
            String(parcelaConfirmada.data_pagamento),
            auth.user.id,
            responsavelNome,
            parcelaConfirmada.numero ?? "—"
          );
          const { error: erroVinculo } = await auth.db
            .from("temporadas_parcelas")
            .update({ movimentacao_id: movimentacaoId })
            .eq("id", parcelaConfirmada.id)
            .eq("temporada_id", temporada.id);
          if (erroVinculo) throw erroVinculo;
        }

        const primeiraConfirmada = confirmadas[0] || null;
        let codigoGerado: string | null = null;
        if (primeiraConfirmada) {
          const codigo = await proximoCodigo(auth.db);
          codigoGerado = codigo;
          const { error: atualiza } = await auth.db
            .from("temporadas")
            .update({
              codigo,
              matricula: codigo,
              situacao: "ativa",
              data_pagamento: primeiraConfirmada.data_pagamento,
            })
            .eq("id", temporada.id);
          if (atualiza) throw atualiza;

          await auth.db
            .from("temporadas_participantes")
            .update({ matricula: codigo })
            .eq("temporada_id", temporada.id)
            .eq("papel", "titular");
          for (const parcelaConfirmada of confirmadas) {
            await registrarAvisoPagamentoTemporada(auth.db, {
              ...temporada,
              codigo,
              responsavel_nome: responsavelNome,
            }, parcelaConfirmada, auth.user.id);
          }
        } else {
          const { error: atualiza } = await auth.db
            .from("temporadas")
            .update({ codigo: null, matricula: null, situacao: "pendente" })
            .eq("id", temporada.id);
          if (atualiza) throw atualiza;
        }

        return NextResponse.json({
          ok: true,
          temporada_id: temporada.id,
          codigo: codigoGerado,
          message: confirmadas.length
            ? `${confirmadas.length} pagamento(s) confirmado(s) e lançado(s) no Financeiro.`
            : "Temporada criada. A matrícula TE será gerada na confirmação do pagamento.",
        });
      } catch (innerError) {
        await auth.db.from("temporadas").delete().eq("id", temporada.id);
        throw innerError;
      }
    }

    if (acao === "corrigir_pagamento_conciliado") {
      const temporadaId = String(body.temporada_id || "").trim();
      const parcelaId = String(body.parcela_id || "").trim();
      const formaPagamento = String(body.forma_pagamento || "").trim().toLowerCase();
      const contaId = body.conta_bancaria_id ? String(body.conta_bancaria_id).trim() : null;

      if (!temporadaId || !parcelaId || !formaPagamento) {
        return jsonError("Temporada, parcela e forma de pagamento são obrigatórios.");
      }
      if (formaPagamento !== "cheque" && !contaId) {
        return jsonError("Selecione a conta correta para o recebimento.");
      }

      const { data: parcela, error: erroParcela } = await auth.db
        .from("temporadas_parcelas")
        .select("*")
        .eq("id", parcelaId)
        .eq("temporada_id", temporadaId)
        .maybeSingle();
      if (erroParcela) throw erroParcela;
      if (!parcela || parcela.situacao !== "pago") {
        return jsonError("Somente recebimentos já confirmados podem ser corrigidos por esta opção.", 409);
      }

      // Prioriza o vínculo explícito gravado na parcela. Em registros antigos,
      // tenta também localizar pelo par origem_tipo/origem_id.
      let movimento: {
        id: string;
        conta_bancaria_id: string | null;
        forma_pagamento: string | null;
        conciliado: boolean;
        data_conciliacao: string | null;
        observacoes: string | null;
        origem_tipo: string | null;
        origem_id: string | null;
      } | null = null;

      if (parcela.movimentacao_id) {
        const { data, error } = await auth.db
          .from("movimentacoes_financeiras")
          .select("id,conta_bancaria_id,forma_pagamento,conciliado,data_conciliacao,observacoes,origem_tipo,origem_id")
          .eq("id", parcela.movimentacao_id)
          .maybeSingle();
        if (error) throw error;
        movimento = data;
      }

      if (!movimento) {
        const { data, error } = await auth.db
          .from("movimentacoes_financeiras")
          .select("id,conta_bancaria_id,forma_pagamento,conciliado,data_conciliacao,observacoes,origem_tipo,origem_id")
          .eq("origem_tipo", "temporada_parcela")
          .eq("origem_id", parcelaId)
          .maybeSingle();
        if (error) throw error;
        movimento = data;
      }

      if (!movimento) {
        return jsonError("A entrada financeira vinculada não foi encontrada. Nenhuma alteração foi feita.", 404);
      }

      if (contaId) {
        const { data: conta, error: erroConta } = await auth.db
          .from("contas_bancarias")
          .select("id,ativo")
          .eq("id", contaId)
          .maybeSingle();
        if (erroConta) throw erroConta;
        if (!conta || conta.ativo !== true) {
          return jsonError("A conta selecionada não existe ou está inativa.", 400);
        }
      }

      const contaAnterior = movimento.conta_bancaria_id || null;
      const formaAnterior = movimento.forma_pagamento || parcela.forma_pagamento || null;
      const contaNova = formaPagamento === "cheque" ? contaAnterior : contaId;
      const instante = new Date().toISOString();
      const nomeUsuario = auth.user.email || auth.user.id;
      const auditoria = [
        String(movimento.observacoes || "").trim(),
        `[CORRECAO_RECEBIMENTO_TEMPORADA] ${instante} | usuario: ${nomeUsuario} (${auth.user.id}) | parcela_id: ${parcelaId} | forma: ${formaAnterior || "—"} -> ${formaPagamento} | conta_id: ${contaAnterior || "—"} -> ${contaNova || "—"} | conciliado: ${movimento.conciliado ? "sim" : "não"} | data_conciliacao preservada: ${movimento.data_conciliacao || "—"}`,
      ].filter(Boolean).join("\n");

      // Atualiza a mesma movimentação de origem. Não cria entrada nova e não
      // modifica valor, data, conciliado ou data_conciliacao.
      const { data: movimentoAtualizado, error: erroAtualizaMovimento } = await auth.db
        .from("movimentacoes_financeiras")
        .update({
          forma_pagamento: formaPagamento,
          conta_bancaria_id: contaNova,
          observacoes: auditoria,
        })
        .eq("id", movimento.id)
        .eq("origem_tipo", "temporada_parcela")
        .eq("origem_id", parcelaId)
        .select("id,conta_bancaria_id,forma_pagamento,conciliado,data_conciliacao")
        .maybeSingle();
      if (erroAtualizaMovimento) throw erroAtualizaMovimento;
      if (!movimentoAtualizado) {
        return jsonError("O recebimento foi alterado por outra operação. Atualize a tela e tente novamente.", 409);
      }

      const { error: erroAtualizaParcela } = await auth.db
        .from("temporadas_parcelas")
        .update({
          forma_pagamento: formaPagamento,
          conta_bancaria_id: contaNova,
        })
        .eq("id", parcelaId)
        .eq("temporada_id", temporadaId)
        .eq("situacao", "pago");

      if (erroAtualizaParcela) {
        // Compensação: se a parcela não puder ser sincronizada, restaura os
        // campos do movimento sem tocar na conciliação nem na data original.
        await auth.db.from("movimentacoes_financeiras")
          .update({
            forma_pagamento: formaAnterior,
            conta_bancaria_id: contaAnterior,
            observacoes: movimento.observacoes || null,
          })
          .eq("id", movimento.id);
        throw erroAtualizaParcela;
      }

      // Confirma no banco os dois lados do vínculo antes de informar sucesso.
      const [{ data: movimentoVerificado, error: erroVerificaMovimento }, { data: parcelaVerificada, error: erroVerificaParcela }] = await Promise.all([
        auth.db.from("movimentacoes_financeiras")
          .select("id,conta_bancaria_id,forma_pagamento,conciliado,data_conciliacao")
          .eq("id", movimento.id)
          .maybeSingle(),
        auth.db.from("temporadas_parcelas")
          .select("id,conta_bancaria_id,forma_pagamento")
          .eq("id", parcelaId)
          .eq("temporada_id", temporadaId)
          .maybeSingle(),
      ]);
      if (erroVerificaMovimento) throw erroVerificaMovimento;
      if (erroVerificaParcela) throw erroVerificaParcela;
      if (
        !movimentoVerificado ||
        !parcelaVerificada ||
        movimentoVerificado.conta_bancaria_id !== contaNova ||
        parcelaVerificada.conta_bancaria_id !== contaNova ||
        movimentoVerificado.forma_pagamento !== formaPagamento ||
        parcelaVerificada.forma_pagamento !== formaPagamento
      ) {
        throw new Error("A correção não foi confirmada no banco. Atualize a tela e tente novamente; a conciliação original foi mantida.");
      }

      return NextResponse.json({
        ok: true,
        movimentacao_id: movimento.id,
        conciliado: movimentoAtualizado.conciliado,
        data_conciliacao: movimentoAtualizado.data_conciliacao,
        message: "Recebimento corrigido. A movimentação original e a conciliação foram preservadas.",
      });
    }

    if (acao === "registrar_pagamento") {
      const temporadaId = String(body.temporada_id || "").trim();
      const parcelaId = String(body.parcela_id || "").trim();
      const dataPagamento = String(body.data_pagamento || new Date().toISOString().slice(0, 10));
      const formaPagamento = String(body.forma_pagamento || "").trim();
      const contaId = body.conta_bancaria_id ? String(body.conta_bancaria_id) : null;
      const chequeNumero = body.cheque_numero ? String(body.cheque_numero) : null;

      if (!temporadaId || !parcelaId || !formaPagamento) return jsonError("Temporada, parcela e forma de pagamento são obrigatórios.");

      const { data: parcela, error: erroParcela } = await auth.db
        .from("temporadas_parcelas")
        .select("*")
        .eq("id", parcelaId)
        .eq("temporada_id", temporadaId)
        .maybeSingle();

      if (erroParcela) throw erroParcela;
      if (!parcela) return jsonError("Parcela não encontrada.", 404);
      if (parcela.situacao === "pago") return jsonError("Esta parcela já está paga.", 409);
      if (parcela.situacao === "cancelado") return jsonError("Esta parcela está cancelada.", 400);

      const situacao = formaPagamento === "cheque" ? "em_compensacao" : "pago";

      if (situacao === "pago" && !contaId) {
        return jsonError("Selecione a conta que receberá o pagamento.");
      }

      const arquivoComprovante = body.arquivo instanceof File ? body.arquivo : null;
      const comprovantePresente = arquivoComprovante !== null && arquivoComprovante.size > 0;
      if (comprovantePresente && situacao !== "pago") {
        return jsonError("O comprovante pode ser anexado após a confirmação do pagamento. Cheques ficam em compensação.");
      }
      if (arquivoComprovante && arquivoComprovante.size > 0 &&
        (!TIPOS_COMPROVANTE.has(arquivoComprovante.type) || arquivoComprovante.size > 8 * 1024 * 1024)) {
        return jsonError("Comprovante inválido. Use JPG, PNG, WEBP ou PDF até 8 MB.");
      }

      let comprovantePath: string | null = null;
      if (arquivoComprovante && arquivoComprovante.size > 0) {
        try {
          comprovantePath = await salvarComprovante(auth.db, arquivoComprovante);
        } catch (erroUpload) {
          return jsonError(erroUpload instanceof Error ? erroUpload.message : "Não foi possível salvar o comprovante.", 500);
        }
      }

      // Atualização condicional: apenas uma requisição pode transformar uma
      // parcela ainda não paga em paga. Se duas confirmações chegarem juntas,
      // a segunda não encontrará a parcela no estado esperado e receberá 409.
      const { data: atualizada, error: erroAtualizacao } = await auth.db
        .from("temporadas_parcelas")
        .update({
          situacao,
          data_pagamento: dataPagamento,
          forma_pagamento: formaPagamento,
          conta_bancaria_id: contaId,
          cheque_numero: chequeNumero,
        })
        .eq("id", parcelaId)
        .eq("temporada_id", temporadaId)
        .neq("situacao", "pago")
        .neq("situacao", "cancelado")
        .select("*")
        .maybeSingle();

      if (erroAtualizacao) {
        if (comprovantePath) await auth.db.storage.from(BUCKET_COMPROVANTES).remove([comprovantePath]);
        throw erroAtualizacao;
      }
      if (!atualizada) {
        if (comprovantePath) await auth.db.storage.from(BUCKET_COMPROVANTES).remove([comprovantePath]);
        return jsonError("Esta parcela já foi processada por outra operação. Atualize a tela antes de tentar novamente.", 409);
      }

      let movimentacaoId: string | null = null;
      if (situacao === "pago") {
        try {
          const { data: temporadaPagamento, error: erroTemporadaPagamento } = await auth.db
            .from("temporadas")
            .select("socio_id,responsavel_nome,codigo,matricula")
            .eq("id", temporadaId)
            .single();
          if (erroTemporadaPagamento) throw erroTemporadaPagamento;

          movimentacaoId = await criarMovimentacao(
            auth.db,
            temporadaId,
            parcelaId,
            temporadaPagamento?.socio_id || null,
            Number(atualizada.valor),
            formaPagamento,
            contaId!,
            dataPagamento,
            auth.user.id,
            String(temporadaPagamento?.responsavel_nome || "Responsável não identificado"),
            atualizada.numero || "—",
            comprovantePath
          );

          const { error: erroVinculoMovimentacao } = await auth.db
            .from("temporadas_parcelas")
            .update({ movimentacao_id: movimentacaoId })
            .eq("id", parcelaId)
            .eq("temporada_id", temporadaId);
          if (erroVinculoMovimentacao) throw erroVinculoMovimentacao;
        } catch (erroFinanceiro) {
          // Se o lançamento financeiro não foi gravado com este comprovante,
          // remove o arquivo enviado para não deixar anexos órfãos. Se a gravação
          // tiver sido concluída apesar de uma falha de comunicação, preserva-o.
          if (comprovantePath) {
            const { data: movimentoComprovante, error: erroBuscaComprovante } = await auth.db
              .from("movimentacoes_financeiras")
              .select("id")
              .eq("origem_tipo", "temporada_parcela")
              .eq("origem_id", parcelaId)
              .eq("comprovante_url", comprovantePath)
              .maybeSingle();
            if (!erroBuscaComprovante && !movimentoComprovante) {
              await auth.db.storage.from(BUCKET_COMPROVANTES).remove([comprovantePath]);
            }
          }
          // Não deixar uma parcela paga sem a movimentação correspondente.
          // A criação da movimentação é idempotente por origem_tipo/origem_id,
          // então uma nova tentativa poderá recuperar uma inserção que tenha
          // sido concluída no banco apesar de uma falha de comunicação.
          await auth.db
            .from("temporadas_parcelas")
            .update({
              situacao: parcela.situacao,
              data_pagamento: parcela.data_pagamento || null,
              forma_pagamento: parcela.forma_pagamento || null,
              conta_bancaria_id: parcela.conta_bancaria_id || null,
              cheque_numero: parcela.cheque_numero || null,
              movimentacao_id: parcela.movimentacao_id || null,
            })
            .eq("id", parcelaId)
            .eq("temporada_id", temporadaId)
            .eq("situacao", "pago");
          throw erroFinanceiro;
        }
      }

      const { data: temporada } = await auth.db
        .from("temporadas")
        .select("id,socio_id,codigo,matricula,situacao,data_pagamento,responsavel_nome")
        .eq("id", temporadaId)
        .single();

      if (temporada && !temporada.codigo && situacao === "pago") {
        const codigo = await proximoCodigo(auth.db);
        await auth.db
          .from("temporadas")
          .update({
            codigo,
            matricula: codigo,
            situacao: "ativa",
            data_pagamento: dataPagamento,
          })
          .eq("id", temporadaId);

        await garantirTitularParticipante(auth.db, {
          ...temporada,
          matricula: codigo,
        });
      } else if (temporada && situacao === "pago" && temporada.situacao === "pendente") {
        await auth.db
          .from("temporadas")
          .update({ situacao: "ativa", data_pagamento: dataPagamento })
          .eq("id", temporadaId);
      }

      if (situacao === "pago" && temporada) {
        if (temporada.codigo || temporada.matricula) {
          await registrarAvisoPagamentoTemporada(auth.db, temporada, atualizada, auth.user.id);
        } else {
          // A primeira parcela paga pode gerar a matrícula TE neste mesmo fluxo.
          const { data: temporadaAtualizada } = await auth.db
            .from("temporadas")
            .select("id,codigo,matricula,responsavel_nome")
            .eq("id", temporadaId)
            .maybeSingle();
          await registrarAvisoPagamentoTemporada(auth.db, temporadaAtualizada || temporada, atualizada, auth.user.id);
        }
      }

      return NextResponse.json({
        ok: true,
        movimentacao_id: movimentacaoId,
        situacao,
        message: movimentacaoId
          ? "Pagamento confirmado e lançado no Financeiro."
          : "Pagamento registrado em compensação.",
      });
    }

    if (acao === "editar") {
      const temporadaId = String(body.temporada_id || "").trim();
      const responsavelNome = String(body.responsavel_nome || "").trim();
      const inicio = String(body.inicio || "");
      const fim = String(body.fim || "");

      if (!temporadaId || !responsavelNome || !inicio || !fim) {
        return jsonError("Temporada, responsável e período são obrigatórios.");
      }
      if (fim < inicio) return jsonError("A data final não pode ser anterior à inicial.");

      const { data: atualizada, error } = await auth.db
        .from("temporadas")
        .update({
          responsavel_nome: responsavelNome,
          responsavel_cpf: body.responsavel_cpf ? String(body.responsavel_cpf).replace(/\D/g, "").slice(0, 11) : null,
          responsavel_telefone: body.responsavel_telefone ? String(body.responsavel_telefone).trim() : null,
          responsavel_email: body.responsavel_email ? String(body.responsavel_email).trim() : null,
          inicio,
          fim,
          observacoes: body.observacoes ? String(body.observacoes) : null,
        })
        .eq("id", temporadaId)
        .select("*")
        .single();

      if (error) throw error;
      await garantirTitularParticipante(auth.db, atualizada);

      return NextResponse.json({ ok: true, temporada: atualizada });
    }

    if (acao === "adicionar_participante") {
      const temporadaId = String(body.temporada_id || "").trim();
      const nome = String(body.nome || "").trim();

      if (!temporadaId || !nome) return jsonError("Temporada e nome do participante são obrigatórios.");

      const { data: temporada, error: erroTemporada } = await auth.db
        .from("temporadas")
        .select("id,tipo,situacao,codigo,matricula")
        .eq("id", temporadaId)
        .maybeSingle();

      if (erroTemporada) throw erroTemporada;
      if (!temporada) return jsonError("Temporada não encontrada.", 404);
      if (temporada.tipo !== "temporada_familiar") {
        return jsonError("Somente temporadas familiares possuem dependentes adicionais.");
      }

      const codigo = String(temporada.codigo || temporada.matricula || "").trim().toUpperCase();
      const matricula = codigo && temporada.situacao === "ativa"
        ? await proximaMatriculaParticipante(auth.db, temporadaId, codigo)
        : null;

      const { data: participante, error } = await auth.db
        .from("temporadas_participantes")
        .insert({
          temporada_id: temporadaId,
          socio_id: null,
          nome,
          cpf: body.cpf ? String(body.cpf).replace(/\D/g, "").slice(0, 11) : null,
          telefone: body.telefone ? String(body.telefone).trim() : null,
          parentesco: body.parentesco ? String(body.parentesco).trim() : null,
          papel: "dependente",
          matricula,
        })
        .select("*")
        .single();

      if (error) throw error;
      return NextResponse.json({ ok: true, participante });
    }

    if (acao === "atualizar_foto_participante") {
      const temporadaId = String(body.temporada_id || "").trim();
      const participanteId = String(body.participante_id || "").trim();
      const fotoUrl = String(body.foto_url || "").trim();
      if (!temporadaId || !participanteId || !fotoUrl) return jsonError("Temporada, participante e foto são obrigatórios.");
      if (!/^https:\/\//i.test(fotoUrl)) return jsonError("URL da foto inválida.");
      const { data, error } = await auth.db
        .from("temporadas_participantes")
        .update({ foto_url: fotoUrl })
        .eq("id", participanteId)
        .eq("temporada_id", temporadaId)
        .select("id,temporada_id,nome,matricula,foto_url")
        .maybeSingle();
      if (error) throw error;
      if (!data) return jsonError("Participante não encontrado nesta temporada.", 404);
      return NextResponse.json({ ok: true, participante: data });
    }

    if (acao === "atualizar_exame_participante") {
      const temporadaId = String(body.temporada_id || "").trim();
      const participanteId = String(body.participante_id || "").trim();
      const validade = body.exame_medico_validade ? String(body.exame_medico_validade).slice(0, 10) : null;
      if (!temporadaId || !participanteId) return jsonError("Temporada e participante são obrigatórios.");
      if (validade && !/^\d{4}-\d{2}-\d{2}$/.test(validade)) return jsonError("Data de validade do exame inválida.");
      const { data, error } = await auth.db
        .from("temporadas_participantes")
        .update({ exame_medico_validade: validade })
        .eq("id", participanteId)
        .eq("temporada_id", temporadaId)
        .select("id,temporada_id,nome,matricula,exame_medico_validade")
        .maybeSingle();
      if (error) throw error;
      if (!data) return jsonError("Participante não encontrado nesta temporada.", 404);
      return NextResponse.json({ ok: true, participante: data });
    }

    if (acao === "remover_participante") {
      const temporadaId = String(body.temporada_id || "").trim();
      const participanteId = String(body.participante_id || "").trim();

      const { data: participante, error: erroBusca } = await auth.db
        .from("temporadas_participantes")
        .select("id,papel")
        .eq("id", participanteId)
        .eq("temporada_id", temporadaId)
        .maybeSingle();

      if (erroBusca) throw erroBusca;
      if (!participante) return jsonError("Participante não encontrado.", 404);
      if (participante.papel === "titular") return jsonError("O responsável não pode ser removido.");

      const { error } = await auth.db
        .from("temporadas_participantes")
        .delete()
        .eq("id", participanteId)
        .eq("temporada_id", temporadaId);

      if (error) throw error;
      return NextResponse.json({ ok: true });
    }

    if (acao === "gerar_carteirinhas") {
      const temporadaId = String(body.temporada_id || "").trim();

      const { data: temporada, error: erroTemporada } = await auth.db
        .from("temporadas")
        .select("*")
        .eq("id", temporadaId)
        .maybeSingle();

      if (erroTemporada) throw erroTemporada;
      if (!temporada) return jsonError("Temporada não encontrada.", 404);
      if (temporada.situacao !== "ativa" || !temporada.codigo) {
        return jsonError("A temporada precisa estar ativa e paga para gerar carteirinhas.");
      }

      await garantirTitularParticipante(auth.db, temporada);

      const { data: dependentes, error: erroDependentes } = await auth.db
        .from("temporadas_participantes")
        .select("*")
        .eq("temporada_id", temporadaId)
        .eq("papel", "dependente")
        .order("created_at", { ascending: true });

      if (erroDependentes) throw erroDependentes;

      for (const participante of dependentes || []) {
        if (!participante.matricula) {
          const matricula = await proximaMatriculaParticipante(auth.db, temporadaId, temporada.codigo);
          const { error } = await auth.db
            .from("temporadas_participantes")
            .update({ matricula })
            .eq("id", participante.id);
          if (error) throw error;
        }
      }

      const { data: participantes, error: erroFinal } = await auth.db
        .from("temporadas_participantes")
        .select("*")
        .eq("temporada_id", temporadaId)
        .order("papel", { ascending: true })
        .order("created_at", { ascending: true });

      if (erroFinal) throw erroFinal;

      return NextResponse.json({
        ok: true,
        codigo: temporada.codigo,
        validade_inicio: temporada.inicio,
        validade_fim: temporada.fim,
        participantes: participantes || [],
      });
    }

    return jsonError("Ação não reconhecida.");
  } catch (error) {
    return jsonError(error instanceof Error ? error.message : "Erro interno no módulo de temporadas.", 500);
  }
}
