import { useState, useEffect } from 'react';
import { KanbanBoard } from './components/KanbanBoard';
import { LoginPage } from './components/LoginPage';
import { AuthCallback } from './components/AuthCallback';
import { useAuth } from './context/AuthContext';

function AppContent() {
  const { isAuthenticated, isLoading } = useAuth();
  const [currentPath, setCurrentPath] = useState(window.location.pathname);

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
  return <KanbanBoard />;
}

function App() {
  return <AppContent />;
}

export default App;
