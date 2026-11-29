import { useState } from "react";
import { invokeEdgeFunction } from "@/lib/edgeFunctionClient";
import { useActiveAccount } from "@/contexts/ActiveAccountContext";
import { toast } from "sonner";

export interface PreviewTier {
  tier_index: number;
  min_quantity: number;
  unit_price: number;
  discount_pct: number;
}

export interface PreviewRow {
  item_id: string;
  title: string;
  thumbnail: string;
  category_id: string;
  category_name: string;
  current_price: number;
  status: string;
  profile_id: string;
  profile_name: string;
  source: "override" | "category" | "default";
  tiers: PreviewTier[];
  is_excluded: boolean;
  avisos?: string[];
  em_promocao?: boolean;
}

export interface CategorySummary {
  category_id: string;
  category_name: string;
  items_count: number;
  avg_max_discount: number;
}

export interface PreviewData {
  rows: PreviewRow[];
  summary: CategorySummary[];
  total_items: number;
  items_with_profile: number;
  items_excluded: number;
  limite_atingido?: boolean;
  items_without_profile: number;
}

export function useWholesalePreview() {
  const { activeAccount } = useActiveAccount();
  const sellerId = activeAccount?.sellerId;
  const companyId = activeAccount?.companyId;

  const [loading, setLoading] = useState(false);
  const [applying, setApplying] = useState(false);
  const [previewData, setPreviewData] = useState<PreviewData | null>(null);
  const [applyResults, setApplyResults] = useState<{
    total: number;
    success: number;
    failed: number;
    results: { item_id: string; success: boolean; error?: string }[];
  } | null>(null);

  async function loadPreview() {
    if (!sellerId || !companyId) {
      toast.error("Selecione uma conta antes");
      return;
    }

    setLoading(true);
    setPreviewData(null);
    setApplyResults(null);

    try {
      const result = await invokeEdgeFunction<PreviewData>("wholesale-engine", {
        body: { action: "preview", sellerId, companyId },
      });

      if (!result.success || !result.data) {
        toast.error(result.error || "Erro ao gerar preview");
        return;
      }

      setPreviewData(result.data);

      if (result.data.rows.length === 0) {
        toast.info("Nenhum item encontrado com perfil de atacado aplicável");
      }
    } catch (err: any) {
      toast.error("Erro inesperado: " + (err.message || "desconhecido"));
    } finally {
      setLoading(false);
    }
  }

  async function applyToItems(itemIds: string[]) {
    if (!sellerId || !companyId || itemIds.length === 0) return;

    setApplying(true);
    setApplyResults(null);

    try {
      // 29/nov: aplica em lotes de 20 (antes era tudo numa chamada só e estourava o tempo
      // da função com algumas centenas de anúncios, parando no meio sem avisar).
      const acumulado = { total: 0, success: 0, failed: 0, results: [] as { item_id: string; success: boolean; error?: string }[] };
      for (let i = 0; i < itemIds.length; i += 20) {
        const lote = itemIds.slice(i, i + 20);
        const result = await invokeEdgeFunction<{
          total: number;
          success: number;
          failed: number;
          results: { item_id: string; success: boolean; error?: string }[];
        }>("wholesale-engine", {
          body: { action: "apply", sellerId, companyId, itemIds: lote },
        });
        if (!result.success || !result.data) {
          lote.forEach((id) => acumulado.results.push({ item_id: id, success: false, error: result.error || "Erro ao aplicar" }));
          acumulado.total += lote.length;
          acumulado.failed += lote.length;
        } else {
          acumulado.total += result.data.total;
          acumulado.success += result.data.success;
          acumulado.failed += result.data.failed;
          acumulado.results.push(...result.data.results);
        }
        setApplyResults({ ...acumulado, results: [...acumulado.results] });
      }

      if (acumulado.success > 0) {
        toast.success(`${acumulado.success} item(ns) atualizado(s) com sucesso`);
      }
      if (acumulado.failed > 0) {
        toast.warning(`${acumulado.failed} item(ns) com erro`);
      }
    } catch (err: any) {
      toast.error("Erro inesperado: " + (err.message || "desconhecido"));
    } finally {
      setApplying(false);
    }
  }

  return {
    loading,
    applying,
    previewData,
    applyResults,
    loadPreview,
    applyToItems,
    clearPreview: () => {
      setPreviewData(null);
      setApplyResults(null);
    },
  };
}
