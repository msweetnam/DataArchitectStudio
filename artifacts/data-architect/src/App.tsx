import { type ReactNode } from 'react';
import { QueryClient, QueryClientProvider } from '@tanstack/react-query';
import { ErrorBoundary } from '@/components/error-boundary';
import { Toaster } from '@/components/ui/toaster';
import { TooltipProvider } from '@/components/ui/tooltip';
import NotFound from '@/pages/not-found';
import { Route, Switch, useLocation, Router as WouterRouter } from 'wouter';
import { Shell } from '@/components/shell';
import Home from '@/pages/home';
import ModelNew from '@/pages/model-new';
import ModelDetail from '@/pages/model-detail';
import WorkbenchPage from '@/pages/workbench';
import ComparePage from '@/pages/compare';
import SourcesPage from '@/pages/sources';
import DemandPage from '@/pages/demand';
import DesignPage from '@/pages/design';
import Targets from '@/pages/targets';
import TargetDetail from '@/pages/target-detail';
import Settings from '@/pages/settings';

const queryClient = new QueryClient({ defaultOptions: { queries: { refetchOnWindowFocus: false, staleTime: 5000 } } });

function Router() {
  return (
    <Shell>
      <RoutedErrorBoundary>
        <Switch>
          <Route path="/" component={Home} />
          <Route path="/models/new" component={ModelNew} />
          <Route path="/models/:modelId/diagrams/:diagramId" component={WorkbenchPage} />
          <Route path="/models/:modelId/compare/:diagramId" component={ComparePage} />
          <Route path="/models/:modelId/sources" component={SourcesPage} />
          <Route path="/models/:modelId/demand" component={DemandPage} />
          <Route path="/models/:modelId/design" component={DesignPage} />
          <Route path="/models/:modelId" component={ModelDetail} />
          <Route path="/targets" component={Targets} />
          <Route path="/targets/:targetId" component={TargetDetail} />
          <Route path="/settings" component={Settings} />
          <Route component={NotFound} />
        </Switch>
      </RoutedErrorBoundary>
    </Shell>
  );
}

function RoutedErrorBoundary({ children }: { children: ReactNode }) {
  const [location] = useLocation();
  return <ErrorBoundary resetKey={location}>{children}</ErrorBoundary>;
}

function App() {
  return (
    <QueryClientProvider client={queryClient}>
      <TooltipProvider>
        <WouterRouter base={import.meta.env.BASE_URL.replace(/\/$/, '')}>
          <Router />
        </WouterRouter>
        <Toaster />
      </TooltipProvider>
    </QueryClientProvider>
  );
}

export default App;
