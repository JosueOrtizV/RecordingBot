import React, { useState } from 'react';
import { BrowserRouter, Routes, Route, Navigate, Outlet } from 'react-router-dom';
import { AuthProvider, useAuth } from './context/AuthContext';
import { ThemeProvider } from './context/ThemeContext';
import { LocalRecorderProvider } from './context/LocalRecorderContext';
import { Navbar } from './components/Navbar';
import { Sidebar } from './components/Sidebar';
import { ActiveRecordingsBanner } from './components/ActiveRecordingsBanner';
import { LocalRecorderModal } from './components/LocalRecorderModal';
import { FloatingRecorderPip } from './components/FloatingRecorderPip';
import { LoginPage } from './pages/LoginPage';
import { DashboardPage } from './pages/DashboardPage';
import { JoinMeetingPage } from './pages/JoinMeetingPage';
import { CalendarPage } from './pages/CalendarPage';
import { RecordingsPage } from './pages/RecordingsPage';
import { RecordingDetailPage } from './pages/RecordingDetailPage';
import { SharedRecordingPage } from './pages/SharedRecordingPage';
import { SettingsPage } from './pages/SettingsPage';
import { AdminUsersPage } from './pages/AdminUsersPage';
import { PrivacyPage } from './pages/PrivacyPage';
import { TermsPage } from './pages/TermsPage';
import { LandingPage } from './pages/LandingPage';
import { Loader2 } from 'lucide-react';

const ProtectedLayout: React.FC = () => {
  const { user, isLoading } = useAuth();
  const [mobileMenuOpen, setMobileMenuOpen] = useState(false);

  if (isLoading) {
    return (
      <div className="min-h-screen bg-slate-50 dark:bg-slate-950 flex items-center justify-center text-slate-600 dark:text-slate-400 gap-3 transition-colors duration-200">
        <Loader2 className="w-6 h-6 animate-spin text-sky-500" />
        <span className="text-sm font-medium">Iniciando sesión...</span>
      </div>
    );
  }

  if (!user) {
    return <Navigate to="/login" replace />;
  }

  return (
    <LocalRecorderProvider>
      <div className="min-h-screen bg-slate-50 dark:bg-slate-950 text-slate-900 dark:text-slate-100 flex flex-col transition-colors duration-200 antialiased selection:bg-sky-500 selection:text-white">
        <Navbar onToggleMobileMenu={() => setMobileMenuOpen(!mobileMenuOpen)} />
        <div className="flex-1 flex relative">
          <Sidebar mobileOpen={mobileMenuOpen} onCloseMobile={() => setMobileMenuOpen(false)} />
          <main className="flex-1 min-w-0 p-4 sm:p-6 lg:p-8">
            <div className="max-w-7xl mx-auto w-full">
              <ActiveRecordingsBanner />
              <Outlet />
            </div>
          </main>
        </div>
        <LocalRecorderModal />
        <FloatingRecorderPip />
      </div>
    </LocalRecorderProvider>
  );
};

const RootRoute: React.FC = () => {
  const { user, isLoading } = useAuth();

  if (isLoading) {
    return (
      <div className="min-h-screen bg-slate-50 dark:bg-slate-950 flex items-center justify-center text-slate-600 dark:text-slate-400 gap-3 transition-colors duration-200">
        <Loader2 className="w-6 h-6 animate-spin text-sky-500" />
        <span className="text-sm font-medium">Cargando...</span>
      </div>
    );
  }

  if (user) {
    return <Navigate to="/dashboard" replace />;
  }

  return <LandingPage />;
};

export const App: React.FC = () => {
  return (
    <ThemeProvider>
      <AuthProvider>
        <BrowserRouter>
          <Routes>
            {/* Public landing page (for Google OAuth verification & public visitors) */}
            <Route path="/" element={<RootRoute />} />
            <Route path="/login" element={<LoginPage />} />
            {/* Public standalone shared recording view */}
            <Route path="/r/:token" element={<SharedRecordingPage />} />
            {/* Public legal pages for OAuth verification */}
            <Route path="/privacy" element={<PrivacyPage />} />
            <Route path="/terms" element={<TermsPage />} />

            <Route element={<ProtectedLayout />}>
              <Route path="/dashboard" element={<DashboardPage />} />
              <Route path="/join" element={<JoinMeetingPage />} />
              <Route path="/calendar" element={<CalendarPage />} />
              <Route path="/recordings" element={<RecordingsPage />} />
              <Route path="/recordings/:id" element={<RecordingDetailPage />} />
              <Route path="/settings" element={<SettingsPage />} />
              <Route path="/admin/users" element={<AdminUsersPage />} />
            </Route>
            <Route path="*" element={<Navigate to="/" replace />} />
          </Routes>
        </BrowserRouter>
      </AuthProvider>
    </ThemeProvider>
  );
};

export default App;
