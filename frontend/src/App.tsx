import { useState, useEffect } from 'react';
import { KanbanBoard } from './components/KanbanBoard';
import { LoginPage } from './components/LoginPage';
import { AuthCallback } from './components/AuthCallback';
import { useAuth } from './context/AuthContext';

function AppContent() {
  const { isAuthenticated, isLoading } = useAuth();
  const [currentPath, setCurrentPath] = useState(window.location.pathname);
  const isDemoMode = import.meta.env.VITE_DEMO_MODE === 'true';

  useEffect(() => {
    const handlePopState = () => {
      setCurrentPath(window.location.pathname);
    };
    window.addEventListener('popstate', handlePopState);
    return () => window.removeEventListener('popstate', handlePopState);
  }, []);

  // Show loading spinner while checking auth
  if (isLoading) {
    return (
      <div className="min-h-screen bg-base flex items-center justify-center">
        <div className="animate-spin rounded-full h-12 w-12 border-b-2 border-accent"></div>
      </div>
    );
  }

  // Handle OAuth callback
  if (currentPath === '/auth/callback') {
    return (
      <AuthCallback
        onSuccess={() => setCurrentPath('/')}
        onError={(error) => {
          console.error('Auth error:', error);
          setCurrentPath('/login');
        }}
      />
    );
  }

  // Show login page if not authenticated
  if (!isAuthenticated || currentPath === '/login') {
    return <LoginPage />;
  }

  // Show main app (Kanban board with integrated PR Manager tab)
  return (
    <div className="min-h-screen bg-base">
      {isDemoMode && (
        <div className="bg-warn/15 text-warn-2 border-b border-warn/25 px-4 py-1.5 text-center text-xs font-medium">
          🎭 Demo Mode — explore freely, no real data or external services are used.
        </div>
      )}
      <KanbanBoard />
    </div>
  );
}

function App() {
  return <AppContent />;
}

export default App;
