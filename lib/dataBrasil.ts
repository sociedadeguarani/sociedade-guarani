/**
 * Datas no fuso de Brasília. `new Date().toISOString()` devolve a data em UTC,
 * que já é o dia seguinte a partir das 21h no Brasil; isso gravava baixas,
 * recebimentos e vencimentos com a data errada. Seguro no servidor e no navegador.
 */
export function hojeBrasil(): string {
  return new Intl.DateTimeFormat("en-CA", { timeZone: "America/Sao_Paulo" }).format(new Date());
}

export function mesAtualBrasil(): string {
  return hojeBrasil().slice(0, 7);
}
