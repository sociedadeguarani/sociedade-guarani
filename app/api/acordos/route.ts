import { NextResponse } from "next/server";
import { exigirAdministrador, getServiceClient } from "@/lib/guaraniAuth";

export const dynamic = "force-dynamic";

const FORMAS = new Set(["pix", "cheque", "debito_em_conta", "boleto", "dinheiro", "transferencia", "cartao", "outro"]);
const FORMAS_ENTRADA = new Set(["pix", "cheque", "debito_em_conta", "dinheiro"]);
const hojeBrasil = () => new Intl.DateTimeFormat("en-CA", { timeZone: "America/Sao_Paulo" }).format(new Date());
const erro = (message: string, status = 400) => NextResponse.json({ error: message }, { status });

type ParcelaInput = { valor: number; data_vencimento: string };
type OutraDividaInput = { descricao: string; valor: number };
type CompetenciaFuturaInput = { competencia: string; valor: number; data_vencimento: string };

export async function GET(request: Request) {
  const auth = await exigirAdministrador(request);
  if ("error" in auth) return erro(String(auth.error || "Acesso não autorizado."), auth.status ?? 401);
  try {
    const db = getServiceClient();
    const [socios, mensalidades, contas, acordos] = await Promise.all([
      db.from("socios").select("id,nome,matricula,cpf,ativo,possui_mensalidade,valor_mensalidade").eq("ativo", true).order("nome"),
      db.from("mensalidades").select("id,socio_id,dependente_id,competencia,valor,total_cobrado,data_vencimento,situacao").in("situacao", ["em_aberto", "em_atraso"]).order("data_vencimento"),
      db.from("contas_bancarias").select("id,nome,banco,ativo").eq("ativo", true).order("nome"),
      db.from("acordos_mensalidades").select("id,socio_id,situacao,valor_total,valor_entrada,quantidade_parcelas,data_acordo,entrada_recebida,data_entrada,forma_entrada,conta_entrada_id,movimentacao_entrada_id,observacoes").in("situacao", ["ativo", "concluido", "cancelado"]).order("created_at", { ascending: false }),
    ]);
    const falha = socios.error || mensalidades.error || contas.error || acordos.error;
    if (falha) throw falha;
    const ativos = new Set((acordos.data || []).filter((a) => a.situacao === "ativo").map((a) => String(a.id)));
    const [itens, competenciasFuturas, parcelas, outrosItens] = await Promise.all([
      db.from("acordos_mensalidades_itens").select("id,mensalidade_id,acordo_id,valor_original,ativo"),
      db.from("acordos_mensalidades_competencias").select("id,socio_id,competencia,acordo_id,valor_original,data_vencimento,ativo").eq("ativo", true),
      db.from("acordos_mensalidades_parcelas").select("*").order("numero"),
      db.from("acordos_mensalidades_outros_itens").select("*"),
    ]);
    if (itens.error) throw itens.error;
    if (competenciasFuturas.error) throw competenciasFuturas.error;
    if (parcelas.error) throw parcelas.error;
    if (outrosItens.error) throw outrosItens.error;
    const socioPorId = new Map((socios.data || []).map((s) => [String(s.id), s]));
    const emAcordo = new Set((itens.data || []).filter((i) => ativos.has(String(i.acordo_id))).map((i) => String(i.mensalidade_id)));
    const pendencias = (mensalidades.data || []).filter((m) => !emAcordo.has(String(m.id))).map((m) => ({
      ...m, socio: socioPorId.get(String(m.socio_id)) || null,
      valor: Number(m.total_cobrado ?? m.valor ?? 0),
    }));
    const acordosComDetalhes = (acordos.data || []).map((a) => ({
      ...a,
      parcelas: (parcelas.data || []).filter((p) => String(p.acordo_id) === String(a.id)),
      mensalidades: (itens.data || []).filter((i) => String(i.acordo_id) === String(a.id)),
      competencias_futuras: (competenciasFuturas.data || []).filter((i) => String(i.acordo_id) === String(a.id)),
      outras_dividas: (outrosItens.data || []).filter((i) => String(i.acordo_id) === String(a.id)),
    }));
    return NextResponse.json({ socios: socios.data || [], mensalidades: pendencias, contas: contas.data || [], acordos: acordosComDetalhes, competencias_futuras: competenciasFuturas.data || [] });
  } catch (e) {
    console.error("[api/acordos][GET]", e);
    return erro("Não foi possível carregar os dados dos acordos.", 500);
  }
}

export async function POST(request: Request) {
  const auth = await exigirAdministrador(request);
  if ("error" in auth) return erro(String(auth.error || "Acesso não autorizado."), auth.status ?? 401);
  const db = getServiceClient();
  try {
    const body = await request.json();
    const socioId = String(body.socio_id || "");
    const ids = Array.isArray(body.mensalidade_ids) ? [...new Set(body.mensalidade_ids.map(String))] : [];
    const competenciasFuturas: CompetenciaFuturaInput[] = Array.isArray(body.competencias_futuras) ? body.competencias_futuras as CompetenciaFuturaInput[] : [];
    const outrasDividas = Array.isArray(body.outras_dividas) ? (body.outras_dividas as OutraDividaInput[]).filter(d => String(d.descricao || "").trim() && Number(d.valor) > 0) : [];
    const entrada = Number(body.valor_entrada || 0);
    const total = Number(body.valor_total || 0);
    const parcelas = Array.isArray(body.parcelas) ? (body.parcelas as ParcelaInput[]).filter(p => Number(p.valor) > 0) : [];
    const formaEntrada = String(body.forma_entrada || "");
    const contaEntrada = String(body.conta_entrada_id || "");
    const formaParcelas = String(body.forma_parcelas || "boleto");
    const contaParcelas = String(body.conta_parcelas_id || "");
    const dataEntrada = String(body.data_entrada || hojeBrasil());
    const dataValida = (v: string) => /^\d{4}-\d{2}-\d{2}$/.test(v) && !Number.isNaN(Date.parse(v));
    if (!socioId || (ids.length === 0 && competenciasFuturas.length === 0 && outrasDividas.length === 0) || !Number.isFinite(total) || total <= 0 || !Number.isFinite(entrada) || !Number.isInteger(entrada) || entrada < 0 || entrada > total) return erro("Informe o sócio, as dívidas e os valores válidos.");
    if (Math.abs(parcelas.reduce((s, p) => s + Number(p.valor || 0), 0) - (total - entrada)) > 0.01 || parcelas.some(p => !Number.isFinite(Number(p.valor)) || Number(p.valor) <= 0 || !dataValida(String(p.data_vencimento)))) return erro("As parcelas devem somar o saldo do acordo e ter vencimentos válidos.");
    if (parcelas.some(p => String(p.data_vencimento) < hojeBrasil())) return erro("Não é permitido cadastrar parcelas com vencimento anterior a hoje. Informe hoje ou uma data futura.");
    if (competenciasFuturas.some((c) => String(c.competencia) !== "2026-12-01" || !Number.isFinite(Number(c.valor)) || Number(c.valor) <= 0 || !dataValida(String(c.data_vencimento)))) return erro("A competência futura deve ser dezembro/2026, com valor e vencimento válidos.");
    if (competenciasFuturas.length > 1) return erro("Dezembro/2026 pode ser incluído somente uma vez no acordo.");
    if (entrada > 0 && !dataValida(dataEntrada)) return erro("Informe uma data válida para vencimento ou recebimento da entrada.");
    if (entrada > 0 && (!contaEntrada || !FORMAS_ENTRADA.has(formaEntrada))) return erro("Informe a conta e a forma de pagamento da entrada.");
    if (parcelas.length > 0 && (!contaParcelas || !FORMAS.has(formaParcelas))) return erro("Informe a conta e uma forma de pagamento válida para as parcelas.");
    const contasNecessarias = [...new Set([...(entrada > 0 ? [contaEntrada] : []), ...(parcelas.length ? [contaParcelas] : [])])];
    if (contasNecessarias.length) {
      const { data: contasValidas, error: contasErr } = await db.from("contas_bancarias").select("id,ativo").in("id", contasNecessarias);
      if (contasErr) throw contasErr;
      if ((contasValidas || []).length !== contasNecessarias.length || (contasValidas || []).some(c => c.ativo === false)) return erro("Uma das contas selecionadas está inválida ou inativa.");
    }
    const { data: socio, error: socioErr } = await db.from("socios").select("id,nome,ativo").eq("id", socioId).maybeSingle();
    if (socioErr) throw socioErr;
    if (!socio || socio.ativo === false) return erro("Sócio não encontrado ou inativo.", 404);
    let selecionadas: Array<{id:string;socio_id:string;dependente_id:string|null;competencia:string;valor:number;total_cobrado:number|null;data_vencimento:string;situacao:string}> = [];
    if (ids.length) {
      const { data, error: mensalErr } = await db.from("mensalidades").select("id,socio_id,dependente_id,competencia,valor,total_cobrado,data_vencimento,situacao").in("id", ids);
      if (mensalErr) throw mensalErr;
      selecionadas = data || [];
      if (selecionadas.length !== ids.length || selecionadas.some(m => m.socio_id !== socioId || !["em_aberto", "em_atraso"].includes(String(m.situacao)))) return erro("Uma ou mais mensalidades não estão disponíveis para acordo. Atualize a tela.", 409);
      const { data: vinculos, error: vincErr } = await db.from("acordos_mensalidades_itens").select("mensalidade_id").eq("ativo", true).in("mensalidade_id", ids);
      if (vincErr) throw vincErr;
      if ((vinculos || []).length) return erro("Uma ou mais mensalidades já pertencem a um acordo ativo.", 409);
    }
    if (competenciasFuturas.length) {
      const { data: existentesFuturos, error: futurosErr } = await db.from("acordos_mensalidades_competencias").select("id").eq("socio_id", socioId).eq("competencia", "2026-12-01").eq("ativo", true);
      if (futurosErr) throw futurosErr;
      const { data: mensalidadeDezembro, error: mensalidadeDezembroErr } = await db.from("mensalidades").select("id").eq("socio_id", socioId).eq("competencia", "2026-12-01").limit(1);
      if (mensalidadeDezembroErr) throw mensalidadeDezembroErr;
      if ((existentesFuturos || []).length || (mensalidadeDezembro || []).length) return erro("Dezembro/2026 já foi gerado ou já está vinculado a outro acordo.", 409);
    }
    const { data: acordo, error: acordoErr } = await db.from("acordos_mensalidades").insert({
      socio_id: socioId, valor_total: total, valor_entrada: entrada,
      quantidade_parcelas: parcelas.length, observacoes: String(body.observacoes || "").trim() || null,
      situacao: entrada >= total && outrasDividas.length === 0 ? "concluido" : "ativo", created_by: auth.usuario.id,
    }).select("*").single();
    if (acordoErr) throw acordoErr;
    try {
      const vinculosInsert = (selecionadas || []).map(m => ({
        acordo_id: acordo.id, mensalidade_id: m.id,
        valor_original: Number(m.total_cobrado ?? m.valor ?? 0), ativo: true,
      }));
      if (vinculosInsert.length) {
        const { error: linkErr } = await db.from("acordos_mensalidades_itens").insert(vinculosInsert);
        if (linkErr) throw linkErr;
      }
      if (competenciasFuturas.length) {
        const { error: competenciaErr } = await db.from("acordos_mensalidades_competencias").insert(competenciasFuturas.map((c) => ({
          acordo_id: acordo.id, socio_id: socioId, competencia: "2026-12-01",
          valor_original: Number(c.valor), data_vencimento: String(c.data_vencimento), ativo: true,
        })));
        if (competenciaErr) throw competenciaErr;
      }
      if (outrasDividas.length) {
        const { error: outrasErr } = await db.from("acordos_mensalidades_outros_itens").insert(outrasDividas.map(d => ({ acordo_id: acordo.id, descricao: String(d.descricao).trim(), valor: Number(d.valor) })));
        if (outrasErr) throw outrasErr;
      }
      const parcelasParaCriar = parcelas.map((p, i) => ({
        acordo_id: acordo.id, numero: i + 1,
        descricao: "Parcela " + (i + 1), valor: Number(p.valor),
        data_vencimento: p.data_vencimento, situacao: "em_aberto",
        forma_pagamento: formaParcelas, conta_bancaria_id: contaParcelas,
      }));
      if (parcelasParaCriar.length) {
        const { error: parcErr } = await db.from("acordos_mensalidades_parcelas").insert(parcelasParaCriar);
        if (parcErr) throw parcErr;
      }
      if (entrada > 0) {
        const { data: conta, error: contaErr } = await db.from("contas_bancarias").select("id,ativo").eq("id", contaEntrada).maybeSingle();
        if (contaErr) throw contaErr;
        if (!conta || conta.ativo === false) throw new Error("Conta de recebimento inválida ou inativa.");
        const { data: movimento, error: movErr } = await db.from("movimentacoes_financeiras").insert({
          conta_bancaria_id: contaEntrada, conta_destino_id: null, tipo: "entrada",
          categoria: "Acordo de mensalidades", descricao: `Entrada de acordo — ${socio.nome}`,
          valor: entrada, data_movimentacao: dataEntrada, forma_pagamento: formaEntrada,
          origem_tipo: "acordo_mensalidades_entrada", origem_id: acordo.id,
          socio_id: socioId, dependente_id: null, created_by: auth.usuario.id,
          conciliado: false, observacoes: `Entrada do acordo ${acordo.numero || acordo.id}.`,
        }).select("id").single();
        if (movErr) throw movErr;
        const { error: updateErr } = await db.from("acordos_mensalidades").update({
          entrada_recebida: true, data_entrada: dataEntrada,
          forma_entrada: formaEntrada, conta_entrada_id: contaEntrada,
          movimentacao_entrada_id: movimento.id,
        }).eq("id", acordo.id);
        if (updateErr) throw updateErr;
      }
      // Quando a entrada quita todo o acordo, as mensalidades vinculadas
      // precisam deixar de aparecer como "Aguardando acordo" e passar a pagas.
      // O recebimento já foi lançado pela entrada; não criar movimentos por mensalidade.
      if (entrada >= total) {
        const idsMensalidades = selecionadas.map((m) => String(m.id));
        const { error: desativarVinculosErr } = await db.from("acordos_mensalidades_itens")
          .update({ ativo: false }).eq("acordo_id", acordo.id).eq("ativo", true);
        if (desativarVinculosErr) throw desativarVinculosErr;
        const { error: desativarCompetenciasErr } = await db.from("acordos_mensalidades_competencias")
          .update({ ativo: false }).eq("acordo_id", acordo.id).eq("ativo", true);
        if (desativarCompetenciasErr) throw desativarCompetenciasErr;
        if (idsMensalidades.length) {
          const { error: mensalidadesErr } = await db.from("mensalidades")
            .update({ situacao: "pago", data_pagamento: dataEntrada })
            .in("id", idsMensalidades)
            .in("situacao", ["em_aberto", "em_atraso"]);
          if (mensalidadesErr) throw mensalidadesErr;
        }
      }
      return NextResponse.json({ ok: true, acordo, message: "Acordo cadastrado." });
    } catch (e) {
      await db.from("movimentacoes_financeiras").delete().eq("origem_tipo", "acordo_mensalidades_entrada").eq("origem_id", acordo.id);
      await db.from("acordos_mensalidades_parcelas").delete().eq("acordo_id", acordo.id);
      await db.from("acordos_mensalidades_outros_itens").delete().eq("acordo_id", acordo.id);
      await db.from("acordos_mensalidades_itens").delete().eq("acordo_id", acordo.id);
      await db.from("acordos_mensalidades_competencias").delete().eq("acordo_id", acordo.id);
      await db.from("acordos_mensalidades").delete().eq("id", acordo.id);
      throw e;
    }
  } catch (e) {
    console.error("[api/acordos][POST]", e);
    return erro(e instanceof Error ? e.message : "Não foi possível cadastrar o acordo.", 500);
  }
}


export async function PATCH(request: Request) {
  const auth = await exigirAdministrador(request);
  if ("error" in auth) return erro(String(auth.error || "Acesso não autorizado."), auth.status ?? 401);
  const db = getServiceClient();
  try {
    const body = await request.json();
    if (body.acao === "editar") {
      const acordoId = String(body.acordo_id || "");
      const total = Number(body.valor_total);
      const entrada = Number(body.valor_entrada || 0);
      const parcelas = Array.isArray(body.parcelas) ? body.parcelas as ParcelaInput[] : [];
      const formaParcelas = String(body.forma_parcelas || "boleto");
      const contaParcelas = String(body.conta_parcelas_id || "");
      const formaEntrada = String(body.forma_entrada || "");
      const contaEntrada = String(body.conta_entrada_id || "");
      const dataEntrada = String(body.data_entrada || hojeBrasil());
      const observacoes = String(body.observacoes || "").trim() || null;
      const outrasDividas = Array.isArray(body.outras_dividas) ? (body.outras_dividas as OutraDividaInput[]).filter(d => String(d.descricao || "").trim() && Number(d.valor) > 0) : [];
      if (outrasDividas.some(d => !Number.isFinite(Number(d.valor)) || Number(d.valor) <= 0)) return erro("Confira os valores das outras dívidas.");
      const dataValida = (v: string) => /^\d{4}-\d{2}-\d{2}$/.test(v) && !Number.isNaN(Date.parse(v));
      if (!acordoId || !Number.isFinite(total) || total <= 0 || !Number.isFinite(entrada) || !Number.isInteger(entrada) || entrada < 0 ||
          parcelas.some(p => !Number.isFinite(Number(p.valor)) || Number(p.valor) <= 0 || !dataValida(String(p.data_vencimento)) || String(p.data_vencimento) < hojeBrasil()) ||
          !FORMAS.has(formaParcelas) || (parcelas.length > 0 && !contaParcelas)) return erro("Confira o total, a entrada, as parcelas e a conta de destino. O vencimento de cada parcela deve ser hoje ou uma data futura.");
      const { data: acordoEditar, error: acordoEditarErr } = await db.from("acordos_mensalidades")
        .select("id,socio_id,numero,situacao,valor_total,valor_entrada,quantidade_parcelas,entrada_recebida,data_entrada,forma_entrada,conta_entrada_id,movimentacao_entrada_id,observacoes")
        .eq("id", acordoId).maybeSingle();
      if (acordoEditarErr) throw acordoEditarErr;
      if (!acordoEditar || acordoEditar.situacao !== "ativo") return erro("Somente acordos ativos podem ser editados.", 409);
      const { data: parcelasAtuais, error: parcelasAtuaisErr } = await db.from("acordos_mensalidades_parcelas")
        .select("*").eq("acordo_id", acordoId).order("numero");
      if (parcelasAtuaisErr) throw parcelasAtuaisErr;
      const parcelasPagas = (parcelasAtuais || []).filter(p => p.situacao === "pago");
      const parcelasAbertas = (parcelasAtuais || []).filter(p => p.situacao === "em_aberto");
      const { data: outrasDividasAtuais, error: outrasDividasAtuaisErr } = await db.from("acordos_mensalidades_outros_itens").select("*").eq("acordo_id", acordoId);
      if (outrasDividasAtuaisErr) throw outrasDividasAtuaisErr;
      const valorParcelasPagas = parcelasPagas.reduce((s, p) => s + Number(p.valor || 0), 0);
      const entradaProtegida = Boolean(acordoEditar.entrada_recebida || acordoEditar.movimentacao_entrada_id);
      if (entradaProtegida && Math.abs(entrada - Number(acordoEditar.valor_entrada || 0)) > 0.009)
        return erro("A entrada já foi recebida e está protegida. Para corrigir um recebimento, faça o estorno financeiro correspondente antes de alterar o acordo.", 409);
      if (entrada + valorParcelasPagas > total)
        return erro("O valor total não pode ser menor que a entrada e as parcelas já recebidas.", 409);
      const totalOutrasDividas = outrasDividas.reduce((s, d) => s + Number(d.valor || 0), 0);
      const saldoEmAberto = total - entrada - valorParcelasPagas - totalOutrasDividas;
      if (saldoEmAberto < -0.009) return erro("O valor das outras dívidas, da entrada e dos recebimentos não pode ultrapassar o total negociado.");
      if (parcelas.reduce((s,p)=>s+Math.round(Number(p.valor || 0)*100),0) !== Math.round(saldoEmAberto*100))
        return erro("A soma das parcelas em aberto deve corresponder ao saldo restante do acordo.");
      if (saldoEmAberto > 0.009 && (!parcelas.length || !contaParcelas))
        return erro("Informe as parcelas e a conta de destino para o saldo em aberto.");
      if (entrada > 0 && !entradaProtegida && (!contaEntrada || !FORMAS_ENTRADA.has(formaEntrada) || !dataValida(dataEntrada)))
        return erro("Informe a data, a conta e a forma de pagamento da entrada.");
      const contasNecessarias = [...new Set([...(saldoEmAberto > 0.009 ? [contaParcelas] : []), ...(entrada > 0 && !entradaProtegida ? [contaEntrada] : [])])];
      if (contasNecessarias.length) {
        const { data: contasValidas, error: contasErr } = await db.from("contas_bancarias")
          .select("id,ativo").in("id", contasNecessarias);
        if (contasErr) throw contasErr;
        if ((contasValidas || []).length !== contasNecessarias.length || (contasValidas || []).some(c => c.ativo === false))
          return erro("Uma das contas selecionadas está inválida ou inativa.");
      }
      if (parcelasAbertas.some(p => p.movimentacao_id))
        return erro("Há parcela em aberto vinculada a uma movimentação financeira. Confira o Financeiro antes de editar.", 409);

      let novoMovimentoEntradaId: string | null = null;
      let novasParcelasIds: string[] = [];
      let outrasDividasAtualizadas = false;
      try {
        if (entrada > 0 && !entradaProtegida) {
          const { data: socio, error: socioErr } = await db.from("socios").select("nome").eq("id", acordoEditar.socio_id).maybeSingle();
          if (socioErr) throw socioErr;
          const { data: movimento, error: movErr } = await db.from("movimentacoes_financeiras").insert({
            conta_bancaria_id: contaEntrada, conta_destino_id: null, tipo: "entrada",
            categoria: "Acordo de mensalidades", descricao: "Entrada de acordo — " + (socio?.nome || "Sócio"),
            valor: entrada, data_movimentacao: dataEntrada, forma_pagamento: formaEntrada,
            origem_tipo: "acordo_mensalidades_entrada", origem_id: acordoId,
            socio_id: acordoEditar.socio_id, dependente_id: null, created_by: auth.usuario.id,
            conciliado: false, observacoes: "Entrada do acordo " + (acordoEditar.numero || acordoId) + ".",
          }).select("id").single();
          if (movErr) throw movErr;
          novoMovimentoEntradaId = movimento.id;
        }
        const novasParcelas = parcelas.map((p, i) => ({
          acordo_id: acordoId, numero: parcelasPagas.length + i + 1,
          descricao: "Parcela " + (parcelasPagas.length + i + 1),
          valor: Number(p.valor), data_vencimento: p.data_vencimento,
          situacao: "em_aberto", forma_pagamento: formaParcelas, conta_bancaria_id: contaParcelas,
        }));
        if (novasParcelas.length) {
          const { data: criadas, error: criaParcelasErr } = await db.from("acordos_mensalidades_parcelas")
            .insert(novasParcelas).select("id");
          if (criaParcelasErr) throw criaParcelasErr;
          novasParcelasIds = (criadas || []).map(p => String(p.id));
        }
        const atualizacao: Record<string, unknown> = {
          valor_total: total,
          valor_entrada: entrada,
          quantidade_parcelas: parcelasPagas.length + parcelas.length,
          situacao: saldoEmAberto <= 0.009 && totalOutrasDividas <= 0.009 ? "concluido" : "ativo",
          observacoes,
        };
        if (!entradaProtegida) {
          atualizacao.entrada_recebida = entrada > 0;
          atualizacao.data_entrada = entrada > 0 ? dataEntrada : null;
          atualizacao.forma_entrada = entrada > 0 ? formaEntrada : null;
          atualizacao.conta_entrada_id = entrada > 0 ? contaEntrada : null;
          atualizacao.movimentacao_entrada_id = novoMovimentoEntradaId;
        }
        const { error: removeOutrasErr } = await db.from("acordos_mensalidades_outros_itens").delete().eq("acordo_id", acordoId);
        if (removeOutrasErr) throw removeOutrasErr;
        outrasDividasAtualizadas = true;
        if (outrasDividas.length) {
          const { error: insereOutrasErr } = await db.from("acordos_mensalidades_outros_itens").insert(outrasDividas.map(d => ({ acordo_id: acordoId, descricao: String(d.descricao).trim(), valor: Number(d.valor) })));
          if (insereOutrasErr) throw insereOutrasErr;
        }
        const { error: atualizaAcordoErr } = await db.from("acordos_mensalidades")
          .update(atualizacao).eq("id", acordoId);
        if (atualizaAcordoErr) throw atualizaAcordoErr;
        if (parcelasAbertas.length) {
          const idsAntigos = parcelasAbertas.map(p => String(p.id));
          const { error: removeAntigasErr } = await db.from("acordos_mensalidades_parcelas")
            .delete().in("id", idsAntigos);
          if (removeAntigasErr) throw removeAntigasErr;
        }
        return NextResponse.json({ ok: true, message: "Acordo atualizado. Entradas e parcelas já recebidas foram preservadas; somente o saldo em aberto foi ajustado." });
      } catch (e) {
        if (outrasDividasAtualizadas) {
          await db.from("acordos_mensalidades_outros_itens").delete().eq("acordo_id", acordoId);
          if ((outrasDividasAtuais || []).length) await db.from("acordos_mensalidades_outros_itens").insert((outrasDividasAtuais || []).map(d => ({ acordo_id: acordoId, descricao: d.descricao, valor: d.valor })));
        }
        if (novasParcelasIds.length) await db.from("acordos_mensalidades_parcelas").delete().in("id", novasParcelasIds);
        await db.from("acordos_mensalidades").update({
          valor_total: acordoEditar.valor_total,
          valor_entrada: acordoEditar.valor_entrada,
          quantidade_parcelas: acordoEditar.quantidade_parcelas,
          situacao: acordoEditar.situacao,
          observacoes: acordoEditar.observacoes,
          entrada_recebida: acordoEditar.entrada_recebida,
          data_entrada: acordoEditar.data_entrada,
          forma_entrada: acordoEditar.forma_entrada,
          conta_entrada_id: acordoEditar.conta_entrada_id,
          movimentacao_entrada_id: acordoEditar.movimentacao_entrada_id,
        }).eq("id", acordoId);
        if (novoMovimentoEntradaId) await db.from("movimentacoes_financeiras").delete().eq("id", novoMovimentoEntradaId);
        throw e;
      }
    }
    if (body.acao === "cancelar") {
      const acordoId = String(body.acordo_id || "");
      if (!acordoId) return erro("Acordo não informado.");
      const { data: acordoCancelar, error: acordoCancelarErr } = await db
        .from("acordos_mensalidades").select("id,situacao").eq("id", acordoId).maybeSingle();
      if (acordoCancelarErr) throw acordoCancelarErr;
      if (!acordoCancelar || acordoCancelar.situacao !== "ativo") return erro("Somente acordos ativos podem ser desfeitos.", 409);
      const { data: recebidas, error: recebidasErr } = await db
        .from("acordos_mensalidades_parcelas").select("id").eq("acordo_id", acordoId).eq("situacao", "pago").limit(1);
      if (recebidasErr) throw recebidasErr;
      if ((recebidas || []).length) return erro("Este acordo já possui recebimentos. Não é possível desfazê-lo automaticamente; é necessário estornar os recebimentos primeiro.", 409);
      const { data: entradaMov, error: entradaErr } = await db.from("acordos_mensalidades")
        .select("movimentacao_entrada_id").eq("id", acordoId).maybeSingle();
      if (entradaErr) throw entradaErr;
      if (entradaMov?.movimentacao_entrada_id) return erro("Este acordo possui entrada recebida. Não é possível desfazê-lo automaticamente; é necessário estornar a entrada primeiro.", 409);
      const { error: itensErr } = await db.from("acordos_mensalidades_itens").update({ ativo: false }).eq("acordo_id", acordoId).eq("ativo", true);
      if (itensErr) throw itensErr;
      const { error: competenciasErr } = await db.from("acordos_mensalidades_competencias").update({ ativo: false }).eq("acordo_id", acordoId).eq("ativo", true);
      if (competenciasErr) throw competenciasErr;
      const { error: parcelasErr } = await db.from("acordos_mensalidades_parcelas").update({ situacao: "cancelado" }).eq("acordo_id", acordoId).eq("situacao", "em_aberto");
      if (parcelasErr) throw parcelasErr;
      const { error: cancelarErr } = await db.from("acordos_mensalidades").update({ situacao: "cancelado" }).eq("id", acordoId);
      if (cancelarErr) throw cancelarErr;
      return NextResponse.json({ ok: true, message: "Acordo desfeito. As mensalidades originais voltaram a ficar disponíveis, sem apagar o histórico." });
    }
    if (body.outra_divida_id) {
      const itemId = String(body.outra_divida_id);
      const contaId = String(body.conta_bancaria_id || "");
      const forma = String(body.forma_pagamento || "");
      const data = String(body.data_pagamento || hojeBrasil());
      if (!itemId || !contaId || !FORMAS.has(forma) || !/^\d{4}-\d{2}-\d{2}$/.test(data)) return erro("Informe dívida, conta, forma e data válidas.");
      const { data: item, error: itemErr } = await db.from("acordos_mensalidades_outros_itens")
        .select("id,acordo_id,descricao,valor,situacao,movimentacao_id").eq("id", itemId).maybeSingle();
      if (itemErr) throw itemErr;
      if (!item) return erro("Outra dívida não encontrada.", 404);
      if (item.situacao === "pago" || item.movimentacao_id) return erro("Esta dívida já foi recebida.", 409);
      const { data: conta, error: contaErr } = await db.from("contas_bancarias").select("id,ativo").eq("id", contaId).maybeSingle();
      if (contaErr) throw contaErr;
      if (!conta || conta.ativo === false) return erro("Conta de recebimento inválida ou inativa.");
      const { data: acordo, error: acordoErr } = await db.from("acordos_mensalidades").select("id,socio_id,numero,situacao").eq("id", item.acordo_id).maybeSingle();
      if (acordoErr) throw acordoErr;
      if (!acordo || acordo.situacao !== "ativo") return erro("Acordo não está ativo.", 409);
      const { data: socio, error: socioErr } = await db.from("socios").select("nome").eq("id", acordo.socio_id).maybeSingle();
      if (socioErr) throw socioErr;
      const { data: atualizado, error: atualizaErr } = await db.from("acordos_mensalidades_outros_itens")
        .update({ situacao: "pago", data_pagamento: data, forma_pagamento: forma, conta_bancaria_id: contaId })
        .eq("id", itemId).eq("situacao", "em_aberto").select("id").maybeSingle();
      if (atualizaErr) throw atualizaErr;
      if (!atualizado) return erro("Esta dívida já foi recebida. Atualize a tela.", 409);
      try {
        const { data: movimento, error: movErr } = await db.from("movimentacoes_financeiras").insert({
          conta_bancaria_id: contaId, conta_destino_id: null, tipo: "entrada",
          categoria: "Acordo de mensalidades", descricao: `Outra dívida do acordo — ${socio?.nome || "Sócio"} — ${item.descricao}`,
          valor: Number(item.valor), data_movimentacao: data, forma_pagamento: forma,
          origem_tipo: "acordo_mensalidades_outra_divida", origem_id: itemId,
          socio_id: acordo.socio_id, dependente_id: null, created_by: auth.usuario.id,
          conciliado: false, observacoes: `Recebimento de outra dívida do acordo ${acordo.numero || acordo.id}.`,
        }).select("id").single();
        if (movErr) throw movErr;
        const { error: vinculoErr } = await db.from("acordos_mensalidades_outros_itens").update({ movimentacao_id: movimento.id }).eq("id", itemId);
        if (vinculoErr) throw vinculoErr;
        return NextResponse.json({ ok: true, message: "Outra dívida recebida e lançada no Financeiro." });
      } catch (e) {
        await db.from("acordos_mensalidades_outros_itens").update({ situacao: "em_aberto", data_pagamento: null, forma_pagamento: null, conta_bancaria_id: null }).eq("id", itemId);
        throw e;
      }
    }
    const parcelaId = String(body.parcela_id || "");
    const contaId = String(body.conta_bancaria_id || "");
    const forma = String(body.forma_pagamento || "");
    const data = String(body.data_pagamento || hojeBrasil());
    if (!parcelaId || !contaId || !FORMAS.has(forma) || !/^\d{4}-\d{2}-\d{2}$/.test(data)) return erro("Informe parcela, conta, forma e data válidas.");
    const { data: conta, error: contaErr } = await db.from("contas_bancarias").select("id,ativo").eq("id", contaId).maybeSingle();
    if (contaErr) throw contaErr;
    if (!conta || conta.ativo === false) return erro("Conta de recebimento inválida ou inativa.");
    const { data: parcela, error: parcelaErr } = await db.from("acordos_mensalidades_parcelas").select("*").eq("id", parcelaId).maybeSingle();
    if (parcelaErr) throw parcelaErr;
    if (!parcela) return erro("Parcela não encontrada.", 404);
    if (parcela.situacao === "pago" || parcela.situacao === "cancelado") return erro("Esta parcela já foi baixada ou cancelada.", 409);
    const { data: acordo, error: acordoErr } = await db.from("acordos_mensalidades").select("id,socio_id,numero,situacao").eq("id", parcela.acordo_id).maybeSingle();
    if (acordoErr) throw acordoErr;
    if (!acordo || acordo.situacao !== "ativo") return erro("Acordo não está ativo.", 409);
    const { data: socio, error: socioErr } = await db.from("socios").select("nome").eq("id", acordo.socio_id).maybeSingle();
    if (socioErr) throw socioErr;
    const { data: atualizada, error: updateErr } = await db.from("acordos_mensalidades_parcelas")
      .update({ situacao: "pago", data_pagamento: data, forma_pagamento: forma, conta_bancaria_id: contaId })
      .eq("id", parcelaId).neq("situacao", "pago").select("*").maybeSingle();
    if (updateErr) throw updateErr;
    if (!atualizada) return erro("Esta parcela já foi recebida. Atualize a tela.", 409);
    try {
      const { data: movimento, error: movErr } = await db.from("movimentacoes_financeiras").insert({
        conta_bancaria_id: contaId, conta_destino_id: null, tipo: "entrada",
        categoria: "Acordo de mensalidades",
        descricao: `Acordo de mensalidades — ${socio?.nome || "Sócio"} — Parcela ${parcela.numero}`,
        valor: Number(parcela.valor), data_movimentacao: data, forma_pagamento: forma,
        origem_tipo: "acordo_mensalidades_parcela", origem_id: parcelaId,
        socio_id: acordo.socio_id, dependente_id: null, created_by: auth.usuario.id,
        conciliado: false, observacoes: `Recebimento da parcela ${parcela.numero} do acordo ${acordo.numero || acordo.id}.`,
      }).select("id").single();
      if (movErr) throw movErr;
      const { error: vinculoErr } = await db.from("acordos_mensalidades_parcelas").update({ movimentacao_id: movimento.id }).eq("id", parcelaId);
      if (vinculoErr) throw vinculoErr;
      const { count, error: abertasErr } = await db.from("acordos_mensalidades_parcelas").select("id", { count: "exact", head: true }).eq("acordo_id", acordo.id).neq("situacao", "pago").neq("situacao", "cancelado");
      if (abertasErr) throw abertasErr;
      if ((count || 0) === 0) {
        // As parcelas do acordo já geraram as entradas financeiras. Aqui apenas
        // quitamos os registros originais, sem criar uma segunda movimentação.
        const { data: vinculos, error: vinculosErr } = await db
          .from("acordos_mensalidades_itens")
          .select("mensalidade_id")
          .eq("acordo_id", acordo.id)
          .eq("ativo", true);
        if (vinculosErr) throw vinculosErr;
        const idsMensalidades = (vinculos || []).map((v) => String(v.mensalidade_id));
        if (idsMensalidades.length) {
          const { error: mensalidadesErr } = await db.from("mensalidades")
            .update({ situacao: "pago", data_pagamento: data })
            .in("id", idsMensalidades)
            .in("situacao", ["em_aberto", "em_atraso"]);
          if (mensalidadesErr) throw mensalidadesErr;
        }
        const { error: desativarVinculosErr } = await db.from("acordos_mensalidades_itens")
          .update({ ativo: false }).eq("acordo_id", acordo.id).eq("ativo", true);
        if (desativarVinculosErr) throw desativarVinculosErr;
        const { error: desativarCompetenciasErr } = await db.from("acordos_mensalidades_competencias")
          .update({ ativo: false }).eq("acordo_id", acordo.id).eq("ativo", true);
        if (desativarCompetenciasErr) throw desativarCompetenciasErr;
        const { error: quitarErr } = await db.from("acordos_mensalidades").update({ situacao: "concluido" }).eq("id", acordo.id);
        if (quitarErr) throw quitarErr;
      }
      return NextResponse.json({ ok: true, message: "Parcela recebida e lançada no Financeiro." });
    } catch (e) {
      await db.from("movimentacoes_financeiras").delete().eq("origem_tipo", "acordo_mensalidades_parcela").eq("origem_id", parcelaId);
      await db.from("acordos_mensalidades_parcelas").update({ situacao: "em_aberto", data_pagamento: null, forma_pagamento: null, conta_bancaria_id: null, movimentacao_id: null }).eq("id", parcelaId);
      throw e;
    }
  } catch (e) {
    console.error("[api/acordos][PATCH]", e);
    return erro(e instanceof Error ? e.message : "Não foi possível registrar o recebimento.", 500);
  }
}
