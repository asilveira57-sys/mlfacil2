import { useMemo, useState } from "react";
import { supabase } from "@/integrations/supabase/client";
import { Button } from "@/components/ui/button";
import { Input } from "@/components/ui/input";
import { Label } from "@/components/ui/label";
import { Checkbox } from "@/components/ui/checkbox";
import { Select, SelectContent, SelectItem, SelectTrigger, SelectValue } from "@/components/ui/select";
import { Dialog, DialogContent, DialogDescription, DialogFooter, DialogHeader, DialogTitle } from "@/components/ui/dialog";
import { Loader2 } from "lucide-react";
import { toast } from "sonner";

/**
 * Ações em lote nos anúncios Magalu (fase 2, 29/nov/2026, só admin).
 * - Preço em lote: % ou R$ para mais/menos, ou preço fixo; arredondar para ,90; preço "de" (riscado) mantido, igual ao novo
 *   ou X% acima. Prévia antes de enviar, como o Ajuste de Preço do ML. Envia em blocos de 100 (magalu-catalog set_price).
 * - Estoque em lote: definir quantidade ou zerar; opção de desativar junto (set_stock + set_active).
 * Falhas voltam por SKU com a mensagem da Magalu.
 */
export type SkuLote = { sku: string; title: string | null; preco: number | null; preco_de: number | null; estoque: number | null };
type Falha = { sku: string; erro: string };
const BRL = (v: number | null) => (v == null ? "—" : Number(v).toLocaleString("pt-BR", { style: "currency", currency: "BRL" }));

async function enviarEmBlocos(contaId: string, action: string, itens: any[], extra: Record<string, unknown> = {}) {
  let ok = 0; const falhas: Falha[] = [];
  for (let i = 0; i < itens.length; i += 100) {
    const bloco = itens.slice(i, i + 100);
    const { data, error } = await supabase.functions.invoke("magalu-catalog", {
      body: { account_id: contaId, action, ...(action === "set_active" ? { skus: bloco } : { itens: bloco }), ...extra },
    });
    if (error || (data?.error && !data?.falhas)) {
      falhas.push(...bloco.map((x: any) => ({ sku: typeof x === "string" ? x : x.sku, erro: data?.details || data?.error || error?.message || "Falhou" })));
      continue;
    }
    ok += data.ok || 0; falhas.push(...(data.falhas || []));
  }
  return { ok, falhas };
}

function ListaFalhas({ falhas }: { falhas: Falha[] }) {
  if (!falhas.length) return null;
  return (
    <div className="max-h-40 overflow-auto rounded border border-destructive/40 p-2 text-xs">
      <p className="mb-1 font-medium text-destructive">{falhas.length} não foram alterados:</p>
      {falhas.map((f) => <p key={f.sku}><b>{f.sku}</b> — {f.erro}</p>)}
    </div>
  );
}

export function PrecoLoteDialog({ open, onClose, contaId, skus, onDone }:
  { open: boolean; onClose: () => void; contaId: string; skus: SkuLote[]; onDone: () => void }) {
  const [modo, setModo] = useState<"pct_mais" | "pct_menos" | "rs_mais" | "rs_menos" | "fixo">("pct_mais");
  const [valor, setValor] = useState("");
  const [arred, setArred] = useState(true);
  const [modoDe, setModoDe] = useState<"manter" | "igual" | "acima">("manter");
  const [deAcima, setDeAcima] = useState("15");
  const [enviando, setEnviando] = useState(false);
  const [falhas, setFalhas] = useState<Falha[]>([]);

  const v = Number(valor.replace(",", "."));
  const previa = useMemo(() => skus.map((s) => {
    const atual = s.preco ?? 0;
    let novo = atual;
    if (modo === "pct_mais") novo = atual * (1 + v / 100);
    if (modo === "pct_menos") novo = atual * (1 - v / 100);
    if (modo === "rs_mais") novo = atual + v;
    if (modo === "rs_menos") novo = atual - v;
    if (modo === "fixo") novo = v;
    if (arred && novo > 1) novo = Math.floor(novo) + 0.9;
    novo = Math.round(novo * 100) / 100;
    let de = s.preco_de ?? novo;
    if (modoDe === "igual") de = novo;
    if (modoDe === "acima") de = Math.round(novo * (1 + Number(deAcima.replace(",", ".")) / 100) * 100) / 100;
    if (de < novo) de = novo;
    const variacao = atual ? (novo - atual) / atual : 0;
    return { ...s, novo, de, variacao, invalido: !(novo > 0) || s.preco == null };
  }), [skus, modo, v, arred, modoDe, deAcima]);

  const validos = previa.filter((p) => !p.invalido);
  const bruscos = validos.filter((p) => Math.abs(p.variacao) > 0.3).length;
  const pronto = valor.trim() !== "" && Number.isFinite(v) && validos.length > 0;

  const enviar = async () => {
    setEnviando(true); setFalhas([]);
    try {
      const r = await enviarEmBlocos(contaId, "set_price", validos.map((p) => ({ sku: p.sku, price: p.novo, list_price: p.de })));
      if (r.ok) toast.success(`${r.ok} preço(s) enviados para a Magalu. Ela pode levar alguns minutos para mostrar.`);
      setFalhas(r.falhas);
      onDone();
      if (!r.falhas.length) onClose();
    } finally { setEnviando(false); }
  };

  return (
    <Dialog open={open} onOpenChange={(o) => !o && !enviando && onClose()}>
      <DialogContent className="max-w-3xl">
        <DialogHeader>
          <DialogTitle>Alterar preço de {skus.length} anúncio(s) na Magalu</DialogTitle>
          <DialogDescription>Confira a prévia antes de enviar. O preço "de" aparece riscado no anúncio.</DialogDescription>
        </DialogHeader>
        <div className="grid gap-3 sm:grid-cols-3">
          <div className="space-y-1">
            <Label>O que fazer</Label>
            <Select value={modo} onValueChange={(x) => setModo(x as any)}>
              <SelectTrigger><SelectValue /></SelectTrigger>
              <SelectContent>
                <SelectItem value="pct_mais">Aumentar %</SelectItem>
                <SelectItem value="pct_menos">Diminuir %</SelectItem>
                <SelectItem value="rs_mais">Aumentar R$</SelectItem>
                <SelectItem value="rs_menos">Diminuir R$</SelectItem>
                <SelectItem value="fixo">Definir preço fixo</SelectItem>
              </SelectContent>
            </Select>
          </div>
          <div className="space-y-1">
            <Label>{modo.startsWith("pct") ? "Porcentagem" : "Valor (R$)"}</Label>
            <Input inputMode="decimal" value={valor} onChange={(e) => setValor(e.target.value)} placeholder={modo.startsWith("pct") ? "10" : "5,00"} />
          </div>
          <div className="space-y-1">
            <Label>Preço "de" (riscado)</Label>
            <Select value={modoDe} onValueChange={(x) => setModoDe(x as any)}>
              <SelectTrigger><SelectValue /></SelectTrigger>
              <SelectContent>
                <SelectItem value="manter">Manter o atual</SelectItem>
                <SelectItem value="igual">Igual ao novo (sem desconto)</SelectItem>
                <SelectItem value="acima">% acima do novo</SelectItem>
              </SelectContent>
            </Select>
            {modoDe === "acima" && <Input inputMode="decimal" value={deAcima} onChange={(e) => setDeAcima(e.target.value)} />}
          </div>
        </div>
        <label className="flex items-center gap-2 text-sm"><Checkbox checked={arred} onCheckedChange={(c) => setArred(!!c)} />Arredondar para ,90</label>

        <div className="max-h-72 overflow-auto rounded border text-sm">
          <div className="sticky top-0 grid grid-cols-[1fr_90px_90px_90px_60px] gap-2 bg-muted px-2 py-1 text-xs font-medium">
            <span>Anúncio</span><span className="text-right">Atual</span><span className="text-right">Novo</span><span className="text-right">"De"</span><span className="text-right">Var.</span>
          </div>
          {previa.slice(0, 200).map((p) => (
            <div key={p.sku} className="grid grid-cols-[1fr_90px_90px_90px_60px] gap-2 border-t px-2 py-1">
              <span className="truncate" title={p.title || ""}>{p.sku} · {p.title}</span>
              <span className="text-right">{BRL(p.preco)}</span>
              <span className={`text-right font-medium ${p.invalido ? "text-destructive" : ""}`}>{p.invalido ? "inválido" : BRL(p.novo)}</span>
              <span className="text-right text-muted-foreground">{BRL(p.de)}</span>
              <span className={`text-right ${Math.abs(p.variacao) > 0.3 ? "text-destructive font-medium" : "text-muted-foreground"}`}>
                {(p.variacao * 100).toFixed(0)}%</span>
            </div>
          ))}
          {previa.length > 200 && <p className="px-2 py-1 text-xs text-muted-foreground">+ {previa.length - 200} na lista</p>}
        </div>
        {bruscos > 0 && <p className="text-sm text-destructive">{bruscos} anúncio(s) mudam mais de 30%. Confira antes de enviar.</p>}
        <ListaFalhas falhas={falhas} />
        <DialogFooter>
          <Button variant="outline" onClick={onClose} disabled={enviando}>Cancelar</Button>
          <Button onClick={enviar} disabled={!pronto || enviando}>
            {enviando && <Loader2 className="mr-2 h-4 w-4 animate-spin" />}Enviar {validos.length} preço(s)
          </Button>
        </DialogFooter>
      </DialogContent>
    </Dialog>
  );
}

export function EstoqueLoteDialog({ open, onClose, contaId, skus, onDone }:
  { open: boolean; onClose: () => void; contaId: string; skus: SkuLote[]; onDone: () => void }) {
  const [modo, setModo] = useState<"fixo" | "zerar">("fixo");
  const [qtd, setQtd] = useState("");
  const [desativar, setDesativar] = useState(false);
  const [enviando, setEnviando] = useState(false);
  const [falhas, setFalhas] = useState<Falha[]>([]);

  const quantidade = modo === "zerar" ? 0 : Math.max(0, Math.floor(Number(qtd) || 0));
  const pronto = modo === "zerar" || qtd.trim() !== "";

  const enviar = async () => {
    setEnviando(true); setFalhas([]);
    try {
      const r = await enviarEmBlocos(contaId, "set_stock", skus.map((s) => ({ sku: s.sku, quantity: quantidade })));
      let todasFalhas = r.falhas;
      let msg = `${r.ok} estoque(s) enviados.`;
      if (modo === "zerar" && desativar) {
        const okSkus = skus.map((s) => s.sku).filter((sku) => !r.falhas.some((f) => f.sku === sku));
        const d = await enviarEmBlocos(contaId, "set_active", okSkus, { active: false });
        msg += ` ${d.ok} desativado(s).`;
        todasFalhas = [...todasFalhas, ...d.falhas];
      }
      if (r.ok) toast.success(msg);
      setFalhas(todasFalhas);
      onDone();
      if (!todasFalhas.length) onClose();
    } finally { setEnviando(false); }
  };

  return (
    <Dialog open={open} onOpenChange={(o) => !o && !enviando && onClose()}>
      <DialogContent>
        <DialogHeader>
          <DialogTitle>Alterar estoque de {skus.length} anúncio(s) na Magalu</DialogTitle>
          <DialogDescription>
            Se um ERP (Olist, Bling…) controla o estoque desses produtos, ele pode sobrescrever este valor na próxima sincronização.
          </DialogDescription>
        </DialogHeader>
        <div className="space-y-3">
          <Select value={modo} onValueChange={(x) => setModo(x as any)}>
            <SelectTrigger><SelectValue /></SelectTrigger>
            <SelectContent>
              <SelectItem value="fixo">Definir quantidade</SelectItem>
              <SelectItem value="zerar">Zerar estoque</SelectItem>
            </SelectContent>
          </Select>
          {modo === "fixo" && <Input inputMode="numeric" value={qtd} onChange={(e) => setQtd(e.target.value)} placeholder="Quantidade" />}
          {modo === "zerar" && (
            <label className="flex items-center gap-2 text-sm">
              <Checkbox checked={desativar} onCheckedChange={(c) => setDesativar(!!c)} />Também desativar os anúncios (saem do ar)
            </label>
          )}
        </div>
        <ListaFalhas falhas={falhas} />
        <DialogFooter>
          <Button variant="outline" onClick={onClose} disabled={enviando}>Cancelar</Button>
          <Button onClick={enviar} disabled={!pronto || enviando} variant={modo === "zerar" ? "destructive" : "default"}>
            {enviando && <Loader2 className="mr-2 h-4 w-4 animate-spin" />}
            {modo === "zerar" ? (desativar ? "Zerar e desativar" : "Zerar estoque") : `Definir ${quantidade} un`}
          </Button>
        </DialogFooter>
      </DialogContent>
    </Dialog>
  );
}
