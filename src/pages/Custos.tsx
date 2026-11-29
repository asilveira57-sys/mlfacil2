import { useState, useEffect } from 'react';
import { useNavigate } from 'react-router-dom';
import { supabase } from '@/integrations/supabase/client';
import { Tabs, TabsContent, TabsList, TabsTrigger } from '@/components/ui/tabs';
import { Button } from '@/components/ui/button';
import { Skeleton } from '@/components/ui/skeleton';
import { Progress } from '@/components/ui/progress';
import { DollarSign, Package, TrendingUp, RefreshCw, Settings, BarChart3, FileSearch, AlertCircle, FileText } from 'lucide-react';
import { toast } from 'sonner';
import { CostProdutos } from '@/components/custos/CostProdutos';
import { CostLucro } from '@/components/custos/CostLucro';   // 29/nov: etapa 3 — tela única de lucro
import { useUserRole } from '@/hooks/useUserRole';   // 29/nov: custo por SKU (todas as contas) + Olist exato
import { CostSettings } from '@/components/custos/CostSettings';
import { CostOrders } from '@/components/custos/CostOrders';
import { CostAbcProfit } from '@/components/custos/CostAbcProfit';
import { CostOrderDiagnostic } from '@/components/custos/CostOrderDiagnostic';
import { CostWriteLog } from '@/components/custos/CostWriteLog';
import { CostSummaryDashboard } from '@/components/custos/CostSummaryDashboard';
import { CostDateFilter, getDefaultDateRange, type DateRange } from '@/components/custos/CostDateFilter';

import { PageContainer } from "@/components/layout/PageContainer";
import { useActiveAccount } from '@/contexts/ActiveAccountContext';
import { useCostSyncWatchdog } from '@/hooks/useCostSyncWatchdog';
import { useCostWatchdogPreferences } from '@/hooks/useCostWatchdogPreferences';
import { useCostDataPolling } from '@/hooks/useCostDataPolling';
import { useCostCalcJob } from '@/hooks/useCostCalcJob';
import { invalidateCostCache } from '@/hooks/useCostModuleCache';
import { useModuleFeedbackIntegration } from '@/hooks/useModuleFeedbackIntegration';
import { FeedbackPromptCard } from '@/components/feedback';

export default function Custos() {
  const navigate = useNavigate();
  const { sellerId, loading: accountsLoading, initialized } = useActiveAccount();
  // 29/nov/2026: 3 telas para o usuário (Lucro, Custo dos produtos, Configurações); as antigas ficam só para admin
  const [activeTab, setActiveTab] = useState('lucro');
  const { isAdmin } = useUserRole();
  const feedback = useModuleFeedbackIntegration('precificacao-custos');
  const [dateRange, setDateRange] = useState<DateRange>(getDefaultDateRange);
  
  // Watchdog integration
  const { enabled: watchdogEnabled } = useCostWatchdogPreferences();
  useCostSyncWatchdog(sellerId, watchdogEnabled);
  
  // Auto-polling for summary data with date range
  const { summary, loading: summaryLoading, refresh: refreshSummary } = useCostDataPolling({
    sellerId,
    enabled: activeTab === 'resumo',
    dateFrom: dateRange.from.toISOString(),
    dateTo: dateRange.to.toISOString(),
    periodDays: dateRange.periodDays,
  });

  // Job-based calculation
  const { job, isActive, starting, progress, startCalc } = useCostCalcJob({
    sellerId,
    onComplete: () => {
      toast.success('Recálculo concluído!');
      invalidateCostCache('orders');
      refreshSummary();
    },
  });

  // Redirect to auth if not logged in
  useEffect(() => {
    const checkAuth = async () => {
      const { data: { session } } = await supabase.auth.getSession();
      if (!session) navigate('/auth');
    };
    checkAuth();
  }, [navigate]);

  // Tab-switch auto-refresh DISABLED — manual refresh only to control cloud costs

  const handleCalculate = async () => {
    if (!sellerId) return;
    const result = await startCalc(
      dateRange.periodDays,
      dateRange.from.toISOString(),
      dateRange.to.toISOString()
    );
    if (result?.total_orders === 0) {
      toast.info('Nenhum pedido encontrado no período selecionado.');
    } else if (result?.job_id) {
      toast.success(`Recálculo iniciado: ${result.total_orders} pedidos`);
    } else if (result?.message) {
      toast.info(result.message);
    }
  };

  if (!initialized || accountsLoading) {
    return (
      <PageContainer title="Módulo de Custos">
        <div className="p-6">
          <Skeleton className="h-8 w-48 mb-6" />
          <Skeleton className="h-64 w-full" />
        </div>
      </PageContainer>
    );
  }

  const headerContent = (
    <div className="flex items-center gap-3">
      {isActive && job && (
        <div className="flex items-center gap-2 text-sm text-muted-foreground">
          <Progress value={progress} className="w-32 h-2" />
          <span>{job.processed_orders}/{job.total_orders || '?'}</span>
          <span className="text-xs opacity-70">
            {dateRange.from.toLocaleDateString('pt-BR')} — {dateRange.to.toLocaleDateString('pt-BR')}
          </span>
        </div>
      )}
      {job?.status === 'error' && (
        <div className="flex items-center gap-1 text-sm text-destructive">
          <AlertCircle className="h-4 w-4" />
          <span title={job.last_error || ''}>Erro</span>
        </div>
      )}
      <Button onClick={handleCalculate} disabled={isActive || starting || !sellerId} size="sm">
        <RefreshCw className={`h-4 w-4 mr-2 ${isActive || starting ? 'animate-spin' : ''}`} />
        {isActive ? 'Calculando...' : starting ? 'Iniciando...' : 'Recalcular'}
      </Button>
    </div>
  );

  return (
    <PageContainer 
      title="Módulo de Custos" 
      subtitle="Análise de custos e lucratividade"
      headerContent={headerContent}
    >
      <main className="container mx-auto px-4 py-6">
        <Tabs value={activeTab} onValueChange={setActiveTab}>
          <TabsList className="mb-6">
            <TabsTrigger value="lucro"><TrendingUp className="h-4 w-4 mr-2" />Lucro</TabsTrigger>
            <TabsTrigger value="catalogo"><Package className="h-4 w-4 mr-2" />Custo dos produtos</TabsTrigger>
            <TabsTrigger value="config"><Settings className="h-4 w-4 mr-2" />Configurações</TabsTrigger>
            {isAdmin && <TabsTrigger value="resumo"><BarChart3 className="h-4 w-4 mr-2" />Resumo (antigo)</TabsTrigger>}
            {isAdmin && <TabsTrigger value="pedidos"><DollarSign className="h-4 w-4 mr-2" />Pedidos (antigo)</TabsTrigger>}
            {isAdmin && <TabsTrigger value="abc"><TrendingUp className="h-4 w-4 mr-2" />ABC (antigo)</TabsTrigger>}
            {isAdmin && <TabsTrigger value="diagnostico"><FileSearch className="h-4 w-4 mr-2" />Diagnóstico</TabsTrigger>}
            {isAdmin && <TabsTrigger value="logs"><FileText className="h-4 w-4 mr-2" />Logs</TabsTrigger>}
          </TabsList>

          <TabsContent value="lucro">
            <CostLucro />
          </TabsContent>

          <TabsContent value="resumo">
            <div className="mb-5">
              <CostDateFilter value={dateRange} onChange={setDateRange} />
            </div>
            <CostSummaryDashboard
              summary={summary}
              loading={summaryLoading}
              onCalculate={handleCalculate}
              isCalculating={isActive || starting}
              dateLabel={dateRange.label}
            />
          </TabsContent>

          <TabsContent value="catalogo">
            {/* 29/nov/2026: substitui o catálogo por conta (CostCatalog) — o custo agora é por SKU e vale para todas as contas */}
            <CostProdutos />
          </TabsContent>

          <TabsContent value="pedidos">
            <CostOrders sellerId={sellerId || ''} />
          </TabsContent>

          <TabsContent value="abc">
            <CostAbcProfit sellerId={sellerId || ''} />
          </TabsContent>

          <TabsContent value="diagnostico">
            <CostOrderDiagnostic sellerId={sellerId || ''} />
          </TabsContent>

          <TabsContent value="config">
            <CostSettings sellerId={sellerId || ''} />
          </TabsContent>

          <TabsContent value="logs">
            <CostWriteLog sellerId={sellerId || ''} />
          </TabsContent>
        </Tabs>

        {/* Feedback Prompt */}
        {feedback.ready && (
          <FeedbackPromptCard
            kind="module"
            moduleSlug="precificacao-custos"
            moduleName="Precificação & Custos"
            userId={feedback.userId!}
            sellerId={feedback.sellerId!}
          />
        )}
      </main>
    </PageContainer>
  );
}
