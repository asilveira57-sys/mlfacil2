/**
 * Aderir em massa — Central de Promoções (01/dez/2026)
 *
 * Lê AO VIVO no Mercado Livre todas as campanhas abertas de todas as contas do
 * usuário, calcula o preço pela regra "até X% por minha conta" e o LUCRO ESPERADO
 * de cada anúncio (função promotions-engine). O usuário filtra (lucro negativo,
 * margem baixa, sem custo…), revisa um a um se quiser e confirma a adesão.
 *
 * Regra:
 *  - Campanha tradicional / relâmpago / do vendedor: aplica exatamente X% sobre o
 *    preço original, se o ML aceitar (se o ML exigir mais que X%, fica de fora).
 *  - Coparticipação (SMART etc.): o preço é do ML; entra se a SUA parte ≤ X%.
 *    A parte do ML vem por cima (o ML reembolsa).
 */
import { useMemo, useState } from 'react';
import { supabase } from '@/integrations/supabase/client';
import { Card, CardContent, CardDescription, CardHeader, CardTitle } from '@/components/ui/card';
import { Button } from '@/components/ui/button';
import { Badge } from '@/components/ui/badge';
import { Checkbox } from '@/components/ui/checkbox';
import { Input } from '@/components/ui/input';
import { Label } from '@/components/ui/label';
import { Progress } from '@/components/ui/progress';
import { Alert, AlertDescription } from '@/components/ui/alert';
import { Select, SelectContent, SelectItem, SelectTrigger, SelectValue } from '@/components/ui/select';
import { Table, TableBody, TableCell, TableHead, TableHeader, TableRow } from '@/components/ui/table';
import { Tooltip, TooltipContent, TooltipTrigger } from '@/components/ui/tooltip';
import {
  Dialog, DialogContent, DialogDescription, DialogFooter, DialogHeader, DialogTitle,
} from '@/components/ui/dialog';
import {
  AlertDialog, AlertDialogAction, AlertDialogCancel, AlertDialogContent, AlertDialogDescription,
  AlertDialogFooter, AlertDialogHeader, AlertDialogTitle,
} from '@/components/ui/alert-dialog';
import {
  Zap, Loader2, Search, CheckCircle2, XCircle, AlertTriangle, ListChecks, ChevronLeft, ChevronRight, ExternalLink,
} from 'lucide-react';
import { toast } from 'sonner';
import { cn } from '@/lib/utils';

interface Linha {
  seller_id: string; nickname: string;
  promotion_id: string; promotion_type: string; tipo_nome: string; promotion_name: string | null; fim: string | null;
  item_id: string; titulo: string | null; thumbnail: string | null; permalink: string | null; sku: string | null; estoque: number | null;
  preco_atual: number | null; preco_original: number | null; preco_promo: number | null;
  desconto_pct: number | null; meli_pct: number; receita: number | null;
  offer_id: string | null; stock: number | null; elegivel: boolean; motivo: string | null;
  custo: number | null; comissao: number | null; frete: number | null; imposto: number | null;
  lucro: number | null; margem_pct: number | null; dados_faltando: string[]; vendas_120d: number;
  // resultado da adesão nesta sessão
  resultado?: { ok: boolean; mensagem: string | null };
}
interface Conta { seller_id: string; nickname: string }

const brl = (v: number | null | undefined) =>
  v == null ? '—' : v.toLocaleString('pt-BR', { style: 'currency', currency: 'BRL' });
const chave = (l: Pick<Linha, 'seller_id' | 'promotion_id' | 'item_id'>) => `${l.seller_id}|${l.promotion_id}|${l.item_id}`;

type FiltroLucro = 'todos' | 'negativo' | 'abaixo_valor' | 'abaixo_margem' | 'sem_custo' | 'positivo';
type FiltroSituacao = 'elegiveis' | 'inelegiveis' | 'aderidos' | 'falhas' | 'todos';

async function chamar<T>(body: Record<string, unknown>): Promise<T> {
  const { data, error } = await supabase.functions.invoke('promotions-engine', { body });
  if (error) {
    let msg = error.message;
    try { const ctx = await (error as { context?: Response }).context?.json(); if (ctx?.error) msg = ctx.error; } catch { /* ignore */ }
    throw new Error(msg);
  }
  if (data?.ok === false) throw new Error(data.error || 'Erro');
  return data as T;
}

export function PromocoesEmMassa() {
  const [contas, setContas] = useState<Conta[] | null>(null);
  const [contasSel, setContasSel] = useState<Set<string>>(new Set());
  const [maxPct, setMaxPct] = useState('10');
  const [linhas, setLinhas] = useState<Linha[]>([]);
  const [buscando, setBuscando] = useState(false);
  const [progresso, setProgresso] = useState<string>('');
  const [errosConta, setErrosConta] = useState<string[]>([]);
  const [selecionados, setSelecionados] = useState<Set<string>>(new Set());

  // filtros
  const [fConta, setFConta] = useState('todas');
  const [fCampanha, setFCampanha] = useState('todas');
  const [fSituacao, setFSituacao] = useState<FiltroSituacao>('elegiveis');
  const [fLucro, setFLucro] = useState<FiltroLucro>('todos');
  const [limiteValor, setLimiteValor] = useState('0');
  const [limiteMargem, setLimiteMargem] = useState('10');
  const [busca, setBusca] = useState('');

  // execução
  const [confirmar, setConfirmar] = useState(false);
  const [aderindo, setAderindo] = useState(false);
  const [progAdesao, setProgAdesao] = useState({ feito: 0, total: 0 });
  const [revisao, setRevisao] = useState<number | null>(null); // índice na lista filtrada

  const carregarContas = async () => {
    try {
      const r = await chamar<{ contas: Conta[] }>({ action: 'contas' });
      setContas(r.contas);
      setContasSel(new Set(r.contas.map((c) => c.seller_id)));
    } catch (e) {
      toast.error(`Não consegui listar as contas: ${(e as Error).message}`);
    }
  };

  const buscar = async () => {
    const pctNum = Number(maxPct.replace(',', '.'));
    if (!(pctNum > 0 && pctNum <= 90)) { toast.error('Informe um desconto entre 1% e 90%'); return; }
    const alvo = (contas ?? []).filter((c) => contasSel.has(c.seller_id));
    if (alvo.length === 0) { toast.error('Escolha pelo menos uma conta'); return; }
    setBuscando(true); setLinhas([]); setSelecionados(new Set()); setErrosConta([]);
    const todas: Linha[] = [];
    const erros: string[] = [];
    // uma conta por vez: cada uma lê todas as campanhas e páginas no ML
    for (const [i, c] of alvo.entries()) {
      setProgresso(`Lendo ${c.nickname} (${i + 1}/${alvo.length})…`);
      try {
        const r = await chamar<{ itens: Linha[] }>({ action: 'scan', seller_id: c.seller_id, max_pct: pctNum });
        todas.push(...r.itens);
        setLinhas([...todas]);
      } catch (e) {
        erros.push(`${c.nickname}: ${(e as Error).message}`);
      }
    }
    setErrosConta(erros);
    // pré-seleciona elegíveis com lucro conhecido e positivo
    setSelecionados(new Set(todas.filter((l) => l.elegivel && l.lucro != null && l.lucro > 0 && l.dados_faltando.length === 0).map(chave)));
    setProgresso('');
    setBuscando(false);
  };

  const campanhas = useMemo(() => {
    const m = new Map<string, string>();
    linhas.forEach((l) => m.set(l.promotion_id, `${l.tipo_nome}${l.promotion_name ? ` · ${l.promotion_name}` : ''}`));
    return [...m.entries()];
  }, [linhas]);

  const filtradas = useMemo(() => {
    const v = Number(limiteValor.replace(',', '.')) || 0;
    const mg = Number(limiteMargem.replace(',', '.')) || 0;
    const q = busca.trim().toLowerCase();
    return linhas.filter((l) => {
      if (fConta !== 'todas' && l.seller_id !== fConta) return false;
      if (fCampanha !== 'todas' && l.promotion_id !== fCampanha) return false;
      if (fSituacao === 'elegiveis' && (!l.elegivel || l.resultado?.ok)) return false;
      if (fSituacao === 'inelegiveis' && l.elegivel) return false;
      if (fSituacao === 'aderidos' && !l.resultado?.ok) return false;
      if (fSituacao === 'falhas' && !(l.resultado && !l.resultado.ok)) return false;
      if (fLucro === 'negativo' && !(l.lucro != null && l.lucro < 0)) return false;
      if (fLucro === 'positivo' && !(l.lucro != null && l.lucro > 0)) return false;
      if (fLucro === 'abaixo_valor' && !(l.lucro != null && l.lucro < v)) return false;
      if (fLucro === 'abaixo_margem' && !(l.margem_pct != null && l.margem_pct < mg)) return false;
      if (fLucro === 'sem_custo' && !l.dados_faltando.includes('custo')) return false;
      if (q && !`${l.titulo} ${l.item_id} ${l.sku}`.toLowerCase().includes(q)) return false;
      return true;
    });
  }, [linhas, fConta, fCampanha, fSituacao, fLucro, limiteValor, limiteMargem, busca]);

  const resumo = useMemo(() => {
    const eleg = linhas.filter((l) => l.elegivel);
    return {
      total: linhas.length,
      elegiveis: eleg.length,
      negativos: eleg.filter((l) => l.lucro != null && l.lucro < 0).length,
      semCusto: eleg.filter((l) => l.dados_faltando.includes('custo')).length,
      aderidos: linhas.filter((l) => l.resultado?.ok).length,
      falhas: linhas.filter((l) => l.resultado && !l.resultado.ok).length,
    };
  }, [linhas]);

  const selecionaveis = filtradas.filter((l) => l.elegivel && !l.resultado?.ok);
  const todosFiltradosMarcados = selecionaveis.length > 0 && selecionaveis.every((l) => selecionados.has(chave(l)));
  const alternarTodos = () => {
    const s = new Set(selecionados);
    if (todosFiltradosMarcados) selecionaveis.forEach((l) => s.delete(chave(l)));
    else selecionaveis.forEach((l) => s.add(chave(l)));
    setSelecionados(s);
  };
  const alternar = (l: Linha) => {
    const s = new Set(selecionados);
    if (s.has(chave(l))) s.delete(chave(l)); else s.add(chave(l));
    setSelecionados(s);
  };

  const aSelecionar = linhas.filter((l) => selecionados.has(chave(l)) && l.elegivel && !l.resultado?.ok);

  /** Adere uma lista (por conta, 25 por chamada) e grava o resultado em cada linha. */
  const aderir = async (lista: Linha[]) => {
    if (lista.length === 0) return;
    setAderindo(true);
    setProgAdesao({ feito: 0, total: lista.length });
    const porConta = new Map<string, Linha[]>();
    lista.forEach((l) => porConta.set(l.seller_id, [...(porConta.get(l.seller_id) ?? []), l]));
    const res = new Map<string, { ok: boolean; mensagem: string | null }>();
    let feito = 0;
    for (const [seller, itens] of porConta) {
      for (let i = 0; i < itens.length; i += 25) {
        const lote = itens.slice(i, i + 25);
        try {
          const r = await chamar<{ resultados: { item_id: string; promotion_id: string; ok: boolean; mensagem: string | null }[] }>({
            action: 'aderir', seller_id: seller,
            itens: lote.map((l) => ({
              item_id: l.item_id, promotion_id: l.promotion_id, promotion_type: l.promotion_type,
              preco_promo: l.preco_promo, offer_id: l.offer_id, stock: l.stock,
              desconto_pct: l.desconto_pct, meli_pct: l.meli_pct, lucro: l.lucro,
            })),
          });
          r.resultados.forEach((x) => res.set(`${seller}|${x.promotion_id}|${x.item_id}`, { ok: x.ok, mensagem: x.mensagem }));
        } catch (e) {
          lote.forEach((l) => res.set(chave(l), { ok: false, mensagem: (e as Error).message }));
        }
        feito += lote.length;
        setProgAdesao({ feito, total: lista.length });
        setLinhas((atual) => atual.map((l) => (res.has(chave(l)) ? { ...l, resultado: res.get(chave(l)) } : l)));
      }
    }
    const ok = [...res.values()].filter((r) => r.ok).length;
    const falhas = res.size - ok;
    setSelecionados((s) => { const n = new Set(s); lista.forEach((l) => res.get(chave(l))?.ok && n.delete(chave(l))); return n; });
    setAderindo(false);
    if (falhas) toast.warning(`${ok} aderidos, ${falhas} recusados pelo ML (veja o motivo em "Falhas")`);
    else toast.success(`${ok} anúncios aderidos`);
  };

  // ---------- render ----------
  if (contas === null) {
    return (
      <Card className="border-primary/30">
        <CardHeader>
          <CardTitle className="flex items-center gap-2"><Zap className="h-5 w-5 text-primary" /> Aderir em massa</CardTitle>
          <CardDescription>
            Encontra todas as campanhas abertas nas suas contas, calcula o preço com o seu limite de desconto e o lucro
            esperado de cada anúncio. Você revisa e confirma.
          </CardDescription>
        </CardHeader>
        <CardContent>
          <Button onClick={carregarContas} className="gap-2"><Search className="h-4 w-4" /> Começar</Button>
        </CardContent>
      </Card>
    );
  }

  const atual = revisao != null ? filtradas[revisao] : null;

  return (
    <Card className="border-primary/30">
      <CardHeader className="pb-3">
        <CardTitle className="flex items-center gap-2"><Zap className="h-5 w-5 text-primary" /> Aderir em massa</CardTitle>
        <CardDescription>
          Campanha tradicional e relâmpago: aplica exatamente o seu limite sobre o preço original (se o ML exigir mais,
          fica de fora). Coparticipação: entra se a sua parte for até o limite; a parte do ML vem por cima.
        </CardDescription>
      </CardHeader>
      <CardContent className="space-y-4">
        {/* Parâmetros */}
        <div className="flex flex-wrap items-end gap-4">
          <div className="space-y-1">
            <Label className="text-xs">Desconto máximo por sua conta</Label>
            <div className="flex items-center gap-1">
              <Input className="w-20" value={maxPct} onChange={(e) => setMaxPct(e.target.value)} disabled={buscando} />
              <span className="text-sm">%</span>
            </div>
          </div>
          <div className="space-y-1">
            <Label className="text-xs">Contas</Label>
            <div className="flex flex-wrap gap-3">
              {contas.map((c) => (
                <label key={c.seller_id} className="flex items-center gap-1.5 text-sm">
                  <Checkbox
                    checked={contasSel.has(c.seller_id)}
                    disabled={buscando}
                    onCheckedChange={() => {
                      const s = new Set(contasSel);
                      if (s.has(c.seller_id)) s.delete(c.seller_id); else s.add(c.seller_id);
                      setContasSel(s);
                    }}
                  />
                  {c.nickname}
                </label>
              ))}
            </div>
          </div>
          <Button onClick={buscar} disabled={buscando || aderindo} className="gap-2 ml-auto">
            {buscando ? <Loader2 className="h-4 w-4 animate-spin" /> : <Search className="h-4 w-4" />}
            {linhas.length ? 'Buscar de novo' : 'Buscar oportunidades'}
          </Button>
        </div>
        {buscando && <p className="text-sm text-muted-foreground flex items-center gap-2"><Loader2 className="h-3.5 w-3.5 animate-spin" />{progresso}</p>}
        {errosConta.length > 0 && (
          <Alert variant="destructive"><AlertDescription>{errosConta.join(' · ')}</AlertDescription></Alert>
        )}

        {linhas.length > 0 && (
          <>
            {/* Resumo */}
            <div className="grid grid-cols-2 md:grid-cols-6 gap-2 text-center">
              {[
                ['Candidatos', resumo.total, 'todos', null],
                ['Cabem no limite', resumo.elegiveis, 'elegiveis', null],
                ['Lucro negativo', resumo.negativos, 'elegiveis', 'negativo'],
                ['Sem custo cadastrado', resumo.semCusto, 'elegiveis', 'sem_custo'],
                ['Aderidos agora', resumo.aderidos, 'aderidos', null],
                ['Recusados pelo ML', resumo.falhas, 'falhas', null],
              ].map(([rotulo, n, sit, luc]) => (
                <button
                  key={rotulo as string}
                  className="rounded-lg border p-2 hover:bg-muted/50"
                  onClick={() => { setFSituacao(sit as FiltroSituacao); setFLucro((luc as FiltroLucro) ?? 'todos'); }}
                >
                  <div className={cn('text-xl font-bold', rotulo === 'Lucro negativo' && (n as number) > 0 && 'text-destructive')}>{n as number}</div>
                  <div className="text-xs text-muted-foreground">{rotulo as string}</div>
                </button>
              ))}
            </div>

            {/* Filtros */}
            <div className="flex flex-wrap items-end gap-2">
              <Select value={fSituacao} onValueChange={(v) => setFSituacao(v as FiltroSituacao)}>
                <SelectTrigger className="w-40"><SelectValue /></SelectTrigger>
                <SelectContent>
                  <SelectItem value="elegiveis">Cabem no limite</SelectItem>
                  <SelectItem value="inelegiveis">Fora do limite</SelectItem>
                  <SelectItem value="aderidos">Aderidos agora</SelectItem>
                  <SelectItem value="falhas">Recusados pelo ML</SelectItem>
                  <SelectItem value="todos">Todos</SelectItem>
                </SelectContent>
              </Select>
              <Select value={fLucro} onValueChange={(v) => setFLucro(v as FiltroLucro)}>
                <SelectTrigger className="w-48"><SelectValue /></SelectTrigger>
                <SelectContent>
                  <SelectItem value="todos">Qualquer lucro</SelectItem>
                  <SelectItem value="positivo">Lucro positivo</SelectItem>
                  <SelectItem value="negativo">Lucro negativo</SelectItem>
                  <SelectItem value="abaixo_valor">Lucro abaixo de R$…</SelectItem>
                  <SelectItem value="abaixo_margem">Margem abaixo de %…</SelectItem>
                  <SelectItem value="sem_custo">Sem custo cadastrado</SelectItem>
                </SelectContent>
              </Select>
              {fLucro === 'abaixo_valor' && (
                <Input className="w-24" value={limiteValor} onChange={(e) => setLimiteValor(e.target.value)} placeholder="R$" />
              )}
              {fLucro === 'abaixo_margem' && (
                <Input className="w-20" value={limiteMargem} onChange={(e) => setLimiteMargem(e.target.value)} placeholder="%" />
              )}
              <Select value={fConta} onValueChange={setFConta}>
                <SelectTrigger className="w-40"><SelectValue /></SelectTrigger>
                <SelectContent>
                  <SelectItem value="todas">Todas as contas</SelectItem>
                  {contas.map((c) => <SelectItem key={c.seller_id} value={c.seller_id}>{c.nickname}</SelectItem>)}
                </SelectContent>
              </Select>
              <Select value={fCampanha} onValueChange={setFCampanha}>
                <SelectTrigger className="w-56"><SelectValue /></SelectTrigger>
                <SelectContent>
                  <SelectItem value="todas">Todas as campanhas</SelectItem>
                  {campanhas.map(([id, nome]) => <SelectItem key={id} value={id}>{nome}</SelectItem>)}
                </SelectContent>
              </Select>
              <Input className="w-56" placeholder="Buscar título, MLB ou SKU" value={busca} onChange={(e) => setBusca(e.target.value)} />
            </div>

            {/* Ações */}
            <div className="flex flex-wrap items-center gap-2 p-2 rounded-lg bg-muted/30 border">
              <Badge variant="secondary">{filtradas.length} na lista</Badge>
              <Badge>{aSelecionar.length} selecionados</Badge>
              <Button size="sm" variant="outline" className="gap-1.5" disabled={filtradas.length === 0 || aderindo}
                onClick={() => setRevisao(0)}>
                <ListChecks className="h-3.5 w-3.5" /> Revisar um a um
              </Button>
              <Button size="sm" className="gap-1.5 ml-auto" disabled={aSelecionar.length === 0 || aderindo}
                onClick={() => setConfirmar(true)}>
                {aderindo ? <Loader2 className="h-3.5 w-3.5 animate-spin" /> : <CheckCircle2 className="h-3.5 w-3.5" />}
                Aderir {aSelecionar.length} selecionados
              </Button>
            </div>
            {aderindo && (
              <div className="space-y-1">
                <Progress value={(progAdesao.feito / Math.max(1, progAdesao.total)) * 100} />
                <p className="text-xs text-muted-foreground">{progAdesao.feito} de {progAdesao.total}…</p>
              </div>
            )}

            {/* Tabela */}
            <div className="border rounded-lg max-h-[640px] overflow-auto">
              <Table>
                <TableHeader className="sticky top-0 bg-background z-10">
                  <TableRow>
                    <TableHead className="w-8">
                      <Checkbox checked={todosFiltradosMarcados} onCheckedChange={alternarTodos} disabled={selecionaveis.length === 0} />
                    </TableHead>
                    <TableHead>Anúncio</TableHead>
                    <TableHead>Campanha</TableHead>
                    <TableHead className="text-right">Preço</TableHead>
                    <TableHead className="text-right">Desconto</TableHead>
                    <TableHead className="text-right">Lucro esperado</TableHead>
                    <TableHead>Situação</TableHead>
                  </TableRow>
                </TableHeader>
                <TableBody>
                  {filtradas.slice(0, 500).map((l, idx) => (
                    <TableRow key={chave(l)} className={cn(!l.elegivel && 'opacity-60')}>
                      <TableCell>
                        <Checkbox checked={selecionados.has(chave(l))} disabled={!l.elegivel || !!l.resultado?.ok}
                          onCheckedChange={() => alternar(l)} />
                      </TableCell>
                      <TableCell>
                        <div className="flex items-center gap-2 min-w-[220px]">
                          {l.thumbnail && <img src={l.thumbnail} alt="" className="h-9 w-9 rounded object-cover" />}
                          <div className="min-w-0">
                            <button className="text-sm font-medium line-clamp-1 text-left hover:underline" onClick={() => setRevisao(idx)}>
                              {l.titulo ?? l.item_id}
                            </button>
                            <div className="text-xs text-muted-foreground">
                              {l.nickname} · {l.item_id}{l.sku ? ` · ${l.sku}` : ''}{l.estoque != null ? ` · est. ${l.estoque}` : ''}
                            </div>
                          </div>
                        </div>
                      </TableCell>
                      <TableCell>
                        <div className="text-sm">{l.tipo_nome}</div>
                        <div className="text-xs text-muted-foreground">{l.promotion_name ?? l.promotion_id}</div>
                      </TableCell>
                      <TableCell className="text-right whitespace-nowrap">
                        <div className="text-xs text-muted-foreground line-through">{brl(l.preco_original)}</div>
                        <div className="text-sm font-medium">{brl(l.preco_promo)}</div>
                      </TableCell>
                      <TableCell className="text-right whitespace-nowrap text-sm">
                        {l.desconto_pct != null ? `${l.desconto_pct}% seu` : '—'}
                        {l.meli_pct > 0 && <div className="text-xs text-success">+{l.meli_pct}% ML</div>}
                      </TableCell>
                      <TableCell className="text-right whitespace-nowrap">
                        <LucroCelula l={l} />
                      </TableCell>
                      <TableCell className="text-xs max-w-[220px]">
                        <Situacao l={l} />
                      </TableCell>
                    </TableRow>
                  ))}
                </TableBody>
              </Table>
              {filtradas.length > 500 && (
                <p className="text-xs text-muted-foreground p-2">Mostrando 500 de {filtradas.length}. Use os filtros.</p>
              )}
            </div>
          </>
        )}

        {/* Confirmação */}
        <AlertDialog open={confirmar} onOpenChange={setConfirmar}>
          <AlertDialogContent>
            <AlertDialogHeader>
              <AlertDialogTitle>Aderir {aSelecionar.length} anúncios?</AlertDialogTitle>
              <AlertDialogDescription asChild>
                <div className="space-y-2 text-sm">
                  {[...new Set(aSelecionar.map((l) => l.nickname))].map((n) => (
                    <div key={n}>{n}: {aSelecionar.filter((l) => l.nickname === n).length} anúncios</div>
                  ))}
                  {aSelecionar.some((l) => l.lucro != null && l.lucro < 0) && (
                    <div className="text-destructive flex items-center gap-1">
                      <AlertTriangle className="h-4 w-4" />
                      {aSelecionar.filter((l) => l.lucro != null && l.lucro < 0).length} com lucro esperado negativo
                    </div>
                  )}
                  {aSelecionar.some((l) => l.promotion_type === 'LIGHTNING') && (
                    <div>Oferta relâmpago reserva estoque no dia da oferta.</div>
                  )}
                  <div>O preço muda no Mercado Livre quando a campanha começar.</div>
                </div>
              </AlertDialogDescription>
            </AlertDialogHeader>
            <AlertDialogFooter>
              <AlertDialogCancel>Cancelar</AlertDialogCancel>
              <AlertDialogAction onClick={() => aderir(aSelecionar)}>Aderir</AlertDialogAction>
            </AlertDialogFooter>
          </AlertDialogContent>
        </AlertDialog>

        {/* Revisão um a um */}
        <Dialog open={revisao != null && !!atual} onOpenChange={(o) => !o && setRevisao(null)}>
          <DialogContent className="max-w-lg">
            {atual && (
              <>
                <DialogHeader>
                  <DialogTitle className="text-base leading-snug pr-6">{atual.titulo ?? atual.item_id}</DialogTitle>
                  <DialogDescription>
                    {revisao! + 1} de {filtradas.length} · {atual.nickname} · {atual.tipo_nome}
                    {atual.promotion_name ? ` · ${atual.promotion_name}` : ''}
                  </DialogDescription>
                </DialogHeader>
                <div className="flex gap-3">
                  {atual.thumbnail && <img src={atual.thumbnail} alt="" className="h-20 w-20 rounded object-cover" />}
                  <div className="text-sm space-y-0.5">
                    <div>{atual.item_id}{atual.sku ? ` · SKU ${atual.sku}` : ''}</div>
                    <div>Estoque {atual.estoque ?? '—'} · {atual.vendas_120d} vendas em 120 dias</div>
                    {atual.permalink && (
                      <a href={atual.permalink} target="_blank" rel="noreferrer" className="text-primary inline-flex items-center gap-1">
                        Ver anúncio <ExternalLink className="h-3 w-3" />
                      </a>
                    )}
                  </div>
                </div>
                <div className="rounded-lg border p-3 text-sm space-y-1">
                  <Linha2 r="Preço original" v={brl(atual.preco_original)} />
                  <Linha2 r="Preço na promoção" v={`${brl(atual.preco_promo)}${atual.desconto_pct != null ? ` (−${atual.desconto_pct}% seu)` : ''}`} />
                  {atual.meli_pct > 0 && <Linha2 r={`Reembolso do ML (${atual.meli_pct}%)`} v={brl((atual.receita ?? 0) - (atual.preco_promo ?? 0))} />}
                  <Linha2 r="Comissão ML" v={`− ${brl(atual.comissao)}`} />
                  <Linha2 r="Frete pago por você" v={atual.frete == null ? 'sem histórico' : `− ${brl(atual.frete)}`} />
                  <Linha2 r="Custo do produto" v={atual.custo == null ? 'não cadastrado' : `− ${brl(atual.custo)}`} />
                  <Linha2 r="Impostos" v={`− ${brl(atual.imposto)}`} />
                  <div className="border-t pt-1 font-semibold">
                    <Linha2 r="Lucro esperado" v={`${brl(atual.lucro)}${atual.margem_pct != null ? ` (${atual.margem_pct}%)` : ''}`} />
                  </div>
                  {atual.dados_faltando.length > 0 && (
                    <p className="text-xs text-warning">Faltando: {atual.dados_faltando.join(', ')} — o lucro pode ser menor.</p>
                  )}
                </div>
                <Situacao l={atual} />
                <DialogFooter className="flex-row gap-2 sm:justify-between">
                  <div className="flex gap-1">
                    <Button variant="outline" size="icon" disabled={revisao === 0} onClick={() => setRevisao((r) => (r ?? 1) - 1)}>
                      <ChevronLeft className="h-4 w-4" />
                    </Button>
                    <Button variant="outline" size="icon" disabled={revisao! >= filtradas.length - 1} onClick={() => setRevisao((r) => (r ?? 0) + 1)}>
                      <ChevronRight className="h-4 w-4" />
                    </Button>
                  </div>
                  <div className="flex gap-2">
                    <Button variant="outline" onClick={() => {
                      const s = new Set(selecionados); s.delete(chave(atual)); setSelecionados(s);
                      if (revisao! < filtradas.length - 1) setRevisao(revisao! + 1); else setRevisao(null);
                    }}>Pular</Button>
                    <Button disabled={!atual.elegivel || !!atual.resultado?.ok || aderindo} onClick={async () => {
                      await aderir([atual]);
                      // em "Cabem no limite" o item aderido sai da lista: o próximo já ocupa este índice
                      if (fSituacao !== 'elegiveis' && revisao! < filtradas.length - 1) setRevisao(revisao! + 1);
                    }}>
                      {aderindo ? <Loader2 className="h-4 w-4 animate-spin" /> : 'Aderir este'}
                    </Button>
                  </div>
                </DialogFooter>
              </>
            )}
          </DialogContent>
        </Dialog>
      </CardContent>
    </Card>
  );
}

function Linha2({ r, v }: { r: string; v: string }) {
  return <div className="flex justify-between gap-4"><span className="text-muted-foreground">{r}</span><span>{v}</span></div>;
}

function LucroCelula({ l }: { l: Linha }) {
  if (l.lucro == null) return <span className="text-muted-foreground">—</span>;
  return (
    <Tooltip>
      <TooltipTrigger asChild>
        <div className="cursor-help">
          <div className={cn('text-sm font-medium', l.lucro < 0 ? 'text-destructive' : 'text-success')}>{brl(l.lucro)}</div>
          <div className="text-xs text-muted-foreground">
            {l.margem_pct}%{l.dados_faltando.length > 0 && <span className="text-warning"> · sem {l.dados_faltando.join('/')}</span>}
          </div>
        </div>
      </TooltipTrigger>
      <TooltipContent className="text-xs space-y-0.5">
        <div>Recebe: {brl(l.receita)}</div>
        <div>Comissão: −{brl(l.comissao)}</div>
        <div>Frete: {l.frete == null ? 'sem histórico' : `−${brl(l.frete)}`}</div>
        <div>Custo: {l.custo == null ? 'não cadastrado' : `−${brl(l.custo)}`}</div>
        <div>Impostos: −{brl(l.imposto)}</div>
      </TooltipContent>
    </Tooltip>
  );
}

function Situacao({ l }: { l: Linha }) {
  if (l.resultado?.ok) return <span className="text-success flex items-center gap-1"><CheckCircle2 className="h-3.5 w-3.5" /> Aderido</span>;
  if (l.resultado && !l.resultado.ok) {
    return <span className="text-destructive flex items-start gap-1"><XCircle className="h-3.5 w-3.5 shrink-0 mt-0.5" /> {l.resultado.mensagem}</span>;
  }
  if (!l.elegivel) return <span className="text-muted-foreground">{l.motivo}</span>;
  return <span className="text-muted-foreground">Pronto para aderir{l.stock ? ` · reserva ${l.stock} un.` : ''}</span>;
}
