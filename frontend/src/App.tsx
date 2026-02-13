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
      <div className="min-h-screen bg-gray-900 flex items-center justify-center">
        <div className="animate-spin rounded-full h-12 w-12 border-b-2 border-blue-500"></div>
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
    <div className="min-h-screen bg-gray-900">
      {isDemoMode && (
        <div className="bg-gradient-to-r from-yellow-500 to-orange-500 text-gray-900 px-4 py-2 text-center text-sm font-semibold">
          🎭 Demo Mode - Explore freely! No real data or external services are used.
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
