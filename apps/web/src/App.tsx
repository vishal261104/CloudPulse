import { QueryClient, QueryClientProvider } from '@tanstack/react-query';
import { BrowserRouter, Navigate, Route, Routes } from 'react-router-dom';
import { AppShell } from './components/AppShell.tsx';
import { ProtectedRoute } from './components/ProtectedRoute.tsx';
import { AuthProvider } from './context/AuthContext.tsx';
import { ThemeProvider } from './context/ThemeContext.tsx';
import { ToastProvider } from './context/ToastContext.tsx';
import { AdminPage } from './pages/AdminPage.tsx';
import { AnalyticsPage } from './pages/AnalyticsPage.tsx';
import { DashboardPage } from './pages/DashboardPage.tsx';
import { DlqPage } from './pages/DlqPage.tsx';
import { JobDetailsPage } from './pages/JobDetailsPage.tsx';
import { JobsListPage } from './pages/JobsListPage.tsx';
import { LandingPage } from './pages/LandingPage.tsx';
import { LoginPage } from './pages/LoginPage.tsx';
import { QueuesPage } from './pages/QueuesPage.tsx';
import { RegisterPage } from './pages/RegisterPage.tsx';
import { SettingsPage } from './pages/SettingsPage.tsx';
import { SubmitJobPage } from './pages/SubmitJobPage.tsx';
import { WorkersPage } from './pages/WorkersPage.tsx';

const queryClient = new QueryClient({
  defaultOptions: {
    queries: {
      retry: 1,
      staleTime: 5_000,
    },
  },
});

export function App() {
  return (
    <ThemeProvider>
      <ToastProvider>
        <QueryClientProvider client={queryClient}>
          <AuthProvider>
            <BrowserRouter>
              <Routes>
                <Route path="/" element={<LandingPage />} />
                <Route path="/login" element={<LoginPage />} />
                <Route path="/register" element={<RegisterPage />} />

                <Route element={<ProtectedRoute />}>
                  <Route element={<AppShell />}>
                    <Route path="/dashboard" element={<DashboardPage />} />
                    <Route path="/jobs" element={<JobsListPage />} />
                    <Route path="/jobs/new" element={<SubmitJobPage />} />
                    <Route path="/jobs/:id" element={<JobDetailsPage />} />
                    <Route path="/queues" element={<QueuesPage />} />
                    <Route path="/workers" element={<WorkersPage />} />
                    <Route path="/analytics" element={<AnalyticsPage />} />
                    <Route path="/dlq" element={<DlqPage />} />
                    <Route path="/settings" element={<SettingsPage />} />
                  </Route>
                </Route>

                <Route element={<ProtectedRoute requiredRole="ADMIN" />}>
                  <Route element={<AppShell />}>
                    <Route path="/admin" element={<AdminPage />} />
                  </Route>
                </Route>

                <Route path="*" element={<Navigate to="/" replace />} />
              </Routes>
            </BrowserRouter>
          </AuthProvider>
        </QueryClientProvider>
      </ToastProvider>
    </ThemeProvider>
  );
}
