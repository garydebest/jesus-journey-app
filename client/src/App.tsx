import { Switch, Route, Router, useLocation } from "wouter";
import { useHashLocation } from "wouter/use-hash-location";
import { queryClient } from "./lib/queryClient";
import { QueryClientProvider } from "@tanstack/react-query";
import { Toaster } from "@/components/ui/toaster";
import { TooltipProvider } from "@/components/ui/tooltip";
import NotFound from "@/pages/not-found";
import { SurveyFlow } from "@/pages/SurveyFlow";
import { Landing } from "@/pages/Landing";
import { JoinSurveyFlow } from "@/pages/JoinSurveyFlow";
import { ChurchAuth } from "@/pages/ChurchAuth";
import { ChurchDashboard } from "@/pages/ChurchDashboard";
import { ChurchSettings } from "@/pages/ChurchSettings";
import { AdminOverview } from "@/pages/AdminOverview";
import { AdminLogin } from "@/pages/AdminLogin";
import { AdminResetPassword } from "@/pages/AdminResetPassword";
import { AdminConfirmEmail } from "@/pages/AdminConfirmEmail";
import { AdminAccount } from "@/pages/AdminAccount";
import { ChurchAuthProvider } from "@/lib/churchAuth";
import { AdminAuthProvider } from "@/lib/adminAuth";
import { Privacy } from "@/pages/Privacy";
import { ResetPassword } from "@/pages/ResetPassword";
import { MovementApp } from "@/pages/Movement";
import { MovementConfirm } from "@/pages/MovementConfirm";
import { AdminPayouts } from "@/pages/AdminPayouts";
import { PayoutInvoice } from "@/pages/PayoutInvoice";
import { AdminMovements } from "@/pages/AdminMovements";
import { JoinTeam } from "@/pages/JoinTeam";

function LandingRoute() {
  const [, setLocation] = useLocation();
  return <Landing onStartIndividual={() => setLocation("/survey")} />;
}

function AppRouter() {
  return (
    <Switch>
      <Route path="/" component={LandingRoute} />
      <Route path="/survey" component={SurveyFlow} />
      <Route path="/privacy" component={Privacy} />
      <Route path="/join/:code" component={JoinSurveyFlow} />
      <Route path="/church">{() => <ChurchAuth />}</Route>
      <Route path="/church/login">{() => <ChurchAuth />}</Route>
      <Route path="/church/reset/:token">{(params) => <ResetPassword token={params.token} />}</Route>
      <Route path="/church/join/:token">{(params) => <JoinTeam token={params.token} />}</Route>
      <Route path="/church/signup">{() => <ChurchAuth initialMode="signup" />}</Route>
      <Route path="/church/movement/:token">{(params) => <MovementConfirm token={params.token} />}</Route>
      <Route path="/movement">{() => <MovementApp />}</Route>
      <Route path="/movement/login">{() => <MovementApp />}</Route>
      <Route path="/movement/signup">{() => <MovementApp initialMode="signup" />}</Route>
      <Route path="/movement/reset/:token">{(params) => <ResetPassword token={params.token} movement />}</Route>
      <Route path="/demo">{() => (
        <ChurchAuthProvider publicDemo>
          <ChurchDashboard />
        </ChurchAuthProvider>
      )}</Route>
      <Route path="/dashboard" component={ChurchDashboard} />
      <Route path="/settings" component={ChurchSettings} />
      <Route path="/admin/login" component={AdminLogin} />
      <Route path="/admin/reset/:token">{(params) => <AdminResetPassword token={params.token} />}</Route>
      <Route path="/admin/confirm-email/:token">{(params) => <AdminConfirmEmail token={params.token} />}</Route>
      <Route path="/payout/:token">{(params) => <PayoutInvoice token={params.token} />}</Route>
      <Route path="/admin/payouts" component={AdminPayouts} />
      <Route path="/admin/movements" component={AdminMovements} />
      <Route path="/admin/account" component={AdminAccount} />
      <Route path="/admin" component={AdminOverview} />
      <Route component={NotFound} />
    </Switch>
  );
}

// Links such as #/dashboard?checkout=success (Stripe return) and
// #/dashboard?tab=collect (emails) carry a query inside the hash. wouter's
// hash hook keeps it in the path, so no route matched and the 404 page showed.
// Route on the path only; pages still read the query from location.hash.
function useHashPath(): ReturnType<typeof useHashLocation> {
  const [location, navigate] = useHashLocation();
  return [location.split("?")[0] || "/", navigate];
}

function App() {
  return (
    <QueryClientProvider client={queryClient}>
      <TooltipProvider>
        <Toaster />
        <ChurchAuthProvider>
          <AdminAuthProvider>
            <Router hook={useHashPath}>
              <AppRouter />
            </Router>
          </AdminAuthProvider>
        </ChurchAuthProvider>
      </TooltipProvider>
    </QueryClientProvider>
  );
}

export default App;
