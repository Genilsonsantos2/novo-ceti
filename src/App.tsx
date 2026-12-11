import { BrowserRouter as Router, Routes, Route, Navigate } from 'react-router-dom';
import { AuthProvider, useAuth } from './contexts/AuthContext';
import { DarkModeProvider } from './contexts/DarkModeContext';
import { LoginPage } from './pages/LoginPage';
import { DashboardPage } from './pages/DashboardPage';
// import { ScannerPage } from './pages/ScannerPage';
import { StudentCardPage } from './pages/StudentCardPage';
import { StudentsPage } from './pages/StudentsPage';
import { AdminUsersPage } from './pages/AdminUsersPage';
import { PrintCardsPage } from './pages/PrintCardsPage';
import { AdminLayout } from './components/AdminLayout';
// import { ExitReportPage } from './pages/ExitReportPage';
// import { LunchReportPage } from './pages/LunchReportPage';
import { AuthorizationTermPage } from './pages/AuthorizationTermPage';
// import { ProvisionalExitReportPage } from './pages/ProvisionalExitReportPage';
import { PrintTermsPage } from './pages/PrintTermsPage';
// import { DailyAccessReportPage } from './pages/DailyAccessReportPage';
import { DevolutivaPage } from './pages/DevolutivaPage';
import { AbsencesReportPage } from './pages/AbsencesReportPage';
import { OccurrencesPage } from './pages/OccurrencesPage';
import { WorkflowPage } from './pages/WorkflowPage';
import { AuditPage } from './pages/AuditPage';
import { StudentHistoryPage } from './pages/StudentHistoryPage';
import { StudentDossierPage } from './pages/StudentDossierPage';
import { SchoolCalendarPage } from './pages/SchoolCalendarPage';
import { DataQualityPage } from './pages/DataQualityPage';
import { SchoolDocumentsPage } from './pages/SchoolDocumentsPage';
import { FrequencyPageErrorBoundary } from './components/FrequencyPageErrorBoundary';
import { AcademicYearClosurePage } from './pages/AcademicYearClosurePage';

const ProtectedRoute = ({ children, allowedRoles }: { children: JSX.Element, allowedRoles?: string[] }) => {
  const { user, profile, loading } = useAuth();

  if (loading) return <div className="min-h-screen flex items-center justify-center bg-transparent"><div className="w-8 h-8 border-4 border-primary border-t-transparent rounded-full animate-spin"></div></div>;
  if (!user) return <Navigate to="/login" />;
  
  if (allowedRoles && profile && !allowedRoles.includes(profile.role)) {
    return <Navigate to="/" />;
  }

  return children;
};

function AppRoutes() {
  const { user, profile } = useAuth();

  return (
    <Routes>
      <Route path="/login" element={!user ? <LoginPage /> : <Navigate to="/" />} />
      
      {/* Independent full-screen routes */}
      <Route path="/print-cards" element={
        <ProtectedRoute allowedRoles={['ADM', 'DIRETOR']}>
          <PrintCardsPage />
        </ProtectedRoute>
      } />
      
      <Route path="/print-terms" element={
        <ProtectedRoute allowedRoles={['ADM', 'DIRETOR']}>
          <PrintTermsPage />
        </ProtectedRoute>
      } />

      {/* Protected routes wrapped in AdminLayout */}
      <Route element={<AdminLayout />}>
        <Route path="/" element={
          <ProtectedRoute>
            {profile?.role === 'ADM' || profile?.role === 'DIRETOR' ? <DashboardPage /> : 
             <OccurrencesPage />}
          </ProtectedRoute>
        } />

        <Route path="/dashboard" element={
          <ProtectedRoute allowedRoles={['ADM', 'DIRETOR']}>
            <DashboardPage />
          </ProtectedRoute>
        } />

        <Route path="/workflow" element={
          <ProtectedRoute allowedRoles={['ADM', 'DIRETOR']}>
            <WorkflowPage />
          </ProtectedRoute>
        } />

        <Route path="/audit" element={
          <ProtectedRoute allowedRoles={['ADM', 'DIRETOR']}>
            <AuditPage />
          </ProtectedRoute>
        } />

        <Route path="/student-history" element={
          <ProtectedRoute allowedRoles={['ADM', 'DIRETOR']}>
            <StudentHistoryPage />
          </ProtectedRoute>
        } />

        <Route path="/student-dossier" element={
          <ProtectedRoute allowedRoles={['ADM', 'DIRETOR']}>
            <StudentDossierPage />
          </ProtectedRoute>
        } />

        <Route path="/school-calendar" element={
          <ProtectedRoute allowedRoles={['ADM', 'DIRETOR']}>
            <SchoolCalendarPage />
          </ProtectedRoute>
        } />

        <Route path="/data-quality" element={
          <ProtectedRoute allowedRoles={['ADM', 'DIRETOR']}>
            <DataQualityPage />
          </ProtectedRoute>
        } />

        <Route path="/academic-year" element={
          <ProtectedRoute allowedRoles={['ADM', 'DIRETOR']}>
            <AcademicYearClosurePage />
          </ProtectedRoute>
        } />

        <Route path="/school-documents" element={
          <ProtectedRoute allowedRoles={['ADM', 'DIRETOR']}>
            <SchoolDocumentsPage />
          </ProtectedRoute>
        } />

        <Route path="/frequency" element={
          <ProtectedRoute allowedRoles={['ADM', 'DIRETOR']}>
            <FrequencyPageErrorBoundary>
              <AbsencesReportPage standaloneFrequency />
            </FrequencyPageErrorBoundary>
          </ProtectedRoute>
        } />

        <Route path="/sigeduc-boletins" element={<Navigate to="/frequency" replace />} />

        {/* 
        <Route path="/scanner" element={
          <ProtectedRoute allowedRoles={['ADM', 'DIRETOR', 'PORTEIRO']}>
            <ScannerPage />
          </ProtectedRoute>
        } />
        */}

        <Route path="/id" element={
          <ProtectedRoute>
            <StudentCardPage />
          </ProtectedRoute>
        } />
        
        <Route path="/id/:studentId" element={
          <ProtectedRoute>
            <StudentCardPage />
          </ProtectedRoute>
        } />

        <Route path="/students" element={
          <ProtectedRoute allowedRoles={['ADM', 'DIRETOR']}>
            <StudentsPage />
          </ProtectedRoute>
        } />

        <Route path="/admin/users" element={
          <ProtectedRoute allowedRoles={['ADM', 'DIRETOR']}>
            <AdminUsersPage />
          </ProtectedRoute>
        } />

        {/*
        <Route path="/exit-report" element={
          <ProtectedRoute allowedRoles={['ADM', 'DIRETOR', 'PORTEIRO']}>
            <ExitReportPage />
          </ProtectedRoute>
        } />

        <Route path="/lunch-report" element={
          <ProtectedRoute allowedRoles={['ADM', 'DIRETOR', 'PORTEIRO']}>
            <LunchReportPage />
          </ProtectedRoute>
        } />
        */}

        <Route path="/auth-term/:studentId" element={
          <ProtectedRoute allowedRoles={['ADM', 'DIRETOR']}>
            <AuthorizationTermPage />
          </ProtectedRoute>
        } />

        {/*
        <Route path="/provisional-report" element={
          <ProtectedRoute allowedRoles={['ADM', 'DIRETOR', 'PORTEIRO']}>
            <ProvisionalExitReportPage />
          </ProtectedRoute>
        } />
        
        <Route path="/daily-access-report" element={
          <ProtectedRoute allowedRoles={['ADM', 'DIRETOR', 'PORTEIRO']}>
            <DailyAccessReportPage />
          </ProtectedRoute>
        } />
        */}

        <Route path="/devolutiva" element={
          <ProtectedRoute allowedRoles={['ADM', 'DIRETOR']}>
            <DevolutivaPage />
          </ProtectedRoute>
        } />
        
        <Route path="/absences" element={
          <ProtectedRoute allowedRoles={['ADM', 'DIRETOR']}>
            <AbsencesReportPage />
          </ProtectedRoute>
        } />

        <Route path="/occurrences" element={
          <ProtectedRoute allowedRoles={['ADM', 'DIRETOR', 'PORTEIRO']}>
            <OccurrencesPage />
          </ProtectedRoute>
        } />
      </Route>

      <Route path="*" element={<Navigate to="/" />} />
    </Routes>
  );
}

function App() {
  return (
    <DarkModeProvider>
      <AuthProvider>
        <Router>
          <div className="min-h-screen font-body selection:bg-primary/20 transition-colors duration-300 dark:bg-zinc-950">
            <AppRoutes />
          </div>
        </Router>
      </AuthProvider>
    </DarkModeProvider>
  );
}

export default App;
