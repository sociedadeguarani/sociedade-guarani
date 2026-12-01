import { NextResponse } from "next/server";
import { exigirAdministrador, getServiceClient } from "@/lib/guaraniAuth";

export const dynamic = "force-dynamic";

function erro(message: string, status = 400) {
  return NextResponse.json({ error: message }, { status });
}

function competenciaAtual() {
  const p = new Intl.DateTimeFormat("en-CA", { timeZone: "America/Sao_Paulo", year: "numeric", month: "2-digit" }).formatToParts(new Date());
  return `${p.find(x => x.type === "year")?.value}-${p.find(x => x.type === "month")?.value}`;
}

function dataHoje() {
  return new Intl.DateTimeFormat("en-CA", { timeZone: "America/Sao_Paulo" }).format(new Date());
}

function formaMensalidade(valor: unknown) {
  const forma = String(valor || "").trim().toLowerCase().normalize("NFD").replace(/[\u0300-\u036f]/g, "").replace(/[\s-]+/g, "_");
  if (["pix", "boleto", "debito_em_conta", "dinheiro", "transferencia", "outro"].includes(forma)) return forma;
  if (forma.includes("sicredi") || forma.includes("banrisul") || forma === "bb" || forma.includes("banco_do_brasil")) return "debito_em_conta";
  return "outro";
}

function dataVencimento(inicio: string, meses: number) {
  const [ano, mes, dia] = inicio.split("-").map(Number);
  const base = new Date(Date.UTC(ano, mes - 1 + meses, 1));
  const ultimoDia = new Date(Date.UTC(base.getUTCFullYear(), base.getUTCMonth() + 1, 0)).getUTCDate();
  return `${base.getUTCFullYear()}-${String(base.getUTCMonth() + 1).padStart(2, "0")}-${String(Math.min(dia, ultimoDia)).padStart(2, "0")}`;
}

const BUCKET_COMPROVANTES = "comprovantes-financeiro";
const TIPOS_COMPROVANTE = new Set(["image/jpeg", "image/png", "image/webp", "application/pdf"]);
const FORMAS_PAGAMENTO = new Set(["pix", "dinheiro", "transferencia", "boleto", "debito_em_conta", "cheque", "cartao", "outro"]);

type ArquivoComprovante = { url: string; caminho: string };
type ParcelaVendaInput = {
  valor: number | string;
  data_vencimento: string;
  forma_pagamento: string;
  conta_bancaria_id?: string | null;
  recebido?: boolean;
  data_pagamento?: string | null;
};
type ParcelaVendaRow = {
  id: string;
  numero: number;
  valor: number;
  descricao?: string;
  data_vencimento: string;
  situacao?: string;
};
type ContratoVendaRow = {
  id: string;
  codigo: string;
  comprador_nome: string;
  socio_id: string;
};

async function salvarComprovante(db: ReturnType<typeof getServiceClient>, arquivo: File | null, identificador: string): Promise<ArquivoComprovante | null> {
  if (!arquivo || arquivo.size <= 0) return null;
  if (!TIPOS_COMPROVANTE.has(arquivo.type) || arquivo.size > 8 * 1024 * 1024) {
    throw new Error("Comprovante inválido. Envie JPG, PNG, WEBP ou PDF de até 8 MB.");
  }
  const { error: erroBucket } = await db.storage.getBucket(BUCKET_COMPROVANTES);
  if (erroBucket) {
    const criado = await db.storage.createBucket(BUCKET_COMPROVANTES, {
      public: true,
      fileSizeLimit: "8MB",
      allowedMimeTypes: [...TIPOS_COMPROVANTE],
    });
    if (criado.error && !/already exists/i.test(criado.error.message)) throw criado.error;
  }
  const extensao = arquivo.name.split(".").pop()?.toLowerCase().replace(/[^a-z0-9]/g, "") || "bin";
  const caminho = `vendas-titulos/${identificador}-${Date.now()}.${extensao}`;
  const upload = await db.storage.from(BUCKET_COMPROVANTES).upload(
    caminho,
    new Uint8Array(await arquivo.arrayBuffer()),
    { contentType: arquivo.type, upsert: false },
  );
  if (upload.error) throw upload.error;
  const { data } = db.storage.from(BUCKET_COMPROVANTES).getPublicUrl(caminho);
  return { url: data.publicUrl, caminho };
}

async function removerComprovante(db: ReturnType<typeof getServiceClient>, caminho: string | null | undefined) {
  if (caminho) await db.storage.from(BUCKET_COMPROVANTES).remove([caminho]);
}

async function criarMovimento(
  db: ReturnType<typeof getServiceClient>, parcela: ParcelaVendaRow, contrato: ContratoVendaRow,
  userId: string, contaId: string, forma: string, data: string,
  comprovanteUrl: string | null = null,
  opcoes: { valor?: number; origemTipo?: string; origemId?: string; descricao?: string } = {},
) {
  const origemTipo = opcoes.origemTipo || "venda_titulo_parcela";
  const origemId = opcoes.origemId || parcela.id;
  const { data: existente, error: buscaErro } = await db.from("movimentacoes_financeiras")
    .select("id,comprovante_url").eq("origem_tipo", origemTipo).eq("origem_id", origemId).maybeSingle();
  if (buscaErro) throw buscaErro;
  if (existente?.id) {
    if (comprovanteUrl && !existente.comprovante_url) {
      const { error } = await db.from("movimentacoes_financeiras")
        .update({ comprovante_url: comprovanteUrl }).eq("id", existente.id).is("comprovante_url", null);
      if (error) throw error;
    }
    return String(existente.id);
  }

  const { data: movimento, error } = await db.from("movimentacoes_financeiras").insert({
    conta_bancaria_id: contaId, conta_destino_id: null, grupo_transferencia: null,
    tipo: "entrada", categoria: "Venda de título",
    descricao: opcoes.descricao || `Venda de título — ${contrato.comprador_nome} — Parcela ${parcela.numero}`,
    valor: Number(opcoes.valor ?? parcela.valor), data_movimentacao: data, forma_pagamento: forma,
    origem_tipo: origemTipo, origem_id: origemId,
    socio_id: contrato.socio_id, dependente_id: null, created_by: userId,
    comprovante_url: comprovanteUrl,
    conciliado: false, data_conciliacao: null,
    observacoes: `Recebimento do contrato ${contrato.codigo}.`,
  }).select("id").single();
  if (error) throw error;
  return String(movimento.id);
}

export async function GET(request: Request) {
  const auth = await exigirAdministrador(request);
  if ("error" in auth) return erro(String(auth.error || "Acesso não autorizado."), auth.status ?? 401);
  const db = getServiceClient();
  try {
    const [contratosResult, sociosResult, contasResult] = await Promise.all([
      db.from("vendas_titulos").select("*,parcelas:vendas_titulos_parcelas(*,recebimentos:vendas_titulos_recebimentos(*))").order("created_at", { ascending: false }),
      db.from("socios").select("id,nome,matricula,cpf,possui_mensalidade,valor_mensalidade,dia_vencimento,tipo_pagamento,conta_bancaria_id,situacao,ativo").eq("ativo", true).order("nome"),
      db.from("contas_bancarias").select("id,nome,banco").eq("ativo", true).order("nome"),
    ]);
    if (contratosResult.error) throw contratosResult.error;
    if (sociosResult.error) throw sociosResult.error;
    if (contasResult.error) throw contasResult.error;

    return NextResponse.json({
      contratos: contratosResult.data || [], socios: sociosResult.data || [],
      contas: contasResult.data || [],
      competencia_atual: competenciaAtual(),
    });
  } catch (e) {
    return erro(e instanceof Error ? e.message : "Erro ao carregar vendas de títulos.", 500);
  }
}

export async function POST(request: Request) {
  const auth = await exigirAdministrador(request);
  if ("error" in auth) return erro(String(auth.error || "Acesso não autorizado."), auth.status ?? 401);
  const db = getServiceClient();
  let arquivo: File | null = null;
  let caminhoComprovante: string | null = null;
  try {
    const contentType = request.headers.get("content-type") || "";
    let body: Record<string, unknown>;
    if (contentType.includes("multipart/form-data")) {
      const form = await request.formData();
      body = JSON.parse(String(form.get("dados") || "{}"));
      const valorArquivo = form.get("comprovante");
      arquivo = valorArquivo instanceof File && valorArquivo.size > 0 ? valorArquivo : null;
    } else {
      body = await request.json();
    }

    const acao = String(body.acao || "criar");
    if (acao === "criar") {
      const socioId = String(body.socio_id || "");
      const valorTotal = Number(body.valor_total);
      const quantidade = Number(body.quantidade_parcelas || 1);
      const inicio = String(body.primeiro_vencimento || dataHoje());
      const registrarEntrada = body.registrar_entrada === true;
      const contaEntradaId = String(body.conta_entrada_id || "");
      const formaEntrada = String(body.forma_entrada || "pix");
      const dataEntrada = String(body.data_entrada || dataHoje());
      const recebimentosEntrada = Array.isArray(body.recebimentos_entrada) ? body.recebimentos_entrada as Array<{valor:number|string;forma_pagamento:string;conta_bancaria_id:string}> : [];
      const valores: ParcelaVendaInput[] = Array.isArray(body.parcelas) ? body.parcelas as ParcelaVendaInput[] : [];
      if (!socioId || !Number.isFinite(valorTotal) || valorTotal <= 0 || !Number.isInteger(quantidade) || quantidade < 1 || quantidade > 10) {
        return erro("Informe associado, valor total e quantidade de parcelas válida (até 10 parcelas).");
      }
      if (registrarEntrada && (!/^\d{4}-\d{2}-\d{2}$/.test(dataEntrada) || recebimentosEntrada.length === 0)) {
        return erro("Informe a data e ao menos uma forma de pagamento para registrar a entrada.");
      }
      if (!registrarEntrada && arquivo) return erro("Anexe o comprovante somente quando registrar a entrada como recebida.");

      const { data: socio, error: socioError } = await db.from("socios")
        .select("id,nome,matricula,cpf,possui_mensalidade,valor_mensalidade,dia_vencimento,tipo_pagamento,conta_bancaria_id,ativo")
        .eq("id", socioId).maybeSingle();
      if (socioError) throw socioError;
      if (!socio || socio.ativo === false) return erro("Associado não encontrado ou inativo.", 404);

      const soma = valores.reduce((acc, p) => acc + Number(p.valor || 0), 0);
      if (valores.length !== quantidade || valores.some((p) =>
        !Number.isFinite(Number(p.valor)) || Number(p.valor) <= 0 ||
        !FORMAS_PAGAMENTO.has(String(p.forma_pagamento || "")) ||
        !/^\d{4}-\d{2}-\d{2}$/.test(String(p.data_vencimento || ""))
      ) || Math.abs(soma - valorTotal) > 0.01) {
        return erro("Confira valores, vencimentos e formas de pagamento. As parcelas precisam somar exatamente o valor total do título.");
      }
      if (registrarEntrada) {
        const somaEntrada = recebimentosEntrada.reduce((s, item) => s + Number(item.valor || 0), 0);
        if (recebimentosEntrada.some(item => !Number.isFinite(Number(item.valor)) || Number(item.valor) <= 0 || !FORMAS_PAGAMENTO.has(String(item.forma_pagamento || "")) || !String(item.conta_bancaria_id || "")) || Math.abs(somaEntrada - Number(valores[0]?.valor || 0)) > 0.01) return erro("As formas de pagamento devem ter valores válidos e somar exatamente o valor da entrada.");
        const idsContas = [...new Set(recebimentosEntrada.map(item => String(item.conta_bancaria_id)))];
        const { data: contasValidas, error: contasErro } = await db.from("contas_bancarias").select("id,ativo").in("id", idsContas);
        if (contasErro) throw contasErro;
        if (idsContas.some(id => !contasValidas?.some(conta => conta.id === id && conta.ativo !== false))) return erro("Uma das contas/caixas informadas não foi encontrada ou está inativa.");
      }

      const hoje = dataHoje();
      const comp = competenciaAtual();
      // A coluna mensalidades.competencia é do tipo DATE; gravamos o primeiro
      // dia do mês, mantendo YYYY-MM apenas para textos e mensagens.
      const competenciaData = `${comp}-01`;
      const codigo = `VT-${Date.now().toString().slice(-8)}`;
      const { data: contrato, error: contratoError } = await db.from("vendas_titulos").insert({
        codigo, socio_id: socioId, comprador_nome: socio.nome, comprador_cpf: socio.cpf || null,
        valor_total: valorTotal, quantidade_parcelas: quantidade, data_contratacao: hoje,
        situacao: "ativo", observacoes: String(body.observacoes || "").trim() || null,
        created_by: auth.usuario.id,
      }).select("*").single();
      if (contratoError) throw contratoError;

      const parcelas = valores.map((p, i) => ({
        venda_titulo_id: contrato.id, numero: i + 1, descricao: i === 0 ? "Entrada" : `Parcela ${i + 1}`,
        valor: Number(p.valor), data_vencimento: String(p.data_vencimento || dataVencimento(inicio, i)),
        situacao: p.recebido === true && i === 0 ? "pago" : "em_aberto",
        data_pagamento: p.recebido === true && i === 0 ? String(p.data_pagamento || dataEntrada) : null,
        forma_pagamento: String(p.forma_pagamento || (i === 0 ? formaEntrada : "boleto")),
        conta_bancaria_id: p.conta_bancaria_id ? String(p.conta_bancaria_id) : (i === 0 && registrarEntrada && contaEntradaId ? contaEntradaId : null),
        movimentacao_id: null,
      }));
      const { data: parcelasCriadas, error: parcelasError } = await db.from("vendas_titulos_parcelas").insert(parcelas).select("*");
      if (parcelasError) {
        await db.from("vendas_titulos").delete().eq("id", contrato.id);
        throw parcelasError;
      }

      // Cada forma de pagamento da entrada gera uma receita independente no Financeiro.
      if (registrarEntrada) {
        const parcelaEntrada = ((parcelasCriadas || []) as ParcelaVendaRow[]).find((p) => Number(p.numero) === 1);
        if (!parcelaEntrada) throw new Error("A parcela de entrada não foi criada.");
        const movimentosCriados: string[] = [];
        const recebimentosCriados: string[] = [];
        try {
          const comprovante = await salvarComprovante(db, arquivo, `entrada-${contrato.id}`);
          caminhoComprovante = comprovante?.caminho || null;
          for (const item of recebimentosEntrada) {
            const { data: recebimento, error: recebimentoErro } = await db.from("vendas_titulos_recebimentos").insert({
              parcela_id: parcelaEntrada.id, valor: Number(item.valor), forma_pagamento: item.forma_pagamento,
              conta_bancaria_id: item.conta_bancaria_id, data_pagamento: dataEntrada,
              comprovante_url: comprovante?.url || null, created_by: auth.usuario.id,
            }).select("id").single();
            if (recebimentoErro) throw recebimentoErro;
            recebimentosCriados.push(String(recebimento.id));
            const movimentoId = await criarMovimento(
              db, parcelaEntrada, contrato as ContratoVendaRow, auth.usuario.id, item.conta_bancaria_id,
              item.forma_pagamento, dataEntrada, comprovante?.url || null,
              { valor: Number(item.valor), origemTipo: "venda_titulo_recebimento", origemId: String(recebimento.id),
                descricao: `Venda de título — ${contrato.comprador_nome} — Entrada (${item.forma_pagamento})` },
            );
            movimentosCriados.push(movimentoId);
            const { error: vinculoErro } = await db.from("vendas_titulos_recebimentos")
              .update({ movimentacao_id: movimentoId }).eq("id", recebimento.id);
            if (vinculoErro) throw vinculoErro;
          }
          const { error: parcelaErro } = await db.from("vendas_titulos_parcelas").update({
            situacao: "pago", data_pagamento: dataEntrada,
            forma_pagamento: recebimentosEntrada.length === 1 ? recebimentosEntrada[0].forma_pagamento : "outro",
            conta_bancaria_id: recebimentosEntrada.length === 1 ? recebimentosEntrada[0].conta_bancaria_id : null,
            movimentacao_id: null,
          }).eq("id", parcelaEntrada.id);
          if (parcelaErro) throw parcelaErro;
        } catch (financeiroError) {
          if (movimentosCriados.length) await db.from("movimentacoes_financeiras").delete().in("id", movimentosCriados);
          if (recebimentosCriados.length) await db.from("vendas_titulos_recebimentos").delete().in("id", recebimentosCriados);
          await db.from("movimentacoes_financeiras").delete().eq("origem_tipo", "venda_titulo_parcela").eq("origem_id", parcelaEntrada.id);
          await db.from("vendas_titulos_parcelas").delete().eq("venda_titulo_id", contrato.id);
          await db.from("vendas_titulos").delete().eq("id", contrato.id);
          await removerComprovante(db, caminhoComprovante);
          throw financeiroError;
        }
      }

      // A mensalidade começa na competência vigente. Se já existir, não duplica.
      try {
        if (socio.possui_mensalidade === true && Number(socio.valor_mensalidade || 0) > 0) {
          const { data: mensalidadeExistente, error: mensalidadeBuscaError } = await db.from("mensalidades")
            .select("id").eq("socio_id", socioId).eq("competencia", competenciaData).is("dependente_id", null).maybeSingle();
          if (mensalidadeBuscaError) throw mensalidadeBuscaError;
          if (!mensalidadeExistente) {
            const dia = Math.min(28, Math.max(1, Number(socio.dia_vencimento || 10)));
            const { error: mensalidadeInsertError } = await db.from("mensalidades").insert({
              socio_id: socioId, competencia: competenciaData, valor: Number(socio.valor_mensalidade),
              valor_base: Number(socio.valor_mensalidade), tarifa_pagamento: 0, multa: 0, juros: 0,
              desconto: 0, total_cobrado: Number(socio.valor_mensalidade), dias_atraso: 0,
              data_vencimento: `${comp}-` + String(dia).padStart(2, "0"),
              situacao: "em_aberto", tipo_pagamento: formaMensalidade(socio.tipo_pagamento),
              conta_pagadora_id: socio.conta_bancaria_id || null,
              observacoes: `Mensalidade da competência ${comp} iniciada pela venda do título ${codigo}.`,
            });
            if (mensalidadeInsertError) throw mensalidadeInsertError;
          }
        }
      } catch (mensalidadeError) {
        const primeiraParcela = ((parcelasCriadas || []) as ParcelaVendaRow[]).find((p) => Number(p.numero) === 1);
        if (registrarEntrada && primeiraParcela?.id) {
          const { data: recebimentosFalhos } = await db.from("vendas_titulos_recebimentos")
            .select("id,movimentacao_id").eq("parcela_id", primeiraParcela.id);
          const movimentoIds = (recebimentosFalhos || []).map(item => item.movimentacao_id).filter(Boolean);
          if (movimentoIds.length) await db.from("movimentacoes_financeiras").delete().in("id", movimentoIds);
          await db.from("movimentacoes_financeiras").delete()
            .eq("origem_tipo", "venda_titulo_parcela").eq("origem_id", primeiraParcela.id);
          await db.from("vendas_titulos_recebimentos").delete().eq("parcela_id", primeiraParcela.id);
        }
        await db.from("vendas_titulos_parcelas").delete().eq("venda_titulo_id", contrato.id);
        await db.from("vendas_titulos").delete().eq("id", contrato.id);
        await removerComprovante(db, caminhoComprovante);
        throw mensalidadeError;
      }
      return NextResponse.json({
        ok: true, contrato,
        message: registrarEntrada
          ? `Venda ${codigo} cadastrada. Entrada de ${Number(valores[0].valor).toLocaleString("pt-BR", { style: "currency", currency: "BRL" })} lançada no Financeiro em ${recebimentosEntrada.length} recebimento(s).`
          : `Venda ${codigo} cadastrada com a entrada em aberto. Mensalidade da competência ${comp} verificada.`,
      });
    }

    if (acao === "atualizar_vencimentos") {
      const vendaTituloId = String(body.venda_titulo_id || "");
      const vencimentosRaw = Array.isArray(body.vencimentos) ? body.vencimentos : [];
      if (!vendaTituloId || vencimentosRaw.length === 0) {
        return erro("Informe a venda e ao menos uma data de vencimento para atualizar.");
      }

      const vencimentos = vencimentosRaw.map((item) => {
        const registro = item && typeof item === "object" ? item as Record<string, unknown> : {};
        return { parcela_id: String(registro.parcela_id || ""), data_vencimento: String(registro.data_vencimento || "") };
      });
      const ids = vencimentos.map((item) => item.parcela_id);
      const dataValida = (valor: string) => {
        if (!/^\d{4}-\d{2}-\d{2}$/.test(valor)) return false;
        const data = new Date(`${valor}T00:00:00.000Z`);
        return Number.isFinite(data.getTime()) && data.toISOString().slice(0, 10) === valor;
      };
      if (vencimentos.some((item) => !item.parcela_id || !dataValida(item.data_vencimento)) || new Set(ids).size !== ids.length) {
        return erro("Confira as datas informadas. Cada parcela deve ter uma data válida e única.");
      }

      const { data: contrato, error: contratoError } = await db.from("vendas_titulos")
        .select("id,situacao").eq("id", vendaTituloId).maybeSingle();
      if (contratoError) throw contratoError;
      if (!contrato) return erro("Venda de título não encontrada.", 404);
      if (["cancelado", "cancelada"].includes(String(contrato.situacao || "").toLowerCase())) {
        return erro("Não é possível alterar vencimentos de uma venda cancelada.", 409);
      }

      const { data: parcelasContrato, error: parcelasError } = await db.from("vendas_titulos_parcelas")
        .select("id").eq("venda_titulo_id", vendaTituloId);
      if (parcelasError) throw parcelasError;
      const idsPermitidos = new Set((parcelasContrato || []).map((item) => String(item.id)));
      if (ids.some((id) => !idsPermitidos.has(id))) {
        return erro("Uma ou mais parcelas não pertencem a esta venda.", 409);
      }

      for (const item of vencimentos) {
        const { error: atualizacaoError } = await db.from("vendas_titulos_parcelas")
          .update({ data_vencimento: item.data_vencimento })
          .eq("id", item.parcela_id).eq("venda_titulo_id", vendaTituloId);
        if (atualizacaoError) throw atualizacaoError;
      }

      return NextResponse.json({
        ok: true,
        message: "Datas de vencimento atualizadas. Os recebimentos e lançamentos já registrados no Financeiro foram preservados.",
      });
    }

    if (acao === "baixar_parcela") {
      const parcelaId = String(body.parcela_id || "");
      const contaId = String(body.conta_bancaria_id || "");
      const forma = String(body.forma_pagamento || "pix");
      const data = String(body.data_pagamento || dataHoje());
      if (!parcelaId || !contaId || !FORMAS_PAGAMENTO.has(forma) || !/^\d{4}-\d{2}-\d{2}$/.test(data)) {
        return erro("Informe parcela, conta/banco, forma de pagamento e data válida.");
      }
      const { data: conta, error: contaError } = await db.from("contas_bancarias")
        .select("id,ativo").eq("id", contaId).maybeSingle();
      if (contaError) throw contaError;
      if (!conta || conta.ativo === false) return erro("Conta de recebimento não encontrada ou inativa.");
      const { data: parcela, error: parcelaError } = await db.from("vendas_titulos_parcelas")
        .select("*").eq("id", parcelaId).maybeSingle();
      if (parcelaError) throw parcelaError;
      if (!parcela) return erro("Parcela não encontrada.", 404);
      if (parcela.situacao === "pago") return erro("Esta parcela já está paga.", 409);
      const { data: contrato, error: contratoError } = await db.from("vendas_titulos")
        .select("*").eq("id", parcela.venda_titulo_id).single();
      if (contratoError) throw contratoError;

      let comprovante: ArquivoComprovante | null = null;
      try {
        comprovante = await salvarComprovante(db, arquivo, `parcela-${parcela.id}`);
        const { data: atualizada, error: updateError } = await db.from("vendas_titulos_parcelas")
          .update({ situacao: "pago", data_pagamento: data, forma_pagamento: forma, conta_bancaria_id: contaId })
          .eq("id", parcelaId).neq("situacao", "pago").select("*").maybeSingle();
        if (updateError) throw updateError;
        if (!atualizada) {
          await removerComprovante(db, comprovante?.caminho);
          return erro("Esta parcela já foi baixada. Atualize a tela.", 409);
        }
        try {
          const movimentoId = await criarMovimento(db, atualizada as ParcelaVendaRow, contrato as ContratoVendaRow, auth.usuario.id, contaId, forma, data, comprovante?.url || null);
          const { error: vinculoErro } = await db.from("vendas_titulos_parcelas").update({ movimentacao_id: movimentoId }).eq("id", parcelaId);
          if (vinculoErro) throw vinculoErro;
          const { count: abertas, error: abertasError } = await db.from("vendas_titulos_parcelas")
            .select("id", { count: "exact", head: true })
            .eq("venda_titulo_id", contrato.id).neq("situacao", "pago").neq("situacao", "cancelado");
          if (abertasError) throw abertasError;
          if ((abertas || 0) === 0) {
            const { error: quitarError } = await db.from("vendas_titulos").update({ situacao: "quitado" }).eq("id", contrato.id);
            if (quitarError) throw quitarError;
          }
        } catch (financeiroError) {
          await db.from("movimentacoes_financeiras").delete()
            .eq("origem_tipo", "venda_titulo_parcela").eq("origem_id", parcelaId);
          await db.from("vendas_titulos_parcelas").update({ situacao: "em_aberto", data_pagamento: null, forma_pagamento: null, conta_bancaria_id: null, movimentacao_id: null }).eq("id", parcelaId);
          throw financeiroError;
        }
      } catch (e) {
        await removerComprovante(db, comprovante?.caminho);
        throw e;
      }
      return NextResponse.json({ ok: true, message: "Parcela recebida e lançada no Financeiro." });
    }
    return erro("Ação não reconhecida.");
  } catch (e) {
    // Supabase/PostgREST pode retornar erros como objetos simples, não como Error.
    // Registrar o objeto completo no log do servidor para diagnóstico no Vercel,
    // sem expor detalhes internos do banco ao navegador.
    console.error("[api/venda-titulos][POST] Falha ao processar venda:", e);
    return erro("Erro ao processar venda de título. Consulte os logs do servidor para identificar a causa.", 500);
  }
}
