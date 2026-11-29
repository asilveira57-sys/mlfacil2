// Normalização de endereço brasileiro para relatórios (Curva ABC, mapas) — 29/nov/2026.
// Usado no ML e na Magalu para não repetir os erros de agrupamento por estado/cidade.

const UF_POR_NOME: Record<string, string> = {
  "acre": "AC", "alagoas": "AL", "amapa": "AP", "amazonas": "AM", "bahia": "BA", "ceara": "CE", "distrito federal": "DF",
  "espirito santo": "ES", "goias": "GO", "maranhao": "MA", "mato grosso": "MT", "mato grosso do sul": "MS",
  "minas gerais": "MG", "para": "PA", "paraiba": "PB", "parana": "PR", "pernambuco": "PE", "piaui": "PI",
  "rio de janeiro": "RJ", "rio grande do norte": "RN", "rio grande do sul": "RS", "rondonia": "RO", "roraima": "RR",
  "santa catarina": "SC", "sao paulo": "SP", "sergipe": "SE", "tocantins": "TO",
};

export const semAcento = (t: string) => t.normalize("NFD").replace(/[̀-ͯ]/g, "");

/** "BR-SP", "sp", "São Paulo" → "SP". Devolve null se não reconhecer. */
export function normalizarUf(v: string | null | undefined): string | null {
  if (!v) return null;
  const t = String(v).trim();
  const m = /^BR-([A-Za-z]{2})$/i.exec(t);
  if (m) return m[1].toUpperCase();
  if (/^[A-Za-z]{2}$/.test(t)) return t.toUpperCase();
  return UF_POR_NOME[semAcento(t).toLowerCase()] ?? null;
}

/** Chave para agrupar cidade sem depender de acento, caixa ou espaço extra. */
export function chaveCidade(v: string | null | undefined): string {
  if (!v || !String(v).trim()) return "N/D";
  return semAcento(String(v)).toLowerCase().replace(/\s+/g, " ").trim();
}
